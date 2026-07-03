import type { FastifyInstance, FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import { ClientMsg, type ClientMsg as TClientMsg, type ServerMsg } from "@kig/protocol";
import type { Action } from "@kig/engine";
import { SESSION_COOKIE, type AuthService } from "../auth";
import { GATE_COOKIE, gateEnabled, verifyGate } from "../auth/gate";
import type { TableRegistry } from "../game/table";

interface Conn {
  socket: WebSocket;
  userId: string | null;
  name: string | null;
  tableId: string | null;
}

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
 * after any change. Identity comes from the session cookie when present (an
 * authenticated user cannot masquerade as another); it falls back to the
 * client-supplied name only for un-authed dev play.
 */
export function registerGame(app: FastifyInstance, registry: TableRegistry, auth: AuthService): void {
  const tableSockets = new Map<string, Set<Conn>>();
  const lobbySockets = new Set<Conn>();
  const send = (sock: WebSocket, m: ServerMsg) => sock.send(JSON.stringify(m));

  const broadcast = (tableId: string) => {
    const table = registry.get(tableId);
    const conns = tableSockets.get(tableId);
    // A table's own state changed — refresh its players AND the lobby watchers
    // (seated counts / phase are visible in the lobby list).
    if (table && conns) for (const c of conns) if (c.userId) send(c.socket, { t: "table", view: table.viewFor(c.userId) });
    broadcastLobby();
  };

  // Per-viewer so each player's own tables are flagged (isHost) for lobby delete.
  const lobbyFor = (userId: string | null) => registry.list().map((t) => t.lobbyView(userId));
  const broadcastLobby = () => {
    if (lobbySockets.size === 0) return;
    for (const c of lobbySockets) send(c.socket, { t: "lobby", tables: lobbyFor(c.userId) });
  };

  app.get("/ws", { websocket: true }, (socket: WebSocket, req: FastifyRequest) => {
    const conn: Conn = { socket, userId: null, name: null, tableId: null };
    send(socket, { t: "welcome", serverNow: Date.now() });

    socket.on("message", async (raw: Buffer) => {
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
      if (conn.tableId) tableSockets.get(conn.tableId)?.delete(conn);
      lobbySockets.delete(conn);
    });

    function requireTable(): { tableId: string; userId: string } {
      if (!conn.tableId || !conn.userId) throw new Error("join a table first");
      return { tableId: conn.tableId, userId: conn.userId };
    }

    /** The shared-password gate must be satisfied to see or touch any table. */
    function gateOk(): boolean {
      if (!gateEnabled()) return true;
      return verifyGate(parseCookies(req.headers.cookie)[GATE_COOKIE]);
    }

    async function handle(msg: TClientMsg): Promise<void> {
      switch (msg.t) {
        case "ping":
          return send(socket, { t: "pong", text: msg.text, serverNow: Date.now() });

        case "lobby": {
          if (!gateOk()) return send(socket, { t: "error", code: "LOCKED", msg: "enter the table password" });
          // Identify the viewer (auth cookie wins; else the client-supplied id) so
          // the lobby can flag the tables they host — same identity rule as `join`.
          const authed = await auth.userForSession(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
          if (authed) conn.userId = authed.id;
          else if (msg.userId) conn.userId = msg.userId;
          // Moving to the lobby view leaves the table's broadcast set (the seat,
          // if any, stays — it's keyed by userId in the Table, not the socket).
          if (conn.tableId) tableSockets.get(conn.tableId)?.delete(conn);
          conn.tableId = null;
          lobbySockets.add(conn);
          return send(socket, { t: "lobby", tables: lobbyFor(conn.userId) });
        }

        case "create": {
          if (!gateOk()) return send(socket, { t: "error", code: "LOCKED", msg: "enter the table password" });
          // Resolve identity (auth cookie wins) so the creator owns the table — the
          // lobby subscribe usually set conn.userId already, but be robust either way.
          const authed = await auth.userForSession(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
          if (authed) conn.userId = authed.id;
          const table = registry.create(msg, conn.userId ?? undefined); // validates cross-field constraints (throws → REJECTED)
          send(socket, { t: "created", tableId: table.id });
          return broadcastLobby();
        }

        case "join": {
          const cookies = parseCookies(req.headers.cookie);
          // Shared-password gate: no cookie, no table.
          if (gateEnabled() && !verifyGate(cookies[GATE_COOKIE])) {
            return send(socket, { t: "error", code: "LOCKED", msg: "enter the table password" });
          }
          const table = registry.get(msg.tableId);
          if (!table) return send(socket, { t: "error", code: "NO_TABLE", msg: "that table no longer exists" });
          // Authenticated identity wins; client-supplied is dev-only fallback.
          const authed = await auth.userForSession(cookies[SESSION_COOKIE]);
          conn.userId = authed?.id ?? msg.userId;
          conn.name = authed?.displayName ?? msg.name;
          if (conn.tableId && conn.tableId !== msg.tableId) tableSockets.get(conn.tableId)?.delete(conn); // drop a prior table's set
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
          registry.get(tableId)!.sit(userId, conn.name ?? "Player", msg.seatNo, msg.buyIn);
          return broadcast(tableId);
        }

        case "topUp": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.topUp(userId, msg.amount);
          return broadcast(tableId);
        }

        case "chat": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.postChat(userId, conn.name ?? "Player", msg.text);
          return broadcast(tableId);
        }

        case "leave": {
          const { tableId, userId } = requireTable();
          registry.get(tableId)!.leave(userId);
          return broadcast(tableId);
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
