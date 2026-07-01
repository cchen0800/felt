import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { env } from "../env";
import type { AuthService } from "./service";
import { SESSION_TTL_MS } from "./service";

export const SESSION_COOKIE = "felt_session";
const requestBody = z.object({ email: z.string().email() });

/**
 * Auth HTTP routes. `POST /auth/request` emails a magic link; `GET /auth/callback`
 * consumes it and sets an HttpOnly session cookie, then redirects to the app.
 * `GET /auth/me` / `POST /auth/logout` round it out. No response reveals whether
 * an email exists (no account enumeration).
 */
export function registerAuthRoutes(app: FastifyInstance, auth: AuthService): void {
  app.post("/auth/request", async (req, reply) => {
    const parsed = requestBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid email" });
    await auth.requestMagicLink(parsed.data.email);
    return reply.send({ ok: true }); // always ok
  });

  app.get("/auth/callback", async (req, reply) => {
    const token = (req.query as { token?: unknown }).token;
    if (typeof token !== "string") return reply.code(400).send("missing token");
    const result = await auth.verify(token);
    if (!result) return reply.code(400).send("invalid or expired link");
    reply.setCookie(SESSION_COOKIE, result.sessionToken, {
      httpOnly: true,
      secure: env.NODE_ENV !== "development",
      sameSite: "lax",
      path: "/",
      maxAge: Math.floor(SESSION_TTL_MS / 1000),
    });
    return reply.redirect(env.PUBLIC_ORIGIN);
  });

  app.get("/auth/me", async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    const user = await auth.userForSession(token);
    if (!user) return reply.code(401).send({ error: "unauthenticated" });
    return reply.send({ id: user.id, email: user.email, displayName: user.displayName });
  });

  app.post("/auth/logout", async (req, reply) => {
    await auth.logout(req.cookies[SESSION_COOKIE]);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return reply.send({ ok: true });
  });
}
