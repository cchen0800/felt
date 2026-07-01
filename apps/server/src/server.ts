import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import { buildAuthService, registerAuthRoutes } from "./auth";
import { registerGateRoutes } from "./auth/gate";
import { dbHealthy } from "./db";
import { env } from "./env";
import { TableRegistry } from "./game/table";
import { registerGame } from "./ws/connection";

const app = Fastify({ logger: true });
const tables = new TableRegistry();
const auth = buildAuthService();

// In production the server also serves the built PWA (single origin, so the
// WebSocket, auth cookie, and SPA all live under one hostname). In dev the web
// runs on Vite :5173 and this dir doesn't exist, so we skip it.
const webDist = fileURLToPath(new URL("../../web/dist", import.meta.url));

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

  registerGateRoutes(app);
  registerAuthRoutes(app, auth);

  await app.register(async (f) => {
    registerGame(f, tables, auth);
  });

  // Serve the built PWA + SPA fallback (prod only; skipped in dev).
  if (existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      const apiPath =
        req.url.startsWith("/auth") || req.url.startsWith("/ws") || req.url === "/healthz";
      if (req.method === "GET" && !apiPath) return reply.sendFile("index.html");
      return reply.code(404).send({ error: "not found" });
    });
    app.log.info(`serving web app from ${webDist}`);
  }

  await app.listen({ port: env.PORT, host: env.HOST });
  app.log.info(`Felt server listening on http://${env.HOST}:${env.PORT}`);
}

start().catch((err) => {
  app.log.error(err);
  process.exit(1);
});
