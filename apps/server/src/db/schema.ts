import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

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

/**
 * Game durability (docs/PLAN.md §5 / §7.6). The durable checkpoint is a table's
 * roster + seat stacks + ledger + hand number, all of which only advance at hand
 * boundaries. Completed hands are archived for history. Unfinished hands are
 * NEVER persisted, so a mid-hand crash simply resumes from the last checkpoint
 * (the in-progress hand is voided — no chips ever left the seats). Chips are
 * bigint columns; hand-history snapshots carry chip amounts as strings in jsonb.
 */
export const gameTables = pgTable("game_tables", {
  id: text("id").primaryKey(),
  config: jsonb("config").notNull(),
  hostUserId: text("host_user_id"),
  buttonSeat: integer("button_seat"),
  handNo: integer("hand_no").notNull().default(0),
  lastHandNo: integer("last_hand_no"), // the announced final hand (null = session open)
  startedTs: bigint("started_ts", { mode: "number" }), // session start, epoch ms (null = legacy)
  biggestPot: bigint("biggest_pot", { mode: "bigint" }), // largest pot this session (chips=cents)
  autoDeal: boolean("auto_deal").notNull().default(false), // host's auto-deal preference
  paused: boolean("paused").notNull().default(false), // table paused by the host
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const tableSeats = pgTable(
  "table_seats",
  {
    tableId: text("table_id")
      .notNull()
      .references(() => gameTables.id, { onDelete: "cascade" }),
    seatNo: integer("seat_no").notNull(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    stack: bigint("stack", { mode: "bigint" }).notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.tableId, t.seatNo] }) }),
);

export const ledgerEntries = pgTable(
  "ledger_entries",
  {
    tableId: text("table_id")
      .notNull()
      .references(() => gameTables.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    userId: text("user_id").notNull(),
    kind: text("kind").notNull(), // 'buyin' | 'topup' | 'cashout'
    chips: bigint("chips", { mode: "bigint" }).notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.tableId, t.seq] }) }),
);

export const completedHands = pgTable(
  "completed_hands",
  {
    tableId: text("table_id")
      .notNull()
      .references(() => gameTables.id, { onDelete: "cascade" }),
    handNo: integer("hand_no").notNull(),
    buttonSeat: integer("button_seat").notNull(),
    board: jsonb("board").notNull(), // string[]
    events: jsonb("events").notNull(), // HandEvent[]
    payouts: jsonb("payouts").notNull(), // Record<seat, chip-string>
    finalStacks: jsonb("final_stacks").notNull(), // { seat, stack: chip-string }[]
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.tableId, t.handNo] }) }),
);
