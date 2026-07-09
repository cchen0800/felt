import { describe, expect, it } from "vitest";
import { FULL_DECK, type Card } from "@kig/engine";
import { InMemoryGameStore, type GameStore, type HandArchive, type SettledSession, type TableSnapshot } from "./gameStore";
import { PgGameStore } from "./pgGameStore";
import { TableRegistry } from "./table";

function deckWith(prefix: string[]): Card[] {
  const p = prefix as Card[];
  return [...p, ...FULL_DECK.filter((c) => !p.includes(c))];
}
// stub clock: tests drive actions directly, so no real timers should ever fire.
const stub = { now: () => 0, schedule: () => 0, cancel: () => {} };

// A rigged deck: holes s1=2c7d, s2=3h8c, s0=AsKs; board Qs Js Ts 2d 9h (seat0 wins).
const showdownDeck = () =>
  deckWith(["2c", "3h", "As", "7d", "8c", "Ks", "4d", "Qs", "Js", "Ts", "5c", "2d", "6c", "9h"]);

/** Seat three players and check a hand down to a seat-0 showdown win (pot 6). */
function playOneHand(reg: TableRegistry): void {
  const t = reg.getOrCreate("main");
  t.sit("u0", "Alice", 0, 100);
  t.sit("u1", "Bob", 1, 100);
  t.sit("u2", "Cara", 2, 100);
  t.startHand("u0", showdownDeck());
  t.act("u0", { kind: "call" });
  t.act("u1", { kind: "call" });
  t.act("u2", { kind: "check" });
  for (let street = 0; street < 3; street++) {
    t.act("u1", { kind: "check" });
    t.act("u2", { kind: "check" });
    t.act("u0", { kind: "check" });
  }
}

describe("game durability — snapshot / restore (in-memory store)", () => {
  it("rehydrates roster, stacks, ledger, hand number after a completed hand + top-up", async () => {
    const store = new InMemoryGameStore();
    const reg = new TableRegistry(store, stub);
    playOneHand(reg);
    const t = reg.get("main")!;
    expect(t.hand!.street).toBe("complete");
    expect(t.handNo).toBe(1);
    t.topUp("u1", 20); // Bob re-buys after the hand
    await reg.flush(); // drain write-behind persistence

    // Reboot: a fresh registry over the SAME store rebuilds from Postgres-shaped state.
    const reg2 = new TableRegistry(store, stub);
    await reg2.rehydrate();
    const t2 = reg2.get("main")!;
    const v = t2.viewFor("u0");

    expect(v.handNo).toBe(1);
    expect(v.phase).toBe("waiting"); // no live hand after recovery
    expect(v.buttonSeat).toBe(0);
    expect(t2.isHost("u0")).toBe(true);
    // Seat 0 won the 6 pot (104); Bob 98 + 20 top-up = 118; Cara 98.
    expect(v.seats.find((s) => s.seatNo === 0)!.stack).toBe(104);
    expect(v.seats.find((s) => s.seatNo === 1)!.stack).toBe(118);
    expect(v.seats.find((s) => s.seatNo === 2)!.stack).toBe(98);

    // Ledger restored: buy-ins + the top-up net out, books balance.
    const s = t2.settlement();
    expect(s.balanced).toBe(true);
    expect(s.net).toEqual({ u0: 4n, u1: -2n, u2: -2n });

    // The restored table keeps playing — button rotates, hand number advances.
    t2.startHand("u0");
    expect(t2.handNo).toBe(2);
    expect(t2.buttonSeat).toBe(1);
  });

  it("archives the completed hand (handNo, button, board, payouts, final stacks, events)", async () => {
    const store = new InMemoryGameStore();
    const reg = new TableRegistry(store, stub);
    playOneHand(reg);
    await reg.flush();
    const hist = await store.handHistory("main");
    expect(hist).toHaveLength(1);
    const h = hist[0]!;
    expect(h.handNo).toBe(1);
    expect(h.buttonSeat).toBe(0);
    expect(h.board).toEqual(["Qs", "Js", "Ts", "2d", "9h"]);
    expect(h.payouts).toEqual({ "0": "6" });
    expect(h.finalStacks).toEqual([
      { seat: 0, stack: "104" },
      { seat: 1, stack: "98" },
      { seat: 2, stack: "98" },
    ]);
    expect(h.events.length).toBeGreaterThan(0);
  });

  it("voids an unfinished hand and restores from the last completed checkpoint", async () => {
    const store = new InMemoryGameStore();
    const reg = new TableRegistry(store, stub);
    const t = reg.getOrCreate("main");
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    t.sit("u2", "Cara", 2, 100);
    t.startHand("u0", showdownDeck());
    // Take a couple of mid-hand actions but DO NOT finish the hand.
    t.act("u0", { kind: "call" });
    t.act("u1", { kind: "raise", to: 10 });
    expect(t.hand!.street).toBe("preflop"); // still in progress
    await reg.flush(); // only the pre-hand sit writes are enqueued

    // Reboot: only the pre-hand checkpoint (the three buy-ins) was ever persisted.
    const reg2 = new TableRegistry(store, stub);
    await reg2.rehydrate();
    const t2 = reg2.get("main")!;
    const v = t2.viewFor("u0");

    expect(t2.hand).toBeNull(); // in-flight hand voided
    expect(v.phase).toBe("waiting");
    expect(v.handNo).toBe(0); // nothing completed
    // Stacks restored to buy-ins — no chips were lost to the voided hand.
    for (const seatNo of [0, 1, 2]) expect(v.seats.find((s) => s.seatNo === seatNo)!.stack).toBe(100);
    expect(await store.handHistory("main")).toHaveLength(0);

    const s = t2.settlement();
    expect(s.balanced).toBe(true);
    expect(s.transfers).toHaveLength(0);

    // The voided hand's number is reused on the next start.
    t2.startHand("u0");
    expect(t2.handNo).toBe(1);
  });

  it("persists seat removal (leave cashes out and drops the seat)", async () => {
    const store = new InMemoryGameStore();
    const reg = new TableRegistry(store, stub);
    playOneHand(reg);
    reg.get("main")!.leave("u2"); // Cara leaves after the hand
    await reg.flush();

    const reg2 = new TableRegistry(store, stub);
    await reg2.rehydrate();
    const t2 = reg2.get("main")!;
    expect(t2.seatedCount()).toBe(2);
    expect(t2.viewFor("u0").seats.some((s) => s.seatNo === 2)).toBe(false);
  });
});

describe("idle-table auto-close (registry.sweepIdle)", () => {
  const TTL = 3 * 60 * 60 * 1000; // 3 hours
  // A mutable clock the test advances by hand — mirrors realClock's epoch ms.
  const movableClock = (t: { ms: number }) => ({ now: () => t.ms, schedule: () => 0, cancel: () => {} });

  it("removes only tables idle past the TTL and cascades the DB delete", async () => {
    const t = { ms: 0 };
    const store = new InMemoryGameStore();
    const reg = new TableRegistry(store, movableClock(t));

    reg.getOrCreate("A").sit("u0", "Alice", 0, 100); // last active at ms=0
    t.ms = 1000;
    reg.getOrCreate("B").sit("u1", "Bob", 0, 100); // last active at ms=1000
    await reg.flush();

    t.ms = TTL + 1; // A has been idle > 3h; B has not (idle since ms=1000)
    const closed = reg.sweepIdle(TTL);

    expect(closed).toEqual(["A"]);
    expect(reg.get("A")).toBeUndefined();
    expect(reg.get("B")).toBeDefined();
    await reg.flush(); // drain the cascading deleteTable enqueued by remove()
    expect((await store.loadTables()).map((s) => s.id)).toEqual(["B"]);
  });

  it("keeps a table alive while activity keeps touching it", async () => {
    const t = { ms: 0 };
    const reg = new TableRegistry(new InMemoryGameStore(), movableClock(t));
    reg.getOrCreate("A").sit("u0", "Alice", 0, 100);

    t.ms = TTL - 1;
    reg.get("A")!.topUp("u0", 50); // fresh activity just before the deadline → resets the clock
    t.ms = TTL + 1; // only 2ms since the top-up
    expect(reg.sweepIdle(TTL)).toEqual([]);
    expect(reg.get("A")).toBeDefined();
  });

  it("a bot-only table earns no activity from its own hands, so it still ages out", () => {
    const t = { ms: 0 };
    const reg = new TableRegistry(new InMemoryGameStore(), movableClock(t));
    const tbl = reg.getOrCreate("A");
    // Three bots, no humans (first to sit hosts, so the bot can start the hand).
    tbl.sit("bot_random_a", "B0", 0, 100);
    tbl.sit("bot_random_b", "B1", 1, 100);
    tbl.sit("bot_random_c", "B2", 2, 100); // seating bumped activity to ms=0

    t.ms = 60_000;
    tbl.startHand("bot_random_a", showdownDeck());
    tbl.act("bot_random_a", { kind: "call" });
    tbl.act("bot_random_b", { kind: "call" });
    tbl.act("bot_random_c", { kind: "check" });
    for (let street = 0; street < 3; street++) {
      tbl.act("bot_random_b", { kind: "check" });
      tbl.act("bot_random_c", { kind: "check" });
      tbl.act("bot_random_a", { kind: "check" });
    }
    expect(tbl.hand!.street).toBe("complete");
    // The hand completed at ms=60_000, but with no human seated the activity clock
    // stays at the last human touch (the sits at ms=0).
    expect(tbl.lastActivity()).toBe(0);

    t.ms = TTL + 1;
    expect(reg.sweepIdle(TTL)).toEqual(["A"]); // aged out despite bots still playing
  });

  it("seeds idle age from the persisted snapshot so it survives a restart", async () => {
    const t = { ms: 0 };
    const store = new InMemoryGameStore();
    const reg = new TableRegistry(store, movableClock(t));
    reg.getOrCreate("A").sit("u0", "Alice", 0, 100); // persisted with updatedAt=0
    await reg.flush();

    // Reboot > 3h later: the restored table must remember it was last active at ms=0,
    // not treat boot as fresh activity.
    t.ms = TTL + 1;
    const reg2 = new TableRegistry(store, movableClock(t));
    await reg2.rehydrate();
    expect(reg2.get("A")).toBeDefined();
    expect(reg2.sweepIdle(TTL)).toEqual(["A"]); // aged from persisted updatedAt, not boot time
  });
});

/**
 * An ASYNC store that (a) makes saveTable slower than appendHand and (b) enforces
 * the completed_hands -> game_tables foreign key. This reproduces the real
 * Postgres ordering hazard that a synchronous store cannot: without serialized,
 * ordered writes, a completed hand's archive races ahead of the table row it
 * references. Serialized persistence must keep it FK-safe and last-write-correct.
 */
class OrderingGameStore implements GameStore {
  private tables = new Map<string, TableSnapshot>();
  private hands = new Map<string, HandArchive[]>();
  fkViolations = 0;
  private tick(): Promise<void> {
    return Promise.resolve();
  }
  async saveTable(s: TableSnapshot): Promise<void> {
    await this.tick();
    await this.tick(); // deliberately slower than appendHand
    this.tables.set(s.id, s);
  }
  async appendHand(a: HandArchive): Promise<void> {
    await this.tick();
    if (!this.tables.has(a.tableId)) {
      this.fkViolations++;
      throw new Error("FK violation: game_tables row missing");
    }
    const list = this.hands.get(a.tableId) ?? [];
    list.push(a);
    this.hands.set(a.tableId, list);
  }
  async loadTables(): Promise<TableSnapshot[]> {
    return [...this.tables.values()];
  }
  async handHistory(id: string): Promise<HandArchive[]> {
    return [...(this.hands.get(id) ?? [])];
  }
  settlements: Omit<SettledSession, "id">[] = [];
  async archiveSettlement(s: Omit<SettledSession, "id">): Promise<void> {
    await this.tick();
    this.settlements.push(s);
  }
  async loadSettlements(): Promise<SettledSession[]> {
    return this.settlements.map((s, i) => ({ id: String(i), ...s }));
  }
  async deleteTable(id: string): Promise<void> {
    await this.tick();
    this.tables.delete(id);
    this.hands.delete(id);
  }
}

describe("write-behind persistence is serialized (FK-safe, ordered)", () => {
  it("archives the completed hand after the table row and keeps the last checkpoint", async () => {
    const store = new OrderingGameStore();
    const reg = new TableRegistry(store, stub);
    playOneHand(reg);
    await reg.flush(); // drain the ordered write queue

    expect(store.fkViolations).toBe(0); // appendHand never beat saveTable
    const [snap] = await store.loadTables();
    expect(snap!.handNo).toBe(1);
    expect(snap!.seats.find((s) => s.seatNo === 0)!.stack).toBe(104n); // final, not pre-hand
    expect(await store.handHistory("main")).toHaveLength(1);
  });
});

describe("settle-up history archive", () => {
  it("lists a live table's standings, then archives the final settle-up on removal", async () => {
    const store = new InMemoryGameStore();
    const reg = new TableRegistry(store, stub);
    playOneHand(reg); // seat0 wins the 6 pot: Alice +4, Bob −2, Cara −2
    await reg.flush();

    // While live, it appears in the history tagged `live` with current standings.
    const live = await reg.settlementHistory("u0");
    expect(live).toHaveLength(1);
    expect(live[0]!.live).toBe(true);
    expect(live[0]!.tableId).toBe("main");
    expect(live[0]!.handsPlayed).toBe(1);
    expect(live[0]!.settlement.players.find((p) => p.name === "Alice")!.net).toBe(4);

    // Closing the table archives the final settle-up, then deletes the table.
    reg.remove("main");
    await reg.flush();
    expect(reg.get("main")).toBeUndefined();

    const hist = await reg.settlementHistory("u0");
    expect(hist).toHaveLength(1);
    expect(hist[0]!.live).toBe(false);
    expect(hist[0]!.handsPlayed).toBe(1);
    expect(hist[0]!.settlement.balanced).toBe(true);
    expect(hist[0]!.settlement.players.find((p) => p.name === "Alice")!.net).toBe(4);
    expect(hist[0]!.settlement.players.find((p) => p.name === "Bob")!.net).toBe(-2);
  });

  it("does not archive a table that never dealt a hand", async () => {
    const store = new InMemoryGameStore();
    const reg = new TableRegistry(store, stub);
    const t = reg.getOrCreate("empty");
    t.sit("u0", "Alice", 0, 100); // bought in, but no hand ever played
    await reg.flush();
    reg.remove("empty");
    await reg.flush();
    expect(await store.loadSettlements()).toHaveLength(0);
  });
});

// Real Postgres path — runs on the Mini (DATABASE_URL + 0001 migration applied),
// skipped locally where there is no database.
describe.skipIf(!process.env.DATABASE_URL)("PgGameStore (Mini Postgres path)", () => {
  const id = `test-${Date.now()}`;

  it("round-trips a table snapshot + completed-hand archive through Postgres", async () => {
    const store = new PgGameStore();
    await store.saveTable({
      id,
      config: { smallBlind: 1, bigBlind: 2, maxSeats: 9, actionMs: 20_000, timeBankMs: 30_000 },
      hostUserId: "u0",
      buttonSeat: 0,
      handNo: 1,
      lastHandNo: 2,
      seats: [
        { seatNo: 0, userId: "u0", name: "Alice", stack: 104n },
        { seatNo: 1, userId: "u1", name: "Bob", stack: 96n },
      ],
      ledger: [
        { seq: 0, userId: "u0", kind: "buyin", chips: 100n },
        { seq: 1, userId: "u1", kind: "buyin", chips: 100n },
      ],
    });
    await store.appendHand({
      tableId: id,
      handNo: 1,
      buttonSeat: 0,
      board: ["Qs", "Js", "Ts", "2d", "9h"],
      events: [{ seq: 0, type: "HAND_STARTED" }],
      payouts: { "0": "8" },
      finalStacks: [{ seat: 0, stack: "104" }, { seat: 1, stack: "96" }],
    });

    const loaded = (await store.loadTables()).find((t) => t.id === id)!;
    expect(loaded.handNo).toBe(1);
    expect(loaded.lastHandNo).toBe(2); // the "last hand" flag survives a round-trip
    expect(loaded.seats.find((s) => s.seatNo === 0)!.stack).toBe(104n); // bigint round-trip
    expect(loaded.ledger).toHaveLength(2);
    const hist = await store.handHistory(id);
    expect(hist).toHaveLength(1);
    expect(hist[0]!.board).toEqual(["Qs", "Js", "Ts", "2d", "9h"]);
    expect(hist[0]!.payouts).toEqual({ "0": "8" });

    // Cleanup (cascades to seats / ledger / hands).
    const { db, schema } = await import("../db");
    const { eq } = await import("drizzle-orm");
    await db().delete(schema.gameTables).where(eq(schema.gameTables.id, id));
  });
});
