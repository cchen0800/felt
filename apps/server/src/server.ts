import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import { buildAuthService, registerGoogleAuthRoutes, registerProfileRoutes } from "./auth";
import { MAX_AVATAR_INPUT_BYTES } from "./auth/avatar";
import { dbHealthy } from "./db";
import { assertProdEnv, env } from "./env";
import { buildGameStore } from "./game/pgGameStore";
import { TableRegistry } from "./game/table";
import { isAssetPath } from "./static-fallback";
import { registerGame } from "./ws/connection";

const app = Fastify({ logger: true });
const tables = new TableRegistry(buildGameStore());
const auth = buildAuthService();

// In production the server also serves the built PWA (single origin, so the
// WebSocket, auth cookie, and SPA all live under one hostname). In dev the web
// runs on Vite :5173 and this dir doesn't exist, so we skip it.
const webDist = fileURLToPath(new URL("../../web/dist", import.meta.url));

async function start() {
  assertProdEnv(); // fail fast on missing/weak secrets in production

  // Security headers + CSP. Same-origin only, plus data: images (avatars/icons)
  // and ws/wss for the socket. `style-src 'unsafe-inline'` is required by React's
  // inline styles. Kept minimal so the PWA (service worker + inline styles) works.
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        // 'unsafe-inline' for React inline styles; fonts.googleapis for the app's
        // web-font stylesheet (@import), fonts.gstatic for the font files.
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
        imgSrc: ["'self'", "data:", "blob:"],
        connectSrc: ["'self'", "ws:", "wss:"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
      },
    },
    // The OAuth flow navigates cross-site to Google and back; don't isolate.
    crossOriginOpenerPolicy: false,
    crossOriginEmbedderPolicy: false,
  });
  await app.register(cors, { origin: env.PUBLIC_ORIGIN, credentials: true });
  await app.register(cookie);
  await app.register(rateLimit, { global: false, max: 60, timeWindow: "1 minute" });
  await app.register(multipart, { limits: { fileSize: MAX_AVATAR_INPUT_BYTES, files: 1, fields: 4 } });
  // Cap WS frames well above any legitimate message (a chat line is ≤280 chars;
  // ws's default is 100 MiB — a free memory/CPU lever for any authed client).
  await app.register(websocket, { options: { maxPayload: 16 * 1024 } });

  // Boot recovery: rebuild tables from Postgres (roster/stacks/ledger/hand no.);
  // unfinished hands are voided. Never fatal — start empty if recovery fails.
  try {
    await tables.rehydrate();
  } catch (e) {
    app.log.error({ e }, "table rehydration failed; starting with empty tables");
  }

  // Liveness (always true if the event loop is turning) + optional DB probe.
  app.get("/healthz", async () => ({
    ok: true,
    ts: Date.now(),
    db: await dbHealthy(),
  }));

  // Auth surface (OAuth code exchange, /auth/me, username claims, avatar up/download).
  // Individual sensitive routes opt into rate limiting via their own route config.
  registerGoogleAuthRoutes(app, auth);
  registerProfileRoutes(app, auth);

  await app.register(async (f) => {
    registerGame(f, tables, auth);
  });

  // Serve the built PWA + SPA fallback (prod only; skipped in dev).
  if (existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      const pathname = req.url.split("?")[0] ?? req.url;
      const apiPath =
        pathname.startsWith("/auth") || pathname.startsWith("/ws") || pathname === "/healthz";
      // SPA fallback only for navigation routes; a missing static asset must 404
      // loudly rather than serve index.html (docs/QA_SESSION.md D1).
      if (req.method === "GET" && !apiPath && !isAssetPath(pathname)) return reply.sendFile("index.html");
      return reply.code(404).send({ error: "not found", path: pathname });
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
