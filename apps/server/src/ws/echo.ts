import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { ClientMsg, type ServerMsg } from "@felt/protocol";

/**
 * Phase 0 echo channel. Its only job is to prove the realtime pipe survives
 * both proxies (Caddy + Cloudflare tunnel) and to establish the pattern the
 * real game uses: every inbound frame is Zod-validated at the edge before it
 * is ever trusted, and every outbound frame is a typed ServerMsg.
 */
export function registerEcho(app: FastifyInstance): void {
  app.get("/ws", { websocket: true }, (socket: WebSocket) => {
    const send = (m: ServerMsg) => socket.send(JSON.stringify(m));

    send({ t: "welcome", serverNow: Date.now() });

    socket.on("message", (raw: Buffer) => {
      let msg: ClientMsg;
      try {
        msg = ClientMsg.parse(JSON.parse(raw.toString()));
      } catch {
        return send({ t: "error", code: "BAD_MSG", msg: "invalid message" });
      }
      if (msg.t === "ping") {
        send({ t: "pong", text: msg.text, serverNow: Date.now() });
      }
    });
  });
}
