import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { ClientMsg, type ClientMsg as TClientMsg, type ServerMsg } from "@felt/protocol";
import type { Action } from "@felt/engine";
import type { TableRegistry } from "../game/table";

interface Conn {
  socket: WebSocket;
  userId: string | null;
  name: string | null;
  tableId: string | null;
}

/**
 * Game connection handler. Validates every inbound frame with Zod, routes
 * intents to the authoritative Table, and re-broadcasts a freshly redacted
 * view to each connected client after any change. Phase 1 uses full snapshots
 * (deltas/animations come later); identity is a client-supplied userId until
 * magic-link auth lands.
 */
export function registerGame(app: FastifyInstance, registry: TableRegistry): void {
  const tableSockets = new Map<string, Set<Conn>>();
  const send = (sock: WebSocket, m: ServerMsg) => sock.send(JSON.stringify(m));

  const broadcast = (tableId: string) => {
    const table = registry.get(tableId);
    const conns = tableSockets.get(tableId);
    if (!table || !conns) return;
    for (const c of conns) if (c.userId) send(c.socket, { t: "table", view: table.viewFor(c.userId) });
  };

  app.get("/ws", { websocket: true }, (socket: WebSocket) => {
    const conn: Conn = { socket, userId: null, name: null, tableId: null };
    send(socket, { t: "welcome", serverNow: Date.now() });

    socket.on("message", (raw: Buffer) => {
      let msg: TClientMsg;
      try {
        msg = ClientMsg.parse(JSON.parse(raw.toString()));
      } catch {
        return send(socket, { t: "error", code: "BAD_MSG", msg: "invalid message" });
      }
      try {
        handle(msg);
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

    function handle(msg: TClientMsg): void {
      switch (msg.t) {
        case "ping":
          return send(socket, { t: "pong", text: msg.text, serverNow: Date.now() });

        case "join": {
          conn.userId = msg.userId;
          conn.name = msg.name;
          conn.tableId = msg.tableId;
          const table = registry.getOrCreate(msg.tableId);
          // Timer-driven auto-actions (fold/check on timeout) broadcast via this.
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
