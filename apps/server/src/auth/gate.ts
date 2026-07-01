import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { env } from "../env";

/**
 * Shared-password gate — a nicer alternative to a Caddy basic_auth popup. When
 * APP_PASSWORD is set (prod), a correct password yields an HMAC-signed cookie,
 * and the WebSocket `join` requires it. Stateless (survives restarts). This is
 * distinct from per-user magic-link auth, which layers on later.
 */
export const GATE_COOKIE = "felt_gate";

function gateToken(): string {
  return createHmac("sha256", env.SESSION_SECRET || "felt-dev-secret")
    .update("felt-gate-v1")
    .digest("hex");
}

export function verifyGate(cookieValue: string | undefined): boolean {
  if (!cookieValue) return false;
  const expected = Buffer.from(gateToken());
  const got = Buffer.from(cookieValue);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** The gate is only enforced when a password is configured. */
export const gateEnabled = (): boolean => env.APP_PASSWORD.length > 0;

const body = z.object({ password: z.string().min(1).max(200) });

export function registerGateRoutes(app: FastifyInstance): void {
  app.get("/auth/gate", async (req, reply) => {
    if (!gateEnabled()) return reply.send({ ok: true, gate: false });
    return verifyGate(req.cookies[GATE_COOKIE])
      ? reply.send({ ok: true, gate: true })
      : reply.code(401).send({ ok: false, gate: true });
  });

  app.post("/auth/gate", async (req, reply) => {
    const parsed = body.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "password required" });
    if (!gateEnabled()) return reply.send({ ok: true });
    if (parsed.data.password !== env.APP_PASSWORD) {
      return reply.code(401).send({ error: "wrong password" });
    }
    reply.setCookie(GATE_COOKIE, gateToken(), {
      httpOnly: true,
      secure: env.NODE_ENV !== "development",
      sameSite: "lax",
      path: "/",
      maxAge: 30 * 24 * 60 * 60,
    });
    return reply.send({ ok: true });
  });
}
