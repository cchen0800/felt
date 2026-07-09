import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/** Postgres BYTEA — session/token hashes are stored as raw bytes, never plaintext. */
const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

/**
 * Identity tables (docs/PLAN.md §5.2). Login is Google OAuth: `google_sub` is the
 * canonical, stable per-account key; `email` is unique too (legacy magic-link).
 * `username` is the unique public handle shown at the table — enforced
 * case-insensitively by the `lower(username)` unique index below. `avatar_key` is
 * an opaque per-user id used in the avatar URL so the real `userId` never leaves
 * the server (the wire deliberately carries no user ids — see @kig/protocol).
 * Sessions and auth tokens are stored hashed.
 */
export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    email: text("email").notNull().unique(),
    displayName: text("display_name").notNull(),
    /** Public handle shown at the table. Null until the user claims one. Unique
     *  case-insensitively (users_username_norm_uidx). */
    username: text("username"),
    /** Google's stable subject id — the canonical login key. */
    googleSub: text("google_sub").unique(),
    /** Opaque id for the avatar URL, so `id` (the real userId) stays off the wire. */
    avatarKey: uuid("avatar_key").notNull().default(sql`gen_random_uuid()`),
    avatarUrl: text("avatar_url"),
    venmoHandle: text("venmo_handle"),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    // Case-insensitive uniqueness for the public handle (drizzle-kit emits this as
    // an expression index; it's also hand-verified in the generated migration).
    usernameNormUidx: uniqueIndex("users_username_norm_uidx").on(sql`lower(${t.username})`),
  }),
);

/**
 * Profile-picture blobs. Kept tiny (resized ≤256px webp, EXIF stripped) and served
 * from GET /avatars/:avatarKey. Looked up via users.avatar_key so the URL leaks no
 * userId. `hash` is the content hash — it cache-busts the avatar URL (`?v=hash`).
 */
export const avatars = pgTable("avatars", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  bytes: bytea("bytes").notNull(),
  contentType: text("content_type").notNull(),
  hash: text("hash").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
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
  /** Display identity of players who left but remain in the ledger:
   *  Record<userId, { name, avatarUrl }> — settle-up labels survive a restart. */
  departed: jsonb("departed"),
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
    /** Snapshot of the occupant's avatar URL so the roster (incl. departed players)
     *  renders without a users join. Null for bots / avatar-less players. */
    avatarUrl: text("avatar_url"),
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

/**
 * Permanent settle-up archive (the lobby's "past sessions" history). A game_tables
 * row is DELETED when its table is closed or idle-swept, taking its seats/ledger/
 * hands with it — so just before that delete we snapshot the FINAL settle-up here.
 * Deliberately standalone (no FK to game_tables) so it outlives the table. The
 * `settlement` jsonb is the display-ready SettleView (names/avatars/nets/transfers
 * — carries NO userIds, same privacy rule as the wire), so a session's who-owes-whom
 * survives forever without keeping the full table around.
 */
export const settledSessions = pgTable(
  "settled_sessions",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    tableId: text("table_id").notNull(), // the (reusable) join code at settle time
    name: text("name").notNull(),
    smallBlind: integer("small_blind").notNull(),
    bigBlind: integer("big_blind").notNull(),
    handsPlayed: integer("hands_played").notNull(),
    startedTs: bigint("started_ts", { mode: "number" }), // session start, epoch ms (null = legacy)
    endedTs: bigint("ended_ts", { mode: "number" }).notNull(), // when the table closed, epoch ms
    settlement: jsonb("settlement").notNull(), // SettleView (players + transfers + balanced)
  },
  (t) => ({ endedIdx: index("settled_sessions_ended_idx").on(t.endedTs) }),
);
