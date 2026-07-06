import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { AuthService, SESSION_COOKIE } from "../auth";
import { InMemoryAuthStore } from "../auth/store";
import type { Clock } from "../game/clock";
import { InMemoryGameStore } from "../game/gameStore";
import { TableRegistry } from "../game/table";
import { env } from "../env";
import { registerGame } from "./connection";

// A clock that never auto-fires: a live hand stays live (no timeout/bot move), so
// the mid-hand block is deterministic and no real timers leak past the test.
const frozenClock: Clock = { now: () => 1_000_000, schedule: () => 0, cancel: () => {} };

const VALID_TABLE = { t: "create", name: "Test Table", smallBlind: 1, bigBlind: 2, maxSeats: 6, minBuyIn: 40, maxBuyIn: 200 } as const;
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const lastOf = (msgs: any[], t: string) => [...msgs].reverse().find((m) => m.t === t);
const names = (people: { name: string }[] | undefined) => (people ?? []).map((p) => p.name).sort();

/** A test WebSocket client: connects with a session cookie + the allowed Origin,
 *  records every frame, and exposes send/open/close plus a `waitFor`. */
function makeClient(url: string, token: string) {
  const ws = new WebSocket(url, { headers: { origin: env.PUBLIC_ORIGIN, cookie: `${SESSION_COOKIE}=${token}` } });
  const msgs: any[] = [];
  const waiters: { pred: (m: any) => boolean; done: (m: any) => void }[] = [];
  ws.on("message", (raw: Buffer) => {
    const m = JSON.parse(raw.toString());
    msgs.push(m);
    for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i]!.pred(m)) waiters.splice(i, 1)[0]!.done(m);
  });
  return {
    msgs,
    send: (o: unknown) => ws.send(JSON.stringify(o)),
    open: () => new Promise<void>((res, rej) => (ws.once("open", () => res()), ws.once("error", rej))),
    close: () => ws.close(),
    /** Resolve on the next frame matching `pred` (rejects after `ms`). */
    waitFor: (pred: (m: any) => boolean, ms = 1500) =>
      new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout waiting for frame")), ms);
        waiters.push({ pred, done: (m) => (clearTimeout(timer), resolve(m)) });
      }),
  };
}

describe("connection presence (single state)", () => {
  let app: FastifyInstance | null = null;
  const clients: { close: () => void }[] = [];

  afterEach(async () => {
    for (const c of clients) c.close();
    clients.length = 0;
    await app?.close();
    app = null;
  });

  /** Spin up a real WS server + two authed users; returns their session tokens + URL. */
  async function setup() {
    const auth = new AuthService(new InMemoryAuthStore(), { sendMagicLink: async () => {} }, env.SERVER_ORIGIN);
    const registry = new TableRegistry(new InMemoryGameStore(), frozenClock);
    app = Fastify();
    await app.register(websocket);
    registerGame(app, registry, auth);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;
    const url = `ws://127.0.0.1:${port}/ws`;
    const a = await auth.loginWithGoogle({ sub: "sub-a", email: "ana@x.com", name: "Ana" });
    const b = await auth.loginWithGoogle({ sub: "sub-b", email: "bea@x.com", name: "Bea" });
    return { url, tokenA: a.sessionToken, tokenB: b.sessionToken };
  }

  function connect(url: string, token: string) {
    const c = makeClient(url, token);
    clients.push(c);
    return c;
  }

  it("lists who ELSE is in the lobby (excludes self, deduped by user)", async () => {
    const { url, tokenA, tokenB } = await setup();
    const A = connect(url, tokenA);
    const B = connect(url, tokenB);
    await Promise.all([A.open(), B.open()]);

    A.send({ t: "lobby" });
    B.send({ t: "lobby" });
    await tick();

    // A sees only Bea; B sees only Ana — never themselves.
    expect(names(lastOf(A.msgs, "lobby").players)).toEqual(["Bea"]);
    expect(names(lastOf(B.msgs, "lobby").players)).toEqual(["Ana"]);
  });

  it("shows watchers at a table and auto-exits the seat when you go to the lobby (between hands)", async () => {
    const { url, tokenA, tokenB } = await setup();
    const A = connect(url, tokenA);
    const B = connect(url, tokenB);
    await Promise.all([A.open(), B.open()]);

    // A creates + sits; B joins as a watcher.
    A.send(VALID_TABLE);
    const tableId = (await A.waitFor((m) => m.t === "created")).tableId as string;
    A.send({ t: "join", tableId });
    A.send({ t: "sit", seatNo: 0, buyIn: 100 });
    B.send({ t: "join", tableId });
    await tick();

    // A (seated) sees Ana in a seat and Bea as a watcher; the watcher roster excludes A.
    const seated = lastOf(A.msgs, "table").view;
    expect(names(seated.seats)).toEqual(["Ana"]);
    expect(names(seated.watchers)).toEqual(["Bea"]);

    // A goes to the lobby between hands: the seat is released (cash out) and A is no
    // longer present at the table at all (not a watcher either).
    A.send({ t: "lobby" });
    await tick();
    const afterLeave = lastOf(B.msgs, "table").view;
    expect(names(afterLeave.seats)).toEqual([]); // Ana's seat freed
    expect(names(afterLeave.watchers)).toEqual([]); // and A is not lingering as a watcher
    // A now stands in the lobby; B is still at the table, so A's lobby roster is empty.
    expect(names(lastOf(A.msgs, "lobby").players)).toEqual([]);
  });

  it("blocks the lobby exit mid-hand ('finish this hand first') and keeps the seat", async () => {
    const { url, tokenA, tokenB } = await setup();
    const A = connect(url, tokenA);
    const B = connect(url, tokenB);
    await Promise.all([A.open(), B.open()]);

    A.send(VALID_TABLE);
    const tableId = (await A.waitFor((m) => m.t === "created")).tableId as string;
    A.send({ t: "join", tableId });
    A.send({ t: "sit", seatNo: 0, buyIn: 100 });
    B.send({ t: "join", tableId });
    B.send({ t: "sit", seatNo: 1, buyIn: 100 });
    await tick();

    // Deal a hand (frozen clock → it stays live), then A tries to bail to the lobby.
    A.send({ t: "startHand" });
    await tick();
    expect(lastOf(A.msgs, "table").view.phase).toBe("playing");

    A.send({ t: "lobby" });
    const err = await A.waitFor((m) => m.t === "error");
    expect(err.code).toBe("MID_HAND");
    // The seat is kept — B still sees Ana seated.
    expect(names(lastOf(B.msgs, "table").view.seats)).toEqual(["Ana", "Bea"]);
  });
});
