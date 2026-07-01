import { sql } from "drizzle-orm";
import { boolean, customType, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/** Postgres BYTEA — session/token hashes are stored as raw bytes, never plaintext. */
const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

/**
 * Phase 0 identity tables (docs/PLAN.md §5.2). The money/hand/ledger tables
 * land in Phase 1 alongside the engine. Emails are unique; sessions and
 * auth tokens are stored hashed.
 */
export const users = pgTable("users", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  email: text("email").notNull().unique(),
  displayName: text("display_name").notNull(),
  avatarUrl: text("avatar_url"),
  venmoHandle: text("venmo_handle"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const sessions = pgTable("sessions", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  tokenHash: bytea("token_hash").notNull(),
  userAgent: text("user_agent"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastSeen: timestamp("last_seen", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

export const authTokens = pgTable("auth_tokens", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
  email: text("email"),
  tokenHash: bytea("token_hash").notNull(),
  purpose: text("purpose").notNull(), // 'magic_link' | 'invite'
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
