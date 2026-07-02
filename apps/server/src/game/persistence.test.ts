import { describe, expect, it } from "vitest";
import { FULL_DECK, type Card } from "@kig/engine";
import { InMemoryGameStore, type GameStore, type HandArchive, type TableSnapshot } from "./gameStore";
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
