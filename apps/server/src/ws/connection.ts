import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import { ClientMsg, type ClientMsg as TClientMsg, type PersonView, type ServerMsg } from "@kig/protocol";
import type { Action } from "@kig/engine";
import { SESSION_COOKIE, type AuthService } from "../auth";
import { env } from "../env";
import type { TableRegistry } from "../game/table";

interface Conn {
  socket: WebSocket;
  userId: string | null;
  name: string | null;
  avatarUrl: string | null;
  tableId: string | null;
}

/** Auto-close a table after this long with no activity (no hand, seat change, or host action). */
const IDLE_TABLE_TTL_MS = 3 * 60 * 60 * 1000; // 3 hours
/** How often the idle-table sweep runs. */
const IDLE_SWEEP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/**
 * Game connection handler. Validates every inbound frame with Zod, routes intents
 * to the authoritative Table, and re-broadcasts a redacted view to each client
 * after any change. Identity is bound ONCE at connection time from the session
 * cookie — the client never asserts a userId, so it cannot masquerade as another
 * player (host-only actions are now spoof-proof). The `/ws` upgrade also enforces
 * an exact Origin match (WebSocket upgrades bypass CORS — this closes CSWSH).
 */
export function registerGame(app: FastifyInstance, registry: TableRegistry, auth: AuthService): void {
  const tableSockets = new Map<string, Set<Conn>>();
  const lobbySockets = new Set<Conn>();
  const send = (sock: WebSocket, m: ServerMsg) => sock.send(JSON.stringify(m));

  // ---- presence rosters (the single source of truth for "who is where") ----
  // A conn lives in lobbySockets XOR tableSockets[tableId], so these two sets ARE
  // the presence state. Both rosters dedupe by userId (multiple tabs count once) and
  // exclude the viewer, so the UI reads "who ELSE is here".
  const lobbyPeople = (exceptUserId: string | null): PersonView[] => {
    const seen = new Set<string>();
    const out: PersonView[] = [];
    for (const c of lobbySockets) {
      if (!c.userId || c.userId === exceptUserId || seen.has(c.userId)) continue;
      seen.add(c.userId);
      out.push({ name: c.name ?? "Player", avatarUrl: c.avatarUrl });
    }
    return out;
  };
  const watchersOf = (tableId: string, exceptUserId: string | null): PersonView[] => {
    const set = tableSockets.get(tableId);
    if (!set) return [];
    const table = registry.get(tableId);
    const seen = new Set<string>();
    const out: PersonView[] = [];
    for (const c of set) {
      if (!c.userId || c.userId === exceptUserId || seen.has(c.userId)) continue;
      if (table && table.seatOf(c.userId) !== undefined) continue; // seated → shown as a seat, not a watcher
      seen.add(c.userId);
      out.push({ name: c.name ?? "Player", avatarUrl: c.avatarUrl });
    }
    return out;
  };
  /** True if `userId` still has another live connection at `tableId` (another tab) —
   *  so one tab going to the lobby must NOT release a seat the user is still holding. */
  const hasOtherConnAt = (userId: string, tableId: string, except: Conn): boolean => {
    const set = tableSockets.get(tableId);
    if (!set) return false;
    for (const c of set) if (c !== except && c.userId === userId) return true;
    return false;
  };

  const broadcast = (tableId: string) => {
    const table = registry.get(tableId);
    const conns = tableSockets.get(tableId);
    // A table's own state changed — refresh its players (with a per-viewer watcher
    // roster) AND the lobby watchers (seated counts / phase show in the lobby list).
    if (table && conns) for (const c of conns) if (c.userId) send(c.socket, { t: "table", view: { ...table.viewFor(c.userId), watchers: watchersOf(tableId, c.userId) } });
    broadcastLobby();
  };

  // Per-viewer so each player's own tables are flagged (isHost) for lobby delete, and
  // the roster reads "who else is in the lobby with me".
  const lobbyFor = (userId: string | null) => registry.list().map((t) => t.lobbyView(userId));
  const broadcastLobby = () => {
    if (lobbySockets.size === 0) return;
    for (const c of lobbySockets) send(c.socket, { t: "lobby", tables: lobbyFor(c.userId), players: lobbyPeople(c.userId) });
  };

  // Reap tables no one has touched in IDLE_TABLE_TTL_MS. Same close path as a host
  // "delete": send anyone still watching a `closed` frame (they drop back to the
  // lobby), then refresh the lobby list for everyone else.
  const idleSweep = setInterval(() => {
    const closed = registry.sweepIdle(IDLE_TABLE_TTL_MS);
    if (closed.length === 0) return;
    for (const tableId of closed) {
      const conns = tableSockets.get(tableId);
      if (conns) {
        for (const c of conns) send(c.socket, { t: "closed", tableId });
        tableSockets.delete(tableId);
      }
    }
    broadcastLobby();
  }, IDLE_SWEEP_INTERVAL_MS);
  idleSweep.unref?.(); // the sweep alone must not keep the process (or a test) alive
  app.addHook("onClose", () => clearInterval(idleSweep));

  // Reject the upgrade unless the browser's Origin is exactly our app origin.
  // Fail-closed: a missing or mismatched Origin never gets a socket.
  const originCheck = async (req: FastifyRequest, reply: FastifyReply) => {
    const origin = req.headers.origin;
    if (!origin || origin !== env.PUBLIC_ORIGIN) {
      return reply.code(403).send("forbidden origin");
    }
  };

  app.get("/ws", { websocket: true, preValidation: originCheck }, async (socket: WebSocket, req: FastifyRequest) => {
    // Bind identity from the session cookie ONCE, at connect. No valid session =>
    // an unauthenticated socket that can only ping; every action requires auth.
    const authed = await auth.userForSession(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
    const conn: Conn = {
      socket,
      userId: authed?.id ?? null,
      name: authed ? (authed.username ?? authed.displayName) : null,
      avatarUrl: authed ? await auth.avatarUrlForUser(authed) : null,
      tableId: null,
    };
    send(socket, { t: "welcome", serverNow: Date.now() });

    // Per-connection flood guard. Every message can trigger a full per-viewer
    // re-serialization to every socket at the table (~15× amplification), and the
    // HTTP rate limiter never sees WS frames. Normal play is a few messages a
    // second at the very worst; a token bucket (burst 30, refill 15/s) never
    // touches an honest client. Sustained flooding closes the socket.
    let rateTokens = 30;
    let rateLastRefill = Date.now();
    let rateDropStreak = 0;
    const allowMessage = (): boolean => {
      const now = Date.now();
      rateTokens = Math.min(30, rateTokens + ((now - rateLastRefill) / 1000) * 15);
      rateLastRefill = now;
      if (rateTokens >= 1) {
        rateTokens -= 1;
        rateDropStreak = 0;
        return true;
      }
      rateDropStreak += 1;
      if (rateDropStreak > 200) socket.close(1008, "rate limit");
      return false;
    };

    socket.on("message", async (raw: Buffer) => {
      if (!allowMessage()) {
        // One warning per streak — answering every flooded frame would be its own leak.
        if (rateDropStreak === 1) send(socket, { t: "error", code: "RATE", msg: "slow down" });
        return;
      }
      let msg: TClientMsg;
      try {
        msg = ClientMsg.parse(JSON.parse(raw.toString()));
      } catch {
        return send(socket, { t: "error", code: "BAD_MSG", msg: "invalid message" });
      }
      try {
        await handle(msg);
      } catch (e) {
        send(socket, { t: "error", code: "REJECTED", msg: e instanceof Error ? e.message : "error" });
      }
    });

    socket.on("close", () => {
      const from = conn.tableId;
      // A dropped socket keeps its seat (a refresh/blip must NOT cash you out) — it
      // only leaves the presence sets. Broadcast so others see the watcher/lobby
      // roster shrink live.
      if (from) tableSockets.get(from)?.delete(conn);
      lobbySockets.delete(conn);
      if (from) broadcast(from);
      else broadcastLobby();
    });

    function requireTable(): { tableId: string; userId: string } {
      if (!conn.tableId || !conn.userId) throw new Error("join a table first");
      return { tableId: conn.tableId, userId: conn.userId };
    }

    /**
     * Move this connection to the lobby — the single-state exit. If it's the user's
     * LAST connection at their current table, release the seat too (cash out to the
     * ledger). Returns false, changing nothing, when a live hand blocks the seat
     * release (`Table.leave` throws mid-hand) — the caller reports MID_HAND so the
     * player "finishes the hand first". A watcher (no seat) always leaves freely.
     */
    function detachToLobby(): boolean {
      const from = conn.tableId;
      if (from && conn.userId) {
        const table = registry.get(from);
        if (table && table.seatOf(conn.userId) !== undefined && !hasOtherConnAt(conn.userId, from, conn)) {
          try {
            table.leave(conn.userId);
          } catch {
            return false; // live hand — keep the seat and stay subscribed to the table
          }
        }
        tableSockets.get(from)?.delete(conn);
        conn.tableId = null;
        lobbySockets.add(conn);
        broadcast(from); // refresh the old table's players + watchers AND every lobby roster (incl. this newcomer)
      } else {
        lobbySockets.add(conn);
        broadcastLobby();
      }
      return true;
    }

    /** Every non-ping action requires a bound session identity. */
    function requireAuth(): boolean {
      if (conn.userId) return true;
      send(socket, { t: "error", code: "AUTH", msg: "sign in to play" });
      return false;
    }

    async function handle(msg: TClientMsg): Promise<void> {
      switch (msg.t) {
        case "ping":
          return send(socket, { t: "pong", text: msg.text, serverNow: Date.now() });

        case "lobby": {
          if (!requireAuth()) return;
          // Going to the lobby is a true exit: it releases your seat (cash out) so a
          // player is only ever in the lobby OR at one table — never holding a seat
          // they're not sitting at. A live hand blocks it ("finish this hand first").
          if (!detachToLobby()) return send(socket, { t: "error", code: "MID_HAND", msg: "finish this hand first" });
          return;
        }

        case "create": {
          if (!requireAuth()) return;
          const table = registry.create(msg, conn.userId ?? undefined); // validates cross-field constraints (throws → REJECTED)
          send(socket, { t: "created", tableId: table.id });
          return broadcastLobby();
        }

        case "join": {
          if (!requireAuth()) return;
          const table = registry.get(msg.tableId);
          if (!table) return send(socket, { t: "error", code: "NO_TABLE", msg: "that table no longer exists" });
          const from = conn.tableId;
          if (from && from !== msg.tableId) {
            // Single-state: joining another table gives up the seat at the old one.
            // Best-effort — a live hand keeps the parked seat (opening an invite mid-
            // hand must not force a fold), unlike the client-gated lobby exit.
            const old = registry.get(from);
            if (old && conn.userId && old.seatOf(conn.userId) !== undefined && !hasOtherConnAt(conn.userId, from, conn)) {
              try {
                old.leave(conn.userId);
              } catch {
                /* mid-hand: keep the parked seat at the old table */
              }
            }
            tableSockets.get(from)?.delete(conn); // drop the prior table's set
            broadcast(from); // refresh the old table's players/watchers + lobby
          }
          conn.tableId = msg.tableId;
          lobbySockets.delete(conn); // now watching a table, not the lobby
          table.setOnChange(() => broadcast(msg.tableId));
          let set = tableSockets.get(msg.tableId);
          if (!set) tableSockets.set(msg.tableId, (set = new Set()));
          set.add(conn);
          return broadcast(msg.tableId);
        }

        case "sit": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.sit(userId, conn.name ?? "Player", msg.seatNo, msg.buyIn, conn.avatarUrl);
          return broadcast(tableId);
        }

        case "topUp": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.topUp(userId, msg.amount);
          return broadcast(tableId);
        }

        case "chat": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.postChat(userId, conn.name ?? "Player", msg.text, conn.avatarUrl, msg.kind ?? "text");
          return broadcast(tableId);
        }

        case "leave": {
          // Same single-state exit as going to the lobby (the Dock "Leave" button and
          // the ‹ Lobby arrow share one path): release the seat and drop to the lobby.
          if (!requireAuth()) return;
          if (!detachToLobby()) return send(socket, { t: "error", code: "MID_HAND", msg: "finish this hand first" });
          return;
        }

        case "startHand": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.startHand(userId);
          return broadcast(tableId);
        }

        case "action": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.act(userId, msg.action as Action);
          return broadcast(tableId);
        }

        case "handHistory": {
          const { tableId, userId } = requireTable();
          // Reply only to the asker — the log is per-viewer (isYou) and pull-based.
          return send(socket, { t: "handLog", tableId, hands: registry.get(tableId)!.historyFor(userId) });
        }

        case "settlements": {
          // The lobby's "past sessions" history: every table ever (live + archived),
          // newest first. Pull-based, reply only to the asker. Auth-gated like the
          // lobby — the payload carries no userIds, but it's still member-only data.
          if (!requireAuth()) return;
          const sessions = await registry.settlementHistory(conn.userId!);
          return send(socket, { t: "settlements", sessions });
        }

        case "showCards": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.showCards(userId, msg.which);
          return broadcast(tableId);
        }

        case "addBot": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.addBot(userId, msg.seatNo, msg.style, msg.buyIn);
          return broadcast(tableId);
        }

        case "removeBot": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.removeBot(userId, msg.seatNo);
          return broadcast(tableId);
        }

        case "lastHand": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.callLastHand(userId, msg.on);
          return broadcast(tableId);
        }

        case "setAutoDeal": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.setAutoDeal(userId, msg.on);
          return broadcast(tableId);
        }

        case "setPaused": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.setPaused(userId, msg.on);
          return broadcast(tableId);
        }

        case "setActionTime": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.setActionTime(userId, msg.seconds);
          return broadcast(tableId);
        }

        case "straddle": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.toggleStraddle(userId, msg.on);
          return broadcast(tableId);
        }

        case "bombNext": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.armBombPot(userId, msg.mode);
          return broadcast(tableId);
        }

        case "runItChoice": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.chooseRunout(userId, msg.choice);
          return broadcast(tableId);
        }

        case "setStraddle": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.setStraddleAllowed(userId, msg.on);
          return broadcast(tableId);
        }

        case "setRunItTwice": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.setRunItTwice(userId, msg.on);
          return broadcast(tableId);
        }

        case "deleteTable": {
          // `tableId` targets a table from the lobby; otherwise close the one you're at.
          if (!conn.userId) throw new Error("who are you?");
          const tableId = msg.tableId ?? conn.tableId;
          if (!tableId) throw new Error("no table to close");
          const table = registry.get(tableId);
          if (!table) return; // already gone
          if (!table.isHost(conn.userId)) throw new Error("only the table owner can close the table");
          registry.remove(tableId);
          // Tell everyone watching it's closed (they return to the lobby), then
          // drop the socket set and refresh the lobby list for everyone else.
          const conns = tableSockets.get(tableId);
          if (conns) {
            for (const c of conns) send(c.socket, { t: "closed", tableId });
            tableSockets.delete(tableId);
          }
          return broadcastLobby();
        }
      }
    }
  });
}
