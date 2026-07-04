import "dotenv/config";

const isProd = (process.env.NODE_ENV ?? "development") !== "development";

/** Minimal typed env. `assertProdEnv()` fails-fast on missing secrets in prod. */
export const env = {
  PORT: Number(process.env.PORT ?? 3000),
  HOST: process.env.HOST ?? "0.0.0.0",
  NODE_ENV: process.env.NODE_ENV ?? "development",
  // The browser-facing origin — serves the PWA, receives the OAuth redirect back,
  // and is the only allowed WebSocket Origin. The Google redirect_uri is built
  // from this (never from request headers).
  PUBLIC_ORIGIN: process.env.PUBLIC_ORIGIN ?? "http://localhost:5173",
  SERVER_ORIGIN: process.env.SERVER_ORIGIN ?? "http://localhost:3000",
  DATABASE_URL: process.env.DATABASE_URL ?? "",
  RESEND_API_KEY: process.env.RESEND_API_KEY ?? "",
  MAIL_FROM: process.env.MAIL_FROM ?? "login@kig.leveragedxlabs.com",
  // Google OAuth (Web client). Required in prod.
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID ?? "",
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET ?? "",
  // HMAC key for signing the short-lived OAuth state cookie (openssl rand -hex 32).
  SESSION_SECRET: process.env.SESSION_SECRET ?? "",
  // Optional invite gate: comma-separated emails allowed to sign in with Google.
  // Empty/unset = open signup (any Google account). Checked case-insensitively.
  ALLOWED_GOOGLE_EMAILS: (process.env.ALLOWED_GOOGLE_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
};

/**
 * Refuse to boot in production with placeholder/empty secrets — an empty
 * SESSION_SECRET or Google client would silently disable real auth. Dev is
 * allowed to run without them (the OAuth routes just won't work until set).
 */
export function assertProdEnv(): void {
  if (!isProd) return;
  const required: [string, string][] = [
    ["DATABASE_URL", env.DATABASE_URL],
    ["SESSION_SECRET", env.SESSION_SECRET],
    ["GOOGLE_CLIENT_ID", env.GOOGLE_CLIENT_ID],
    ["GOOGLE_CLIENT_SECRET", env.GOOGLE_CLIENT_SECRET],
  ];
  const missing = required.filter(([, v]) => !v || v.length < 8).map(([k]) => k);
  if (missing.length) throw new Error(`missing/weak required env in production: ${missing.join(", ")}`);
}
