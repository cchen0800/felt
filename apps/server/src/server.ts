import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import { buildAuthService, registerAuthRoutes } from "./auth";
import { dbHealthy } from "./db";
import { env } from "./env";
import { TableRegistry } from "./game/table";
import { registerGame } from "./ws/connection";

const app = Fastify({ logger: true });
const tables = new TableRegistry();
const auth = buildAuthService();

async function start() {
  await app.register(cors, { origin: env.PUBLIC_ORIGIN, credentials: true });
  await app.register(cookie);
  await app.register(websocket);

  // Liveness (always true if the event loop is turning) + optional DB probe.
  app.get("/healthz", async () => ({
    ok: true,
    ts: Date.now(),
    db: await dbHealthy(),
  }));

  registerAuthRoutes(app, auth);

  await app.register(async (f) => {
    registerGame(f, tables, auth);
  });

  await app.listen({ port: env.PORT, host: env.HOST });
  app.log.info(`Felt server listening on http://${env.HOST}:${env.PORT}`);
}

start().catch((err) => {
  app.log.error(err);
  process.exit(1);
});
