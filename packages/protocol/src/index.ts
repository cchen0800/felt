import { z } from "zod";

/**
 * @felt/protocol — the single source of truth for every message on the wire.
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

/** Fields a player picks when creating a table (the "full config" lobby form). */
export const CreateTable = z.object({
  name: z.string().min(1).max(40),
  smallBlind: z.number().int().min(1).max(100_000),
  bigBlind: z.number().int().min(1).max(200_000),
  maxSeats: z.number().int().min(2).max(9),
  minBuyIn: z.number().int().min(1).max(100_000_000),
  maxBuyIn: z.number().int().min(1).max(100_000_000),
});
export type CreateTable = z.infer<typeof CreateTable>;

export const ClientMsg = z.discriminatedUnion("t", [
  z.object({ t: z.literal("ping"), text: z.string().max(500) }),
  /** Subscribe to the lobby: receive the live table list + updates. */
  z.object({ t: z.literal("lobby") }),
  /** Create a new table (server replies with `created`, then the client joins it). */
  CreateTable.extend({ t: z.literal("create") }),
  z.object({
    t: z.literal("join"),
    tableId: z.string().min(1).max(64),
    userId: z.string().min(1).max(64),
    name: z.string().min(1).max(24),
  }),
  z.object({ t: z.literal("sit"), seatNo: z.number().int().min(0).max(8), buyIn: z.number().int().positive() }),
  z.object({ t: z.literal("topUp"), amount: z.number().int().positive().max(1_000_000) }),
  z.object({ t: z.literal("leave") }),
  z.object({ t: z.literal("startHand") }),
  z.object({ t: z.literal("action"), action: GameAction }),
]);
export type ClientMsg = z.infer<typeof ClientMsg>;

// ---------- server -> client ----------

export const SeatView = z.object({
  seatNo: z.number(),
  name: z.string(),
  stack: z.number(),
  committedThisRound: z.number(),
  status: z.enum(["active", "folded", "allin", "idle"]),
  hasCards: z.boolean(),
  /** Present ONLY for you, or for a contesting player at showdown. */
  holeCards: z.array(z.string()).length(2).nullable(),
  isYou: z.boolean(),
  isButton: z.boolean(),
  isToAct: z.boolean(),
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
  seats: z.array(SeatView),
  legal: LegalView,
  payouts: z.record(z.string(), z.number()).optional(),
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
});
export type LobbyTableView = z.infer<typeof LobbyTableView>;

export const ServerMsg = z.discriminatedUnion("t", [
  z.object({ t: z.literal("welcome"), serverNow: z.number() }),
  z.object({ t: z.literal("pong"), text: z.string(), serverNow: z.number() }),
  z.object({ t: z.literal("lobby"), tables: z.array(LobbyTableView) }),
  z.object({ t: z.literal("created"), tableId: z.string() }),
  z.object({ t: z.literal("table"), view: TableView }),
  z.object({ t: z.literal("error"), code: z.string(), msg: z.string() }),
]);
export type ServerMsg = z.infer<typeof ServerMsg>;

export const parseClientMsg = (raw: unknown): ClientMsg => ClientMsg.parse(raw);
