import { eq, sql } from "drizzle-orm";
import { db, schema } from "../db";
import type { AuthStore, AuthTokenRow, AvatarRecord, SessionRow, User } from "./store";

type UserRow = typeof schema.users.$inferSelect;

/** Map a users row to the domain User (shared by every lookup). */
const toUser = (row: UserRow): User => ({
  id: row.id,
  email: row.email,
  displayName: row.displayName,
  username: row.username ?? null,
  avatarKey: row.avatarKey,
  googleSub: row.googleSub ?? null,
  isActive: row.isActive,
});

/** Postgres unique-violation SQLSTATE (drizzle rethrows the underlying pg error). */
const isUniqueViolation = (e: unknown): boolean => {
  const code = (e as { code?: string; cause?: { code?: string } })?.code ?? (e as { cause?: { code?: string } })?.cause?.code;
  return code === "23505";
};

/**
 * Postgres-backed AuthStore over the users/sessions/auth_tokens/avatars tables
 * (db/schema.ts). Same interface as InMemoryAuthStore, so nothing above it
 * changes. Epoch-ms in the domain <-> timestamptz Date in the DB.
 */
export class PgAuthStore implements AuthStore {
  private get d() {
    return db();
  }

  async findUserByEmail(email: string): Promise<User | null> {
    const [row] = await this.d.select().from(schema.users).where(eq(schema.users.email, email)).limit(1);
    return row ? toUser(row) : null;
  }

  async findUserById(id: string): Promise<User | null> {
    const [row] = await this.d.select().from(schema.users).where(eq(schema.users.id, id)).limit(1);
    return row ? toUser(row) : null;
  }

  async findUserByGoogleSub(sub: string): Promise<User | null> {
    const [row] = await this.d.select().from(schema.users).where(eq(schema.users.googleSub, sub)).limit(1);
    return row ? toUser(row) : null;
  }

  async findUserByAvatarKey(avatarKey: string): Promise<User | null> {
    const [row] = await this.d.select().from(schema.users).where(eq(schema.users.avatarKey, avatarKey)).limit(1);
    return row ? toUser(row) : null;
  }

  async createUser(email: string, displayName: string): Promise<User> {
    const [row] = await this.d.insert(schema.users).values({ email, displayName }).returning();
    return toUser(row!);
  }

  async createGoogleUser(input: { email: string; displayName: string; googleSub: string }): Promise<User> {
    const [row] = await this.d
      .insert(schema.users)
      .values({ email: input.email, displayName: input.displayName, googleSub: input.googleSub })
      .returning();
    return toUser(row!);
  }

  async linkGoogleSub(userId: string, sub: string): Promise<void> {
    await this.d.update(schema.users).set({ googleSub: sub }).where(eq(schema.users.id, userId));
  }

  async setUsername(userId: string, username: string): Promise<boolean> {
    try {
      await this.d.update(schema.users).set({ username }).where(eq(schema.users.id, userId));
      return true;
    } catch (e) {
      if (isUniqueViolation(e)) return false; // lost the case-insensitive uniqueness race
      throw e;
    }
  }

  async isUsernameAvailable(username: string): Promise<boolean> {
    const [row] = await this.d
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(sql`lower(${schema.users.username}) = lower(${username})`)
      .limit(1);
    return !row;
  }

  async getAvatar(userId: string): Promise<AvatarRecord | null> {
    const [row] = await this.d.select().from(schema.avatars).where(eq(schema.avatars.userId, userId)).limit(1);
    return row ? { bytes: row.bytes, contentType: row.contentType, hash: row.hash } : null;
  }

  async avatarHash(userId: string): Promise<string | null> {
    const [row] = await this.d
      .select({ hash: schema.avatars.hash })
      .from(schema.avatars)
      .where(eq(schema.avatars.userId, userId))
      .limit(1);
    return row?.hash ?? null;
  }

  async setAvatar(userId: string, rec: AvatarRecord): Promise<void> {
    await this.d
      .insert(schema.avatars)
      .values({ userId, bytes: rec.bytes, contentType: rec.contentType, hash: rec.hash, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: schema.avatars.userId,
        set: { bytes: rec.bytes, contentType: rec.contentType, hash: rec.hash, updatedAt: new Date() },
      });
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

  async deleteAllSessionsForUser(userId: string): Promise<void> {
    await this.d.delete(schema.sessions).where(eq(schema.sessions.userId, userId));
  }
}
