import "dotenv/config";

/** Minimal typed env for Phase 0. Zod-validated config comes with real routes. */
export const env = {
  PORT: Number(process.env.PORT ?? 3000),
  HOST: process.env.HOST ?? "0.0.0.0",
  NODE_ENV: process.env.NODE_ENV ?? "development",
  PUBLIC_ORIGIN: process.env.PUBLIC_ORIGIN ?? "http://localhost:5173",
  // Where the API itself is reachable — magic links point at SERVER_ORIGIN/auth/callback.
  SERVER_ORIGIN: process.env.SERVER_ORIGIN ?? "http://localhost:3000",
  DATABASE_URL: process.env.DATABASE_URL ?? "",
  RESEND_API_KEY: process.env.RESEND_API_KEY ?? "",
  MAIL_FROM: process.env.MAIL_FROM ?? "login@felt.leveragedxlabs.com",
  // Shared table password (in-app gate). When set, the gate is enforced on the
  // WebSocket. Empty in dev = no gate.
  APP_PASSWORD: process.env.APP_PASSWORD ?? "",
  // Secret for signing the gate cookie (openssl rand -hex 32).
  SESSION_SECRET: process.env.SESSION_SECRET ?? "",
};
