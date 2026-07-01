import { eq } from "drizzle-orm";
import { db, schema } from "../db";
import type { AuthStore, AuthTokenRow, SessionRow, User } from "./store";

/**
 * Postgres-backed AuthStore over the users/sessions/auth_tokens tables
 * (db/schema.ts). Same interface as InMemoryAuthStore, so nothing above it
 * changes. Epoch-ms in the domain <-> timestamptz Date in the DB.
 */
export class PgAuthStore implements AuthStore {
  private get d() {
    return db();
  }

  async findUserByEmail(email: string): Promise<User | null> {
    const [row] = await this.d.select().from(schema.users).where(eq(schema.users.email, email)).limit(1);
    return row ? { id: row.id, email: row.email, displayName: row.displayName } : null;
  }

  async findUserById(id: string): Promise<User | null> {
    const [row] = await this.d.select().from(schema.users).where(eq(schema.users.id, id)).limit(1);
    return row ? { id: row.id, email: row.email, displayName: row.displayName } : null;
  }

  async createUser(email: string, displayName: string): Promise<User> {
    const [row] = await this.d.insert(schema.users).values({ email, displayName }).returning();
    return { id: row!.id, email: row!.email, displayName: row!.displayName };
  }

  async insertAuthToken(row: AuthTokenRow): Promise<void> {
    await this.d.insert(schema.authTokens).values({
      id: row.id,
      email: row.email,
      tokenHash: row.tokenHash,
      purpose: row.purpose,
      expiresAt: new Date(row.expiresAt),
      consumedAt: row.consumedAt !== null ? new Date(row.consumedAt) : null,
    });
  }

  async findAuthTokenByHash(hash: Buffer): Promise<AuthTokenRow | null> {
    const [row] = await this.d
      .select()
      .from(schema.authTokens)
      .where(eq(schema.authTokens.tokenHash, hash))
      .limit(1);
    if (!row) return null;
    return {
      id: row.id,
      email: row.email ?? "",
      tokenHash: row.tokenHash,
      purpose: row.purpose as AuthTokenRow["purpose"],
      expiresAt: row.expiresAt.getTime(),
      consumedAt: row.consumedAt ? row.consumedAt.getTime() : null,
    };
  }

  async consumeAuthToken(id: string, at: number): Promise<void> {
    await this.d
      .update(schema.authTokens)
      .set({ consumedAt: new Date(at) })
      .where(eq(schema.authTokens.id, id));
  }

  async insertSession(row: SessionRow): Promise<void> {
    await this.d.insert(schema.sessions).values({
      id: row.id,
      userId: row.userId,
      tokenHash: row.tokenHash,
      expiresAt: new Date(row.expiresAt),
    });
  }

  async findSessionByHash(hash: Buffer): Promise<SessionRow | null> {
    const [row] = await this.d
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.tokenHash, hash))
      .limit(1);
    if (!row) return null;
    return { id: row.id, userId: row.userId, tokenHash: row.tokenHash, expiresAt: row.expiresAt.getTime() };
  }

  async deleteSession(id: string): Promise<void> {
    await this.d.delete(schema.sessions).where(eq(schema.sessions.id, id));
  }
}
