import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { Mailer } from "./mailer";
import { registerAuthRoutes, SESSION_COOKIE } from "./routes";
import { AuthService } from "./service";
import { InMemoryAuthStore } from "./store";

class CaptureMailer implements Mailer {
  lastUrl: string | null = null;
  async sendMagicLink(_email: string, url: string) {
    this.lastUrl = url;
  }
}

async function buildApp() {
  const mailer = new CaptureMailer();
  const svc = new AuthService(new InMemoryAuthStore(), mailer, "http://localhost:3000");
  const app = Fastify();
  await app.register(cookie);
  registerAuthRoutes(app, svc);
  await app.ready();
  return { app, mailer };
}

const tokenFrom = (url: string) => decodeURIComponent(new URL(url).searchParams.get("token")!);
const cookieValue = (res: { headers: Record<string, unknown> }) => {
  const sc = res.headers["set-cookie"];
  const header = Array.isArray(sc) ? sc[0] : (sc as string);
  return String(header).split(";")[0]!; // "felt_session=..."
};

describe("auth routes", () => {
  it("request -> callback sets a session cookie -> /auth/me returns the user", async () => {
    const { app, mailer } = await buildApp();

    const r1 = await app.inject({ method: "POST", url: "/auth/request", payload: { email: "a@b.com" } });
    expect(r1.statusCode).toBe(200);

    const cb = await app.inject({
      method: "GET",
      url: `/auth/callback?token=${encodeURIComponent(tokenFrom(mailer.lastUrl!))}`,
    });
    expect(cb.statusCode).toBe(302);
    const session = cookieValue(cb);
    expect(session).toContain(SESSION_COOKIE);

    const me = await app.inject({ method: "GET", url: "/auth/me", headers: { cookie: session } });
    expect(me.statusCode).toBe(200);
    expect(me.json().email).toBe("a@b.com");
  });

  it("rejects an invalid email and an invalid/expired token", async () => {
    const { app } = await buildApp();
    expect((await app.inject({ method: "POST", url: "/auth/request", payload: { email: "nope" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/auth/callback?token=bad" })).statusCode).toBe(400);
  });

  it("/auth/me is 401 without a session; logout revokes it", async () => {
    const { app, mailer } = await buildApp();
    expect((await app.inject({ method: "GET", url: "/auth/me" })).statusCode).toBe(401);

    await app.inject({ method: "POST", url: "/auth/request", payload: { email: "a@b.com" } });
    const cb = await app.inject({
      method: "GET",
      url: `/auth/callback?token=${encodeURIComponent(tokenFrom(mailer.lastUrl!))}`,
    });
    const session = cookieValue(cb);

    expect((await app.inject({ method: "POST", url: "/auth/logout", headers: { cookie: session } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/auth/me", headers: { cookie: session } })).statusCode).toBe(401);
  });
});
