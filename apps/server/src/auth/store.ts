import { randomUUID } from "node:crypto";

/**
 * Storage boundary for auth. The in-memory implementation runs in dev/tests; a
 * Postgres-backed implementation (Drizzle, over the users/sessions/auth_tokens
 * tables in db/schema.ts) drops in for production with the same interface.
 */
export interface User {
  id: string;
  email: string;
  displayName: string;
  /** Public handle shown at the table. Null until claimed. */
  username: string | null;
  /** Opaque id used in the avatar URL (keeps the real userId off the wire). */
  avatarKey: string;
  /** Google's stable subject id (canonical login key), if this account has one. */
  googleSub: string | null;
  isActive: boolean;
}

/** A processed profile-picture blob (already resized/re-encoded before storage). */
export interface AvatarRecord {
  bytes: Buffer;
  contentType: string;
  hash: string;
}

export interface AuthTokenRow {
  id: string;
  email: string;
  tokenHash: Buffer;
  purpose: "magic_link" | "invite";
  expiresAt: number;
  consumedAt: number | null;
}

export interface SessionRow {
  id: string;
  userId: string;
  tokenHash: Buffer;
  expiresAt: number;
}

export interface AuthStore {
  findUserByEmail(email: string): Promise<User | null>;
  findUserById(id: string): Promise<User | null>;
  findUserByGoogleSub(sub: string): Promise<User | null>;
  findUserByAvatarKey(avatarKey: string): Promise<User | null>;
  createUser(email: string, displayName: string): Promise<User>;
  /** Create an account from a verified Google profile (email already lowercased). */
  createGoogleUser(input: { email: string; displayName: string; googleSub: string }): Promise<User>;
  /** Attach a Google sub to an existing account (only ever to a null-sub row). */
  linkGoogleSub(userId: string, sub: string): Promise<void>;
  /** Set the public handle. Returns false if the (case-insensitive) name is taken. */
  setUsername(userId: string, username: string): Promise<boolean>;
  isUsernameAvailable(username: string): Promise<boolean>;
  getAvatar(userId: string): Promise<AvatarRecord | null>;
  /** Just the content hash (for building the cache-busted URL without the bytes). */
  avatarHash(userId: string): Promise<string | null>;
  setAvatar(userId: string, rec: AvatarRecord): Promise<void>;
  insertAuthToken(row: AuthTokenRow): Promise<void>;
  findAuthTokenByHash(hash: Buffer): Promise<AuthTokenRow | null>;
  consumeAuthToken(id: string, at: number): Promise<void>;
  insertSession(row: SessionRow): Promise<void>;
  findSessionByHash(hash: Buffer): Promise<SessionRow | null>;
  deleteSession(id: string): Promise<void>;
  /** Revoke every session for a user ("log out everywhere" / ban). */
  deleteAllSessionsForUser(userId: string): Promise<void>;
}

const hex = (b: Buffer) => b.toString("hex");

export class InMemoryAuthStore implements AuthStore {
  private users = new Map<string, User>();
  private usersByEmail = new Map<string, string>();
  private usersBySub = new Map<string, string>();
  private usernamesLower = new Map<string, string>(); // lower(username) -> userId
  private avatars = new Map<string, AvatarRecord>(); // userId -> blob
  private tokens = new Map<string, AuthTokenRow>(); // key: tokenHash hex
  private sessions = new Map<string, SessionRow>(); // key: tokenHash hex

  async findUserByEmail(email: string): Promise<User | null> {
    const id = this.usersByEmail.get(email);
    return id ? (this.users.get(id) ?? null) : null;
  }
  async findUserById(id: string): Promise<User | null> {
    return this.users.get(id) ?? null;
  }
  async findUserByGoogleSub(sub: string): Promise<User | null> {
    const id = this.usersBySub.get(sub);
    return id ? (this.users.get(id) ?? null) : null;
  }
  async findUserByAvatarKey(avatarKey: string): Promise<User | null> {
    for (const u of this.users.values()) if (u.avatarKey === avatarKey) return u;
    return null;
  }
  async createUser(email: string, displayName: string): Promise<User> {
    const user: User = { id: randomUUID(), email, displayName, username: null, avatarKey: randomUUID(), googleSub: null, isActive: true };
    this.users.set(user.id, user);
    this.usersByEmail.set(email, user.id);
    return user;
  }
  async createGoogleUser(input: { email: string; displayName: string; googleSub: string }): Promise<User> {
    const user: User = { id: randomUUID(), email: input.email, displayName: input.displayName, username: null, avatarKey: randomUUID(), googleSub: input.googleSub, isActive: true };
    this.users.set(user.id, user);
    this.usersByEmail.set(input.email, user.id);
    this.usersBySub.set(input.googleSub, user.id);
    return user;
  }
  async linkGoogleSub(userId: string, sub: string): Promise<void> {
    const u = this.users.get(userId);
    if (!u) return;
    u.googleSub = sub;
    this.usersBySub.set(sub, userId);
  }
  async setUsername(userId: string, username: string): Promise<boolean> {
    const lower = username.toLowerCase();
    const holder = this.usernamesLower.get(lower);
    if (holder && holder !== userId) return false;
    const u = this.users.get(userId);
    if (!u) return false;
    if (u.username) this.usernamesLower.delete(u.username.toLowerCase());
    u.username = username;
    this.usernamesLower.set(lower, userId);
    return true;
  }
  async isUsernameAvailable(username: string): Promise<boolean> {
    return !this.usernamesLower.has(username.toLowerCase());
  }
  async getAvatar(userId: string): Promise<AvatarRecord | null> {
    return this.avatars.get(userId) ?? null;
  }
  async avatarHash(userId: string): Promise<string | null> {
    return this.avatars.get(userId)?.hash ?? null;
  }
  async setAvatar(userId: string, rec: AvatarRecord): Promise<void> {
    this.avatars.set(userId, rec);
  }
  async insertAuthToken(row: AuthTokenRow): Promise<void> {
    this.tokens.set(hex(row.tokenHash), row);
  }
  async findAuthTokenByHash(hash: Buffer): Promise<AuthTokenRow | null> {
    return this.tokens.get(hex(hash)) ?? null;
  }
  async consumeAuthToken(id: string, at: number): Promise<void> {
    for (const row of this.tokens.values()) if (row.id === id) row.consumedAt = at;
  }
  async insertSession(row: SessionRow): Promise<void> {
    this.sessions.set(hex(row.tokenHash), row);
  }
  async findSessionByHash(hash: Buffer): Promise<SessionRow | null> {
    return this.sessions.get(hex(hash)) ?? null;
  }
  async deleteSession(id: string): Promise<void> {
    for (const [k, row] of this.sessions) if (row.id === id) this.sessions.delete(k);
  }
  async deleteAllSessionsForUser(userId: string): Promise<void> {
    for (const [k, row] of this.sessions) if (row.userId === userId) this.sessions.delete(k);
  }
}
