import { describe, it, expect } from "vitest";
import type { Mailer } from "./mailer";
import { AuthService, SESSION_TTL_MS } from "./service";
import { InMemoryAuthStore } from "./store";

class CaptureMailer implements Mailer {
  lastUrl: string | null = null;
  lastEmail: string | null = null;
  async sendMagicLink(email: string, url: string) {
    this.lastEmail = email;
    this.lastUrl = url;
  }
}

function tokenFrom(url: string): string {
  return decodeURIComponent(new URL(url).searchParams.get("token")!);
}

function setup(nowRef = { t: 1_000_000 }) {
  const store = new InMemoryAuthStore();
  const mailer = new CaptureMailer();
  const svc = new AuthService(store, mailer, "https://felt.example", () => nowRef.t);
  return { store, mailer, svc, nowRef };
}

describe("AuthService magic-link flow", () => {
  it("request -> verify issues a session and creates the user (email normalized)", async () => {
    const { svc, mailer } = setup();
    await svc.requestMagicLink("  Chris@Example.com ");
    expect(mailer.lastEmail).toBe("chris@example.com");

    const result = await svc.verify(tokenFrom(mailer.lastUrl!));
    expect(result).not.toBeNull();
    expect(result!.user.email).toBe("chris@example.com");
    expect(result!.user.displayName).toBe("chris");

    const user = await svc.userForSession(result!.sessionToken);
    expect(user!.id).toBe(result!.user.id);
  });

  it("returning user reuses the same account", async () => {
    const { svc, mailer } = setup();
    await svc.requestMagicLink("a@b.com");
    const first = await svc.verify(tokenFrom(mailer.lastUrl!));
    await svc.requestMagicLink("a@b.com");
    const second = await svc.verify(tokenFrom(mailer.lastUrl!));
    expect(second!.user.id).toBe(first!.user.id);
  });

  it("magic-link tokens are single-use", async () => {
    const { svc, mailer } = setup();
    await svc.requestMagicLink("a@b.com");
    const token = tokenFrom(mailer.lastUrl!);
    expect(await svc.verify(token)).not.toBeNull();
    expect(await svc.verify(token)).toBeNull(); // already consumed
  });

  it("expired magic-link tokens are rejected", async () => {
    const nowRef = { t: 0 };
    const { svc, mailer } = setup(nowRef);
    await svc.requestMagicLink("a@b.com");
    nowRef.t = 16 * 60_000; // past the 15-minute TTL
    expect(await svc.verify(tokenFrom(mailer.lastUrl!))).toBeNull();
  });

  it("bad tokens and expired/absent sessions resolve to null", async () => {
    const nowRef = { t: 0 };
    const { svc, mailer } = setup(nowRef);
    expect(await svc.verify("garbage")).toBeNull();
    expect(await svc.userForSession(undefined)).toBeNull();

    await svc.requestMagicLink("a@b.com");
    const { sessionToken } = (await svc.verify(tokenFrom(mailer.lastUrl!)))!;
    expect(await svc.userForSession(sessionToken)).not.toBeNull();
    nowRef.t = SESSION_TTL_MS + 1;
    expect(await svc.userForSession(sessionToken)).toBeNull();
  });

  it("logout revokes the session immediately", async () => {
    const { svc, mailer } = setup();
    await svc.requestMagicLink("a@b.com");
    const { sessionToken } = (await svc.verify(tokenFrom(mailer.lastUrl!)))!;
    await svc.logout(sessionToken);
    expect(await svc.userForSession(sessionToken)).toBeNull();
  });
});
