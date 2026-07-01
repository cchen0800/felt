import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import { dbHealthy } from "./db";
import { env } from "./env";
import { registerEcho } from "./ws/echo";

const app = Fastify({ logger: true });

async function start() {
  await app.register(cors, { origin: env.PUBLIC_ORIGIN, credentials: true });
  await app.register(websocket);

  // Liveness (always true if the event loop is turning) + optional DB probe.
  app.get("/healthz", async () => ({
    ok: true,
    ts: Date.now(),
    db: await dbHealthy(),
  }));

  await app.register(async (f) => {
    registerEcho(f);
  });

  await app.listen({ port: env.PORT, host: env.HOST });
  app.log.info(`Felt server listening on http://${env.HOST}:${env.PORT}`);
}

start().catch((err) => {
  app.log.error(err);
  process.exit(1);
});
