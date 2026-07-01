import { randomUUID } from "node:crypto";
import type { Mailer } from "./mailer";
import type { AuthStore, User } from "./store";
import { hashToken, newToken } from "./tokens";

const MAGIC_LINK_TTL_MS = 15 * 60_000; // 15 minutes
export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000; // 30 days

const normalizeEmail = (email: string) => email.trim().toLowerCase();
const defaultName = (email: string) => email.split("@")[0] || "Player";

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

    const sessionToken = newToken();
    await this.store.insertSession({
      id: randomUUID(),
      userId: user.id,
      tokenHash: hashToken(sessionToken),
      expiresAt: this.now() + SESSION_TTL_MS,
    });
    return { sessionToken, user };
  }

  /** Resolve a session token to its user, or null if missing/expired. */
  async userForSession(sessionToken: string | undefined): Promise<User | null> {
    if (!sessionToken) return null;
    const session = await this.store.findSessionByHash(hashToken(sessionToken));
    if (!session || session.expiresAt < this.now()) return null;
    return this.store.findUserById(session.userId);
  }

  async logout(sessionToken: string | undefined): Promise<void> {
    if (!sessionToken) return;
    const session = await this.store.findSessionByHash(hashToken(sessionToken));
    if (session) await this.store.deleteSession(session.id);
  }
}
