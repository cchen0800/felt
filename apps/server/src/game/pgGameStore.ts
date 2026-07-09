import { asc, desc, eq } from "drizzle-orm";
import type { SettleView } from "@kig/protocol";
import { db, schema } from "../db";
import { env } from "../env";
import { InMemoryGameStore, type GameStore, type HandArchive, type SettledSession, type TableSnapshot } from "./gameStore";
import type { TableConfig } from "./table";
import type { LedgerEntry, LedgerKind } from "./ledger";

/**
 * Postgres-backed GameStore over the game_tables / table_seats / ledger_entries
 * / completed_hands tables (db/schema.ts). Same interface as InMemoryGameStore,
 * so nothing above it changes. A save is one transaction: upsert the table row,
 * replace its seats, and append any new ledger entries (idempotent by seq).
 */
export class PgGameStore implements GameStore {
  private get d() {
    return db();
  }

  async saveTable(snap: TableSnapshot): Promise<void> {
    await this.d.transaction(async (tx) => {
      await tx
        .insert(schema.gameTables)
        .values({
          id: snap.id,
          config: snap.config,
          hostUserId: snap.hostUserId,
          buttonSeat: snap.buttonSeat,
          handNo: snap.handNo,
          lastHandNo: snap.lastHandNo,
          startedTs: snap.startedTs,
          biggestPot: snap.biggestPot,
          autoDeal: snap.autoDeal ?? false,
          paused: snap.paused ?? false,
          departed: snap.departed ?? {},
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: schema.gameTables.id,
          set: {
            config: snap.config,
            hostUserId: snap.hostUserId,
            buttonSeat: snap.buttonSeat,
            handNo: snap.handNo,
            lastHandNo: snap.lastHandNo,
            startedTs: snap.startedTs,
            biggestPot: snap.biggestPot,
            autoDeal: snap.autoDeal ?? false,
            paused: snap.paused ?? false,
            departed: snap.departed ?? {},
            updatedAt: new Date(),
          },
        });

      // The roster is small (≤ maxSeats) and only changes between hands, so a
      // wholesale replace is simplest and correct.
      await tx.delete(schema.tableSeats).where(eq(schema.tableSeats.tableId, snap.id));
      if (snap.seats.length)
        await tx.insert(schema.tableSeats).values(
          snap.seats.map((s) => ({
            tableId: snap.id,
            seatNo: s.seatNo,
            userId: s.userId,
            name: s.name,
            avatarUrl: s.avatarUrl ?? null,
            stack: s.stack,
          })),
        );

      // The ledger is append-only; keep entries we already have.
      if (snap.ledger.length)
        await tx
          .insert(schema.ledgerEntries)
          .values(
            snap.ledger.map((e) => ({
              tableId: snap.id,
              seq: e.seq,
              userId: e.userId,
              kind: e.kind,
              chips: e.chips,
            })),
          )
          .onConflictDoNothing();
    });
  }

  async appendHand(a: HandArchive): Promise<void> {
    await this.d
      .insert(schema.completedHands)
      .values({
        tableId: a.tableId,
        handNo: a.handNo,
        buttonSeat: a.buttonSeat,
        board: a.board,
        events: a.events,
        payouts: a.payouts,
        finalStacks: a.finalStacks,
      })
      .onConflictDoNothing();
  }

  async loadTables(): Promise<TableSnapshot[]> {
    const rows = await this.d.select().from(schema.gameTables);
    const out: TableSnapshot[] = [];
    for (const t of rows) {
      const seats = await this.d
        .select()
        .from(schema.tableSeats)
        .where(eq(schema.tableSeats.tableId, t.id))
        .orderBy(asc(schema.tableSeats.seatNo));
      const ledger = await this.d
        .select()
        .from(schema.ledgerEntries)
        .where(eq(schema.ledgerEntries.tableId, t.id))
        .orderBy(asc(schema.ledgerEntries.seq));
      out.push({
        id: t.id,
        config: t.config as TableConfig,
        hostUserId: t.hostUserId,
        buttonSeat: t.buttonSeat,
        handNo: t.handNo,
        lastHandNo: t.lastHandNo ?? null,
        startedTs: t.startedTs ?? undefined,
        biggestPot: t.biggestPot ?? undefined,
        autoDeal: t.autoDeal ?? false,
        paused: t.paused ?? false,
        departed: (t.departed as TableSnapshot["departed"]) ?? undefined,
        updatedAt: t.updatedAt ? t.updatedAt.getTime() : undefined, // epoch ms; seeds idle-close clock on boot
        seats: seats.map((s) => ({ seatNo: s.seatNo, userId: s.userId, name: s.name, avatarUrl: s.avatarUrl ?? null, stack: s.stack })),
        ledger: ledger.map<LedgerEntry>((e) => ({
          seq: e.seq,
          userId: e.userId,
          kind: e.kind as LedgerKind,
          chips: e.chips,
        })),
      });
    }
    return out;
  }

  async deleteTable(id: string): Promise<void> {
    await this.d.transaction(async (tx) => {
      await tx.delete(schema.completedHands).where(eq(schema.completedHands.tableId, id));
      await tx.delete(schema.ledgerEntries).where(eq(schema.ledgerEntries.tableId, id));
      await tx.delete(schema.tableSeats).where(eq(schema.tableSeats.tableId, id));
      await tx.delete(schema.gameTables).where(eq(schema.gameTables.id, id));
    });
  }

  async handHistory(tableId: string): Promise<HandArchive[]> {
    const rows = await this.d
      .select()
      .from(schema.completedHands)
      .where(eq(schema.completedHands.tableId, tableId))
      .orderBy(asc(schema.completedHands.handNo));
    return rows.map((r) => ({
      tableId: r.tableId,
      handNo: r.handNo,
      buttonSeat: r.buttonSeat,
      board: r.board as string[],
      events: r.events as HandArchive["events"],
      payouts: r.payouts as Record<string, string>,
      finalStacks: r.finalStacks as { seat: number; stack: string }[],
    }));
  }

  async archiveSettlement(session: Omit<SettledSession, "id">): Promise<void> {
    await this.d.insert(schema.settledSessions).values({
      tableId: session.tableId,
      name: session.name,
      smallBlind: session.smallBlind,
      bigBlind: session.bigBlind,
      handsPlayed: session.handsPlayed,
      startedTs: session.startedTs,
      endedTs: session.endedTs,
      settlement: session.settlement,
    });
  }

  async loadSettlements(): Promise<SettledSession[]> {
    const rows = await this.d
      .select()
      .from(schema.settledSessions)
      .orderBy(desc(schema.settledSessions.endedTs));
    return rows.map((r) => ({
      id: r.id,
      tableId: r.tableId,
      name: r.name,
      smallBlind: r.smallBlind,
      bigBlind: r.bigBlind,
      handsPlayed: r.handsPlayed,
      startedTs: r.startedTs ?? null,
      endedTs: r.endedTs,
      settlement: r.settlement as SettleView,
    }));
  }
}

/**
 * Pick the store from env: Postgres when a DATABASE_URL is set (prod), in-memory
 * otherwise (dev/tests) — the same rule as buildAuthService.
 */
export function buildGameStore(): GameStore {
  return env.DATABASE_URL ? new PgGameStore() : new InMemoryGameStore();
}
