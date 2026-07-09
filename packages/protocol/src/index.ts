import { z } from "zod";

/**
 * @kig/protocol — the single source of truth for every message on the wire.
 * Both server and web import these Zod schemas, so a mismatch is a compile
 * error and every inbound frame is validated at the edge before the engine
 * ever sees it.
 *
 * Chips cross the wire as plain numbers (safe for home-game stakes). Internally
 * the server + engine keep everything in bigint — the invariant that matters
 * (docs/PLAN.md §5.1) holds where the money actually lives.
 */

// ---------- client -> server ----------

export const RaiseAction = z.object({ kind: z.literal("raise"), to: z.number().int().nonnegative() });
export const SimpleAction = z.object({ kind: z.enum(["fold", "check", "call"]) });
export const GameAction = z.union([SimpleAction, RaiseAction]);
export type GameAction = z.infer<typeof GameAction>;

/**
 * A computer opponent's playing style. The server maps each to a pure policy that
 * chooses only from the engine's legal actions (see apps/server/game/botPolicy).
 * A bot's style is encoded in its server-generated userId, so it needs no extra
 * persisted column — the seat's existing userId/name/stack round-trip it.
 */
export const BotStyle = z.enum(["balanced", "station", "aggressive", "nit", "random"]);
export type BotStyle = z.infer<typeof BotStyle>;

/** Human-friendly labels for the bot styles, shared by the lobby + table UI. Each
 *  is a distinct *personality* over one competent baseline: every bot reads its
 *  actual equity (pot odds + hand strength) — the style only tunes how tight,
 *  aggressive, and bluffy it plays. "The Reg" is the well-rounded default. */
export const BOT_STYLE_META: { id: BotStyle; label: string; blurb: string }[] = [
  { id: "balanced", label: "The Reg", blurb: "Solid all-rounder — plays position and pot odds" },
  { id: "station", label: "Calling Station", blurb: "Loves to call, hates to fold — rarely raises" },
  { id: "aggressive", label: "Maniac", blurb: "Bets, raises, and bluffs a lot — piles on pressure" },
  { id: "nit", label: "The Rock", blurb: "Very tight — only puts chips in with a strong hand" },
  { id: "random", label: "Wildcard", blurb: "Loose and unpredictable — capable of anything" },
];

/** Fun table personas for computer opponents — a fixed name+emoji pool shared by
 *  the server (which hands each bot a unique name) and the web (which paints the
 *  matching emoji onto the bot's avatar disc). Single source of truth so the two
 *  never drift. Independent of the bot's *style* — the emoji is just identity. */
export const BOT_PERSONAS: { name: string; emoji: string }[] = [
  { name: "Rocky", emoji: "🥊" }, { name: "Doyle", emoji: "🤠" }, { name: "Slick", emoji: "🦈" },
  { name: "Vegas", emoji: "🎰" }, { name: "Lucky", emoji: "🍀" }, { name: "Gus", emoji: "🎩" },
  { name: "Bluffy", emoji: "😏" }, { name: "Ace", emoji: "🎯" }, { name: "Tilt", emoji: "🤬" },
  { name: "Ivey", emoji: "🧊" }, { name: "Maverick", emoji: "🕶️" }, { name: "Scotty", emoji: "🥃" },
  { name: "Cadillac", emoji: "🚗" }, { name: "Fossil", emoji: "🦖" }, { name: "Riva", emoji: "🌊" },
  { name: "Chips", emoji: "🍟" }, { name: "Nova", emoji: "🌟" }, { name: "Bandit", emoji: "🦝" },
  { name: "Sushi", emoji: "🍣" }, { name: "Pixel", emoji: "👾" }, { name: "Zen", emoji: "🧘" },
  { name: "Duchess", emoji: "👑" }, { name: "Turbo", emoji: "🏎️" }, { name: "Yeti", emoji: "❄️" },
];

/** Bomb-pot board mode: run only to the flop (then bet normally) or all the way
 *  to the river with no betting. */
export const BombPotMode = z.enum(["flop", "river"]);
export type BombPotMode = z.infer<typeof BombPotMode>;

/** Fields a player picks when creating a table (the "full config" lobby form). */
export const CreateTable = z.object({
  name: z.string().min(1).max(40),
  smallBlind: z.number().int().min(1).max(100_000),
  bigBlind: z.number().int().min(1).max(200_000),
  maxSeats: z.number().int().min(2).max(9),
  minBuyIn: z.number().int().min(1).max(100_000_000),
  maxBuyIn: z.number().int().min(1).max(100_000_000),
  /** Bots to pre-seat at full stacks the moment the table is born (lobby setup). */
  bots: z.array(BotStyle).max(8).optional(),
  // ---- Phase-2 action features (all optional; default off for legacy tables) ----
  /** Allow players to post a UTG straddle (a voluntary 2×BB before the deal). */
  straddle: z.boolean().optional(),
  /** Offer run-it-twice when players are all-in with cards to come. */
  runItTwice: z.boolean().optional(),
  /** Auto-deal a bomb pot every N hands (0/undefined = only when the host triggers one). */
  bombPotEvery: z.number().int().min(0).max(50).optional(),
  /** Chips each player antes into a bomb pot (defaults to the big blind). */
  bombPotAnte: z.number().int().min(1).max(1_000_000).optional(),
  /** Board mode for auto/host-triggered bomb pots. */
  bombPotMode: BombPotMode.optional(),
});
export type CreateTable = z.infer<typeof CreateTable>;

export const ClientMsg = z.discriminatedUnion("t", [
  z.object({ t: z.literal("ping"), text: z.string().max(500) }),
  /** Subscribe to the lobby: receive the live table list + updates. Identity comes
   *  from the authenticated session cookie — the client asserts no userId. */
  z.object({ t: z.literal("lobby") }),
  /** Create a new table (server replies with `created`, then the client joins it). */
  CreateTable.extend({ t: z.literal("create") }),
  /** Join a table. Identity (userId + display name + avatar) is derived server-side
   *  from the session cookie — never sent by the client (no impersonation). */
  z.object({ t: z.literal("join"), tableId: z.string().min(1).max(64) }),
  z.object({ t: z.literal("sit"), seatNo: z.number().int().min(0).max(8), buyIn: z.number().int().positive() }),
  /** Post to the table's chat — a typed line (`kind:"text"`, default) or a one-tap
   *  emoji reaction (`kind:"emoji"`). Any joined player, seated or watching. */
  z.object({ t: z.literal("chat"), text: z.string().trim().min(1).max(280), kind: z.enum(["text", "emoji"]).optional() }),
  z.object({ t: z.literal("topUp"), amount: z.number().int().positive().max(1_000_000) }),
  z.object({ t: z.literal("leave") }),
  z.object({ t: z.literal("startHand") }),
  z.object({ t: z.literal("action"), action: GameAction }),
  /** Ask for this table's recent completed-hand history (the "previous hands" viewer). */
  z.object({ t: z.literal("handHistory") }),
  /** Ask for the settle-up history of ALL tables ever — live tables' current
   *  standings plus the permanent archive of closed sessions (newest first). */
  z.object({ t: z.literal("settlements") }),
  /** Voluntarily reveal your hole card(s) after a hand you didn't show down (a fold
   *  or an uncontested win) — a bluff-flash or a slow-roll. Shows to the whole table
   *  and is recorded in that hand's history. */
  z.object({ t: z.literal("showCards"), which: z.enum(["both", "first", "second"]) }),
  /** Host-only, between hands: seat a bot of `style` at `seatNo`, buying in `buyIn`. */
  z.object({
    t: z.literal("addBot"),
    seatNo: z.number().int().min(0).max(8),
    style: BotStyle,
    buyIn: z.number().int().positive(),
  }),
  /** Host-only, between hands: remove the bot occupying `seatNo`. */
  z.object({ t: z.literal("removeBot"), seatNo: z.number().int().min(0).max(8) }),
  /** Host-only: permanently close a table (everyone is returned to the lobby).
   *  `tableId` targets a table from the lobby list; omit it to close the one you're at. */
  z.object({ t: z.literal("deleteTable"), tableId: z.string().min(1).max(64).optional() }),
  /** Host-only: announce (on) or cancel (off) that this is the session's last hand. */
  z.object({ t: z.literal("lastHand"), on: z.boolean() }),
  /** Host-only: turn auto-deal on/off — the server starts each new hand
   *  automatically (after a short beat) once ≥2 players have chips. */
  z.object({ t: z.literal("setAutoDeal"), on: z.boolean() }),
  /** Host-only: pause/resume the table — freezes the action clock and suspends
   *  auto-deal until resumed. */
  z.object({ t: z.literal("setPaused"), on: z.boolean() }),
  /** Host-only: set the base turn clock — how many seconds each player gets to
   *  act before their time bank kicks in (and then auto-check/fold). Takes effect
   *  on the next player's turn; never yanks the clock from someone mid-decision. */
  z.object({ t: z.literal("setActionTime"), seconds: z.number().int().min(10).max(120) }),
  // ---- Phase-2 action features ----
  /** Toggle YOUR straddle preference: when on, you auto-post a UTG straddle the
   *  hands you're under the gun (if the table allows straddles). */
  z.object({ t: z.literal("straddle"), on: z.boolean() }),
  /** Host-only: arm the NEXT hand as a bomb pot in the given board mode. */
  z.object({ t: z.literal("bombNext"), mode: BombPotMode }),
  /** Respond to a run-it-twice offer while all-in with cards to come. */
  z.object({ t: z.literal("runItChoice"), choice: z.enum(["once", "twice"]) }),
  /** Host-only: allow/disallow straddles for the table. */
  z.object({ t: z.literal("setStraddle"), on: z.boolean() }),
  /** Host-only: enable/disable the run-it-twice offer for the table. */
  z.object({ t: z.literal("setRunItTwice"), on: z.boolean() }),
]);
export type ClientMsg = z.infer<typeof ClientMsg>;

// ---------- server -> client ----------

/** A person's public presence badge — name + avatar, no userId (same privacy rule
 *  as SeatView). Used for the lobby roster and a table's watchers. */
export const PersonView = z.object({ name: z.string(), avatarUrl: z.string().nullable() });
export type PersonView = z.infer<typeof PersonView>;

export const SeatView = z.object({
  seatNo: z.number(),
  name: z.string(),
  /** The player's profile-picture URL (opaque /avatars/<key>), or null for bots /
   *  avatar-less players. Carries no userId — same privacy rule as `name`. */
  avatarUrl: z.string().nullable(),
  stack: z.number(),
  committedThisRound: z.number(),
  status: z.enum(["active", "folded", "allin", "idle"]),
  hasCards: z.boolean(),
  /** Present for you (both cards), or for cards revealed to the table — at a
   *  contested showdown (both), or when a player voluntarily SHOWS after the hand.
   *  A revealed-but-partial hand carries the shown card(s) and `null` for the
   *  card(s) still hidden (rendered face-down). */
  holeCards: z.array(z.string().nullable()).length(2).nullable(),
  /** Which of this seat's cards are PUBLICLY revealed (showdown or voluntary show),
   *  as `[card0, card1]` booleans. `[false,false]` when the hand is concealed. Lets
   *  a player's own client know what it has already shown. */
  shown: z.array(z.boolean()).length(2),
  /** Human-readable best hand ("Two Pair", "Flush") — only when both cards are shown. */
  handRank: z.string().nullable(),
  isYou: z.boolean(),
  /** A computer opponent — the UI tags it and the host can remove it between hands. */
  isBot: z.boolean(),
  /** The table owner (host) — surfaced so every seat clearly shows who runs the table. */
  isHost: z.boolean(),
  isButton: z.boolean(),
  isToAct: z.boolean(),
  /** What this seat last did this betting round, for the action badge
   *  (RAISE/CALL/CHECK/…). `amount` is the total chips committed this round.
   *  null before the seat acts and after each street advance. */
  lastAction: z
    .object({ kind: z.enum(["fold", "check", "call", "bet", "raise", "allin"]), amount: z.number().nonnegative() })
    .nullable(),
});
export type SeatView = z.infer<typeof SeatView>;

export const LegalView = z
  .object({
    canFold: z.boolean(),
    canCheck: z.boolean(),
    canCall: z.boolean(),
    callAmount: z.number(),
    canRaise: z.boolean(),
    minRaiseTo: z.number(),
    maxRaiseTo: z.number(),
  })
  .nullable();
export type LegalView = z.infer<typeof LegalView>;

/** One player's line in the settle-up ledger. Chips settle 1:1 with dollars.
 *  Deliberately carries NO raw userId — identity is unauthenticated (client-asserted
 *  until magic-link auth lands), so leaking a player's id to the whole table would
 *  let anyone impersonate them for host-only actions. `isYou` is server-computed. */
export const SettlePlayer = z.object({
  name: z.string(),
  avatarUrl: z.string().nullable(),
  boughtIn: z.number(), // total buy-ins + top-ups
  chips: z.number(), // chips currently on the table (seated) or taken off (left)
  net: z.number(), // signed result: + up, − down
  seated: z.boolean(),
  isYou: z.boolean(),
});
export type SettlePlayer = z.infer<typeof SettlePlayer>;

/** A single "who owes whom" transfer; from/to are display names. */
export const SettleTransfer = z.object({ from: z.string(), to: z.string(), amount: z.number() });
export type SettleTransfer = z.infer<typeof SettleTransfer>;

/** The session settle-up: per-player nets + the minimized set of transfers. */
export const SettleView = z.object({
  players: z.array(SettlePlayer),
  transfers: z.array(SettleTransfer),
  balanced: z.boolean(),
});
export type SettleView = z.infer<typeof SettleView>;

/** One table-chat line. Carries the sender's display name only (no userId — same
 *  privacy rule as SettlePlayer); `isYou` is computed per-viewer server-side. */
export const ChatMessage = z.object({
  id: z.number(),
  name: z.string(),
  avatarUrl: z.string().nullable(),
  text: z.string(),
  /** "emoji" = a one-tap reaction (rendered as a big floating glyph); "text" = a typed line. */
  kind: z.enum(["text", "emoji"]),
  /** The sender's seat when they posted — so the client can pop the bubble from their pod.
   *  null if they were watching (unseated), in which case it simply doesn't surface on a seat. */
  seatNo: z.number().nullable(),
  ts: z.number(),
  isYou: z.boolean(),
});
export type ChatMessage = z.infer<typeof ChatMessage>;

/** One seat's line in a completed hand's history entry. `holeCards` (and the
 *  derived `handRank`) appear ONLY for players who SHOWED at a contested
 *  showdown — the same privacy rule as live play, so folded/mucked hands are
 *  never recorded. `isYou` is computed per-viewer server-side. */
export const HandLogSeat = z.object({
  seatNo: z.number(),
  name: z.string(),
  avatarUrl: z.string().nullable(),
  /** Cards this seat exposed this hand — at showdown (both), or by voluntarily
   *  showing after a fold/uncontested win. `null` overall if nothing was shown;
   *  a single-card show carries `[card, null]`. */
  holeCards: z.array(z.string().nullable()).length(2).nullable(),
  handRank: z.string().nullable(),
  /** Chips this seat won in the hand (0 if they didn't win). */
  won: z.number(),
  /** Signed swing for the hand: won − chips put in. */
  net: z.number(),
  folded: z.boolean(),
  isYou: z.boolean(),
});
export type HandLogSeat = z.infer<typeof HandLogSeat>;

/** A completed hand as shown in the "previous hands" viewer. */
export const HandLogEntry = z.object({
  handNo: z.number(),
  buttonSeat: z.number(),
  /** Each run's board (one entry normally, two when the hand was run twice). */
  boards: z.array(z.array(z.string())),
  /** Total pot for the hand (chips = cents). */
  pot: z.number(),
  /** ≥2 players saw it through — cards were shown. (Uncontested wins reveal none.) */
  wentToShowdown: z.boolean(),
  /** This hand's bomb-pot board mode, or null on a normal hand. */
  bombPot: BombPotMode.nullable(),
  players: z.array(HandLogSeat),
});
export type HandLogEntry = z.infer<typeof HandLogEntry>;

export const TableView = z.object({
  tableId: z.string(),
  name: z.string(),
  maxSeats: z.number(),
  minBuyIn: z.number(),
  maxBuyIn: z.number(),
  smallBlind: z.number(),
  bigBlind: z.number(),
  phase: z.enum(["waiting", "playing", "complete"]),
  handNo: z.number(),
  street: z.string(),
  board: z.array(z.string()),
  pot: z.number(),
  currentBet: z.number(),
  buttonSeat: z.number().nullable(),
  toActSeat: z.number().nullable(),
  /** Epoch ms when the current actor's clock (base + time bank) expires. */
  deadlineTs: z.number().nullable(),
  /** Server clock at send time — clients render the countdown against this, not local time. */
  serverNow: z.number(),
  youSeat: z.number().nullable(),
  isHost: z.boolean(),
  /** The host has called the last hand — the current/next hand is the final one. */
  lastCall: z.boolean(),
  /** The final hand has been played; no more hands can be dealt (time to settle up). */
  sessionEnded: z.boolean(),
  /** Host has enabled auto-deal — the server starts each hand automatically. */
  autoDeal: z.boolean(),
  /** Host has paused the table — the action clock is frozen and auto-deal is suspended. */
  paused: z.boolean(),
  /** The base turn clock in seconds — how long each player has to act before their
   *  time bank kicks in. Host-configurable (see the `setActionTime` intent). */
  actionSeconds: z.number(),
  /** Epoch ms the session (table) started — clients render duration against `serverNow`. */
  startedTs: z.number(),
  /** The largest pot reached in any hand this session (chips = cents). */
  biggestPot: z.number(),
  seats: z.array(SeatView),
  /** Everyone present at the table without a seat — the "railbirds" watching. Deduped
   *  per user and excluding the viewer, so the UI reads "N others watching". */
  watchers: z.array(PersonView),
  legal: LegalView,
  payouts: z.record(z.string(), z.number()).optional(),
  /** Live settle-up: who's up/down and the minimized "who owes whom". */
  settlement: SettleView,
  /** Recent table chat (oldest→newest), capped server-side. Ephemeral — not persisted. */
  chat: z.array(ChatMessage),
  // ---- Phase-2 action features ----
  /** Table config: straddles allowed / run-it-twice enabled / auto-bomb frequency. */
  straddleAllowed: z.boolean(),
  runItTwice: z.boolean(),
  bombPotEvery: z.number(),
  /** The viewer has opted to auto-straddle when under the gun. */
  youStraddle: z.boolean(),
  /** The seat that posted a straddle THIS hand (for the badge), or null. */
  straddleSeat: z.number().nullable(),
  /** This hand's bomb-pot board mode (marker), or null on a normal hand. */
  bombPotMode: BombPotMode.nullable(),
  /** A bomb pot the host has armed for the NEXT hand, or null. */
  bombArmed: BombPotMode.nullable(),
  /** How many boards this hand ran (1 normally, 2 when run twice). */
  runs: z.number(),
  /** Each run's board (`boards[0]` mirrors `board`). One entry for a normal hand. */
  boards: z.array(z.array(z.string())),
  /** A live run-it-twice offer, sent ONLY to the contesting all-in players. */
  runoutPrompt: z
    .object({
      /** Epoch ms the offer auto-resolves to "once". */
      deadlineTs: z.number().nullable(),
      /** The viewer's own choice so far, or null if they haven't picked. */
      youChoice: z.enum(["once", "twice"]).nullable(),
      /** How many contesting players still haven't chosen. */
      waiting: z.number(),
    })
    .nullable(),
});
export type TableView = z.infer<typeof TableView>;

/** One row in the lobby list — the summary a player sees before joining. */
export const LobbyTableView = z.object({
  id: z.string(),
  name: z.string(),
  smallBlind: z.number(),
  bigBlind: z.number(),
  seated: z.number(),
  maxSeats: z.number(),
  minBuyIn: z.number(),
  maxBuyIn: z.number(),
  phase: z.enum(["waiting", "playing", "complete"]),
  handNo: z.number(),
  /** True when the viewer owns this table — they can delete it from the lobby. */
  isHost: z.boolean(),
  /** Seated players (seat order) — name + avatar for the lobby's avatar stack.
   *  No userId, so nothing here can be used to impersonate. */
  players: z.array(PersonView),
});
export type LobbyTableView = z.infer<typeof LobbyTableView>;

/** One row in the lobby's settle-up history — a session's final "who owes whom",
 *  for both closed sessions (from the permanent archive) and currently-live tables
 *  (their standings so far). `live` tags the latter; `id` is a stable key. Carries
 *  no userIds — the embedded SettleView is already redacted. */
export const SettledSessionView = z.object({
  id: z.string(),
  tableId: z.string(),
  name: z.string(),
  smallBlind: z.number(),
  bigBlind: z.number(),
  handsPlayed: z.number(),
  startedTs: z.number().nullable(),
  endedTs: z.number().nullable(), // null while the table is still live
  live: z.boolean(),
  settlement: SettleView,
});
export type SettledSessionView = z.infer<typeof SettledSessionView>;

export const ServerMsg = z.discriminatedUnion("t", [
  z.object({ t: z.literal("welcome"), serverNow: z.number() }),
  z.object({ t: z.literal("pong"), text: z.string(), serverNow: z.number() }),
  /** The lobby list PLUS who else is standing in the lobby (roster excludes the viewer). */
  z.object({ t: z.literal("lobby"), tables: z.array(LobbyTableView), players: z.array(PersonView) }),
  z.object({ t: z.literal("created"), tableId: z.string() }),
  z.object({ t: z.literal("table"), view: TableView }),
  /** Recent completed hands for a table (newest first) — reply to `handHistory`. */
  z.object({ t: z.literal("handLog"), tableId: z.string(), hands: z.array(HandLogEntry) }),
  /** Settle-up history for every table ever (newest first) — reply to `settlements`. */
  z.object({ t: z.literal("settlements"), sessions: z.array(SettledSessionView) }),
  /** The table you're watching was closed by its owner — go back to the lobby. */
  z.object({ t: z.literal("closed"), tableId: z.string() }),
  z.object({ t: z.literal("error"), code: z.string(), msg: z.string() }),
]);
export type ServerMsg = z.infer<typeof ServerMsg>;

export const parseClientMsg = (raw: unknown): ClientMsg => ClientMsg.parse(raw);
