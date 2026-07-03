import { randomUUID } from "node:crypto";
import type { Mailer } from "./mailer";
import type { AuthStore, AvatarRecord, User } from "./store";
import { hashToken, newToken } from "./tokens";

const MAGIC_LINK_TTL_MS = 15 * 60_000; // 15 minutes
export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000; // 30 days

const normalizeEmail = (email: string) => email.trim().toLowerCase();
const defaultName = (email: string) => email.split("@")[0] || "Player";

/** Public-handle rules: a tight ASCII charset sidesteps unicode confusables that
 *  could let one player impersonate another on the (name-only) settle-up screen. */
const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const RESERVED_USERNAMES = new Set(["admin", "host", "system", "bot", "felt", "kig", "you", "null", "undefined", "me"]);

/** Normalize (NFKC + trim) then validate a requested username. */
export function validateUsername(raw: string): { ok: true; value: string } | { ok: false; reason: string } {
  const value = raw.normalize("NFKC").trim();
  if (!USERNAME_RE.test(value)) return { ok: false, reason: "3–20 letters, numbers or underscores" };
  if (RESERVED_USERNAMES.has(value.toLowerCase())) return { ok: false, reason: "that name is reserved" };
  return { ok: true, value };
}

/** The opaque, id-free avatar URL (or null when the user has no picture). */
export function buildAvatarUrl(avatarKey: string, hash: string | null): string | null {
  return hash ? `/avatars/${avatarKey}?v=${hash}` : null;
}

/** A verified Google identity (fields we take from the ID token). */
export interface GoogleProfile {
  sub: string;
  email: string; // already known-verified by the caller
  name: string;
}

/**
 * Passwordless auth: possession of the invited email IS the identity proof
 * (docs/PLAN.md §8.1). Request a link -> click it -> get an opaque session token.
 * Sessions are server-side and revocable (unlike JWTs).
 */
export class AuthService {
  constructor(
    private store: AuthStore,
    private mailer: Mailer,
    private publicOrigin: string,
    private now: () => number = Date.now,
  ) {}

  /** Create a single-use magic-link token and email it. */
  async requestMagicLink(email: string): Promise<void> {
    const normalized = normalizeEmail(email);
    const token = newToken();
    await this.store.insertAuthToken({
      id: randomUUID(),
      email: normalized,
      tokenHash: hashToken(token),
      purpose: "magic_link",
      expiresAt: this.now() + MAGIC_LINK_TTL_MS,
      consumedAt: null,
    });
    const url = `${this.publicOrigin}/auth/callback?token=${encodeURIComponent(token)}`;
    await this.mailer.sendMagicLink(normalized, url);
  }

  /** Consume a magic-link token; on success return a fresh session token + user. */
  async verify(token: string): Promise<{ sessionToken: string; user: User } | null> {
    const row = await this.store.findAuthTokenByHash(hashToken(token));
    if (!row || row.consumedAt !== null || row.expiresAt < this.now()) return null;
    await this.store.consumeAuthToken(row.id, this.now());

    let user = await this.store.findUserByEmail(row.email);
    if (!user) user = await this.store.createUser(row.email, defaultName(row.email));

    const sessionToken = await this.mintSession(user.id);
    return { sessionToken, user };
  }

  /**
   * Log in (or sign up) from a VERIFIED Google profile. The Google `sub` is the
   * canonical key. We only ever link a sub to a pre-existing email row that has
   * NO sub yet (a legacy magic-link account) — never one already bound to a
   * different Google account — so an attacker who controls a colliding Google
   * email can't hijack someone else's account (security review #1).
   */
  async loginWithGoogle(profile: GoogleProfile): Promise<{ sessionToken: string; user: User }> {
    const email = normalizeEmail(profile.email);
    let user = await this.store.findUserByGoogleSub(profile.sub);
    if (!user) {
      const existing = await this.store.findUserByEmail(email);
      if (existing) {
        if (existing.googleSub && existing.googleSub !== profile.sub) {
          throw new Error("that email is already linked to a different Google account");
        }
        await this.store.linkGoogleSub(existing.id, profile.sub);
        user = { ...existing, googleSub: profile.sub };
      } else {
        user = await this.store.createGoogleUser({ email, displayName: profile.name || defaultName(email), googleSub: profile.sub });
      }
    }
    const sessionToken = await this.mintSession(user.id);
    return { sessionToken, user };
  }

  /** Mint + persist a fresh opaque session token for a user. */
  private async mintSession(userId: string): Promise<string> {
    const sessionToken = newToken();
    await this.store.insertSession({
      id: randomUUID(),
      userId,
      tokenHash: hashToken(sessionToken),
      expiresAt: this.now() + SESSION_TTL_MS,
    });
    return sessionToken;
  }

  /** Resolve a session token to its user, or null if missing/expired/deactivated. */
  async userForSession(sessionToken: string | undefined): Promise<User | null> {
    if (!sessionToken) return null;
    const session = await this.store.findSessionByHash(hashToken(sessionToken));
    if (!session || session.expiresAt < this.now()) return null;
    const user = await this.store.findUserById(session.userId);
    if (!user || !user.isActive) return null; // a ban/deactivation revokes live sessions
    return user;
  }

  /** Claim/change the public handle. Validates, then relies on the DB's
   *  case-insensitive unique index as the source of truth for uniqueness. */
  async setUsername(userId: string, raw: string): Promise<{ ok: true; user: User } | { ok: false; reason: string }> {
    const v = validateUsername(raw);
    if (!v.ok) return v;
    const set = await this.store.setUsername(userId, v.value);
    if (!set) return { ok: false, reason: "that username is taken" };
    const user = await this.store.findUserById(userId);
    return { ok: true, user: user! };
  }

  /** Advisory availability check for the claim UI (the unique index is authoritative). */
  async usernameAvailable(raw: string): Promise<boolean> {
    const v = validateUsername(raw);
    if (!v.ok) return false;
    return this.store.isUsernameAvailable(v.value);
  }

  /** The id-free avatar URL for a user (looks up the current content hash). */
  async avatarUrlForUser(user: User): Promise<string | null> {
    const hash = await this.store.avatarHash(user.id);
    return buildAvatarUrl(user.avatarKey, hash);
  }

  /** Store a processed avatar blob (already resized/re-encoded by the caller). */
  async setAvatar(userId: string, rec: AvatarRecord): Promise<void> {
    await this.store.setAvatar(userId, rec);
  }

  /** Serve-time lookup: resolve the opaque avatar key to its stored blob. */
  async getAvatarByKey(avatarKey: string): Promise<AvatarRecord | null> {
    const user = await this.store.findUserByAvatarKey(avatarKey);
    if (!user) return null;
    return this.store.getAvatar(user.id);
  }

  async logout(sessionToken: string | undefined): Promise<void> {
    if (!sessionToken) return;
    const session = await this.store.findSessionByHash(hashToken(sessionToken));
    if (session) await this.store.deleteSession(session.id);
  }

  /** Revoke every session for a user (log out everywhere). */
  async logoutEverywhere(userId: string): Promise<void> {
    await this.store.deleteAllSessionsForUser(userId);
  }
}
