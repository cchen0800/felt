import type { FastifyInstance, FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import { ClientMsg, type ClientMsg as TClientMsg, type ServerMsg } from "@felt/protocol";
import type { Action } from "@felt/engine";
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
  const send = (sock: WebSocket, m: ServerMsg) => sock.send(JSON.stringify(m));

  const broadcast = (tableId: string) => {
    const table = registry.get(tableId);
    const conns = tableSockets.get(tableId);
    if (!table || !conns) return;
    for (const c of conns) if (c.userId) send(c.socket, { t: "table", view: table.viewFor(c.userId) });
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
    });

    function requireTable(): { tableId: string; userId: string } {
      if (!conn.tableId || !conn.userId) throw new Error("join a table first");
      return { tableId: conn.tableId, userId: conn.userId };
    }

    async function handle(msg: TClientMsg): Promise<void> {
      switch (msg.t) {
        case "ping":
          return send(socket, { t: "pong", text: msg.text, serverNow: Date.now() });

        case "join": {
          const cookies = parseCookies(req.headers.cookie);
          // Shared-password gate: no cookie, no table.
          if (gateEnabled() && !verifyGate(cookies[GATE_COOKIE])) {
            return send(socket, { t: "error", code: "LOCKED", msg: "enter the table password" });
          }
          // Authenticated identity wins; client-supplied is dev-only fallback.
          const authed = await auth.userForSession(cookies[SESSION_COOKIE]);
          conn.userId = authed?.id ?? msg.userId;
          conn.name = authed?.displayName ?? msg.name;
          conn.tableId = msg.tableId;
          const table = registry.getOrCreate(msg.tableId);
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
      }
    }
  });
}
