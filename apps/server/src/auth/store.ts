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
  createUser(email: string, displayName: string): Promise<User>;
  insertAuthToken(row: AuthTokenRow): Promise<void>;
  findAuthTokenByHash(hash: Buffer): Promise<AuthTokenRow | null>;
  consumeAuthToken(id: string, at: number): Promise<void>;
  insertSession(row: SessionRow): Promise<void>;
  findSessionByHash(hash: Buffer): Promise<SessionRow | null>;
  deleteSession(id: string): Promise<void>;
}

const hex = (b: Buffer) => b.toString("hex");

export class InMemoryAuthStore implements AuthStore {
  private users = new Map<string, User>();
  private usersByEmail = new Map<string, string>();
  private tokens = new Map<string, AuthTokenRow>(); // key: tokenHash hex
  private sessions = new Map<string, SessionRow>(); // key: tokenHash hex

  async findUserByEmail(email: string): Promise<User | null> {
    const id = this.usersByEmail.get(email);
    return id ? (this.users.get(id) ?? null) : null;
  }
  async findUserById(id: string): Promise<User | null> {
    return this.users.get(id) ?? null;
  }
  async createUser(email: string, displayName: string): Promise<User> {
    const user: User = { id: randomUUID(), email, displayName };
    this.users.set(user.id, user);
    this.usersByEmail.set(email, user.id);
    return user;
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
}
