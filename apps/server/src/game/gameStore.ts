import type { HandEvent } from "@kig/engine";
import type { SettleView } from "@kig/protocol";
import type { LedgerEntry } from "./ledger";
import type { TableConfig } from "./table";

/**
 * Storage boundary for game durability (docs/PLAN.md §5 / §7.6), mirroring the
 * auth store split: an in-memory implementation for dev/tests and a Postgres one
 * for production, behind one interface. The durable unit is a TABLE SNAPSHOT —
 * roster + seat stacks + ledger + hand number — which only advances at hand
 * boundaries, plus an append-only archive of completed hands. In-progress hands
 * are never written, so recovery = restore the snapshot and drop any live hand.
 */
export interface SeatSnapshot {
  seatNo: number;
  userId: string;
  name: string;
  /** Occupant's avatar URL snapshot (null for bots / avatar-less / legacy rows). */
  avatarUrl?: string | null;
  stack: bigint;
}

export interface TableSnapshot {
  id: string;
  config: TableConfig;
  hostUserId: string | null;
  buttonSeat: number | null;
  handNo: number;
  /** The hand number the host declared as the session's last (null = still open). */
  lastHandNo: number | null;
  /** Session start (epoch ms) for the end-of-session summary. Optional for legacy rows. */
  startedTs?: number;
  /** Largest pot reached this session (chips = cents). Optional for legacy rows. */
  biggestPot?: bigint;
  /** Host's auto-deal preference. Optional for legacy rows. */
  autoDeal?: boolean;
  /** Whether the table was paused. Optional for legacy rows. */
  paused?: boolean;
  /** Last durable state change (epoch ms) — drives idle-table auto-close. Optional
   *  for legacy rows; on load the store fills it from the row's updated_at. */
  updatedAt?: number;
  seats: SeatSnapshot[];
  /** Display identity for players who LEFT but remain in the ledger, keyed by
   *  userId — so settle-up survives a restart without leaking raw ids as names.
   *  Optional for legacy rows (they fall back to the old userId display). */
  departed?: Record<string, { name: string; avatarUrl: string | null }>;
  ledger: LedgerEntry[];
}

export interface HandArchive {
  tableId: string;
  handNo: number;
  buttonSeat: number;
  board: string[];
  events: HandEvent[];
  payouts: Record<string, string>; // seat -> chip amount (string)
  finalStacks: { seat: number; stack: string }[];
}

/**
 * A finished session's settle-up, archived permanently for the lobby's history
 * (survives the table row being deleted). `settlement` is the display-ready
 * SettleView (no userIds). `id` is assigned by the store on write.
 */
export interface SettledSession {
  id: string;
  tableId: string;
  name: string;
  smallBlind: number;
  bigBlind: number;
  handsPlayed: number;
  startedTs: number | null;
  endedTs: number;
  settlement: SettleView;
}

export interface GameStore {
  /** Upsert the durable checkpoint (roster + stacks + ledger + hand number). */
  saveTable(snap: TableSnapshot): Promise<void>;
  /** Append a completed hand to the history (idempotent on tableId+handNo). */
  appendHand(archive: HandArchive): Promise<void>;
  /** All persisted table snapshots — used to rehydrate on boot. */
  loadTables(): Promise<TableSnapshot[]>;
  /** Completed-hand history for a table, ascending by hand number (audit/tests). */
  handHistory(tableId: string): Promise<HandArchive[]>;
  /** Snapshot a closing table's final settle-up into the permanent archive. */
  archiveSettlement(session: Omit<SettledSession, "id">): Promise<void>;
  /** Every archived settle-up, most recent first (the lobby's session history). */
  loadSettlements(): Promise<SettledSession[]>;
  /** Permanently drop a table and its history (the owner closed it). */
  deleteTable(id: string): Promise<void>;
}

const cloneSnapshot = (s: TableSnapshot): TableSnapshot => ({
  ...s,
  config: { ...s.config },
  seats: s.seats.map((x) => ({ ...x })),
  departed: s.departed
    ? Object.fromEntries(Object.entries(s.departed).map(([k, v]) => [k, { ...v }]))
    : undefined,
  ledger: s.ledger.map((x) => ({ ...x })),
});

/**
 * In-memory store — the default in dev/tests. It faithfully round-trips
 * snapshots (deep-copied so it holds a point-in-time value, never a live
 * reference), so the same rehydration logic the Postgres path uses is fully
 * exercised without a database.
 */
export class InMemoryGameStore implements GameStore {
  private tables = new Map<string, TableSnapshot>();
  private hands = new Map<string, HandArchive[]>();
  private settlements: SettledSession[] = [];
  private nextSettlementId = 1;

  async saveTable(snap: TableSnapshot): Promise<void> {
    this.tables.set(snap.id, cloneSnapshot(snap));
  }
  async appendHand(archive: HandArchive): Promise<void> {
    const list = this.hands.get(archive.tableId) ?? [];
    if (list.some((h) => h.handNo === archive.handNo)) return; // idempotent
    list.push({ ...archive });
    this.hands.set(archive.tableId, list);
  }
  async loadTables(): Promise<TableSnapshot[]> {
    return [...this.tables.values()].map(cloneSnapshot);
  }
  async handHistory(tableId: string): Promise<HandArchive[]> {
    return [...(this.hands.get(tableId) ?? [])].sort((a, b) => a.handNo - b.handNo);
  }
  async archiveSettlement(session: Omit<SettledSession, "id">): Promise<void> {
    this.settlements.push({ id: String(this.nextSettlementId++), ...session });
  }
  async loadSettlements(): Promise<SettledSession[]> {
    return [...this.settlements].sort((a, b) => b.endedTs - a.endedTs);
  }
  async deleteTable(id: string): Promise<void> {
    this.tables.delete(id);
    this.hands.delete(id);
  }
}
