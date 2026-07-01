import { describe, it, expect } from "vitest";
import { FULL_DECK, type Card } from "@felt/engine";
import { InMemoryGameStore } from "./gameStore";
import { Table, TableRegistry } from "./table";

const deck = (): Card[] => [...FULL_DECK];
// stub clock: these tests drive actions directly, so no real timers should fire
const stub = { now: () => 0, schedule: () => 0, cancel: () => {} };

const validOpts = {
  name: "Friday Night",
  smallBlind: 1,
  bigBlind: 2,
  maxSeats: 6,
  minBuyIn: 40,
  maxBuyIn: 200,
};

describe("TableRegistry.create", () => {
  it("creates a table with a unique short id and lobby-visible config", () => {
    const r = new TableRegistry(new InMemoryGameStore(), stub);
    const t = r.create(validOpts);
    expect(t.id).toMatch(/^[A-Z2-9]{5}$/); // no ambiguous 0/O/1/I
    const lv = t.lobbyView();
    expect(lv).toMatchObject({ name: "Friday Night", smallBlind: 1, bigBlind: 2, maxSeats: 6, minBuyIn: 40, maxBuyIn: 200, seated: 0, phase: "waiting", handNo: 0 });
    expect(r.get(t.id)).toBe(t);
    expect(r.list()).toHaveLength(1);
  });

  it("hands out distinct ids across many creates", () => {
    const r = new TableRegistry(new InMemoryGameStore(), stub);
    const ids = new Set(Array.from({ length: 40 }, () => r.create(validOpts).id));
    expect(ids.size).toBe(40);
    expect(r.list()).toHaveLength(40);
  });

  it("lists newest table first", () => {
    const r = new TableRegistry(new InMemoryGameStore(), stub);
    const a = r.create({ ...validOpts, name: "A" });
    const b = r.create({ ...validOpts, name: "B" });
    expect(r.list().map((t) => t.id)).toEqual([b.id, a.id]);
  });

  it("rejects incoherent stakes / buy-in bounds", () => {
    const r = new TableRegistry(new InMemoryGameStore(), stub);
    expect(() => r.create({ ...validOpts, smallBlind: 5, bigBlind: 2 })).toThrow(); // bb < sb
    expect(() => r.create({ ...validOpts, minBuyIn: 200, maxBuyIn: 40 })).toThrow(); // max < min
    expect(() => r.create({ ...validOpts, bigBlind: 100, minBuyIn: 40 })).toThrow(); // min < bb
    expect(() => r.create({ ...validOpts, name: "   " })).toThrow(); // blank name
    expect(r.list()).toHaveLength(0);
  });

  it("persists the empty table so it survives a reboot", async () => {
    const store = new InMemoryGameStore();
    const r = new TableRegistry(store, stub);
    const id = r.create(validOpts).id;
    await r.flush();
    const snaps = await store.loadTables();
    expect(snaps.map((s) => s.id)).toContain(id);

    // A fresh registry rehydrates it into the lobby with the same config.
    const r2 = new TableRegistry(store, stub);
    await r2.rehydrate();
    expect(r2.get(id)?.lobbyView().name).toBe("Friday Night");
  });
});

describe("buy-in bounds are enforced at sit", () => {
  const cfg = { smallBlind: 1, bigBlind: 2, maxSeats: 6, actionMs: 20_000, timeBankMs: 30_000, minBuyIn: 40, maxBuyIn: 200 };

  it("rejects buy-ins outside the table's range and accepts one inside", () => {
    const t = new Table("t", cfg, stub);
    expect(() => t.sit("u0", "A", 0, 30)).toThrow(); // below min
    expect(() => t.sit("u1", "B", 1, 300)).toThrow(); // above max
    t.sit("u2", "C", 2, 100);
    expect(t.seatedCount()).toBe(1);
  });
});

describe("lobbyView reflects live state", () => {
  const cfg = { smallBlind: 1, bigBlind: 2, maxSeats: 6, actionMs: 20_000, timeBankMs: 30_000, name: "Live", minBuyIn: 40, maxBuyIn: 200 };

  it("tracks seated count and phase as the hand progresses", () => {
    const t = new Table("t", cfg, stub);
    expect(t.lobbyView()).toMatchObject({ seated: 0, phase: "waiting" });
    t.sit("u0", "A", 0, 100);
    t.sit("u1", "B", 1, 100);
    expect(t.lobbyView()).toMatchObject({ seated: 2, phase: "waiting", handNo: 0 });
    t.startHand("u0", deck());
    expect(t.lobbyView()).toMatchObject({ seated: 2, phase: "playing", handNo: 1 });
  });
});
