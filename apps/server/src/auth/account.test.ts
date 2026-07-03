import { describe, expect, it } from "vitest";
import type { Mailer } from "./mailer";
import { AuthService, buildAvatarUrl, validateUsername } from "./service";
import { InMemoryAuthStore } from "./store";

class NoMailer implements Mailer {
  async sendMagicLink() {}
}

function setup(now = { t: 1_000_000 }) {
  const store = new InMemoryAuthStore();
  const svc = new AuthService(store, new NoMailer(), "https://felt.example", () => now.t);
  return { store, svc, now };
}

describe("google login / account linking", () => {
  it("creates a new account keyed on the Google sub (email lowercased, no username yet)", async () => {
    const { svc } = setup();
    const r = await svc.loginWithGoogle({ sub: "g1", email: "  Ann@Example.com ", name: "Ann" });
    expect(r.user.googleSub).toBe("g1");
    expect(r.user.email).toBe("ann@example.com");
    expect(r.user.username).toBeNull();
    // repeat login resolves the SAME account by sub
    const again = await svc.loginWithGoogle({ sub: "g1", email: "ann@example.com", name: "Ann" });
    expect(again.user.id).toBe(r.user.id);
  });

  it("links a legacy email-only account (null sub) to the Google sub exactly once", async () => {
    const { store, svc } = setup();
    const legacy = await store.createUser("bob@example.com", "bob"); // magic-link style, no sub
    const r = await svc.loginWithGoogle({ sub: "g2", email: "bob@example.com", name: "Bob" });
    expect(r.user.id).toBe(legacy.id);
    expect(r.user.googleSub).toBe("g2");
  });

  it("refuses to hijack an account already bound to a different Google sub", async () => {
    const { svc } = setup();
    await svc.loginWithGoogle({ sub: "gOwner", email: "c@example.com", name: "C" });
    await expect(svc.loginWithGoogle({ sub: "gAttacker", email: "c@example.com", name: "C" })).rejects.toThrow();
  });
});

describe("username claim", () => {
  it("validates format, trims/normalizes, and blocks reserved names", () => {
    expect(validateUsername("ab").ok).toBe(false); // too short
    expect(validateUsername("has space").ok).toBe(false);
    expect(validateUsername("way_too_long_username_here").ok).toBe(false);
    expect(validateUsername("admin").ok).toBe(false); // reserved
    expect(validateUsername("  Ace_99 ")).toEqual({ ok: true, value: "Ace_99" });
  });

  it("enforces case-insensitive uniqueness", async () => {
    const { svc } = setup();
    const a = await svc.loginWithGoogle({ sub: "s1", email: "a@x.com", name: "A" });
    const b = await svc.loginWithGoogle({ sub: "s2", email: "b@x.com", name: "B" });
    expect((await svc.setUsername(a.user.id, "Chips")).ok).toBe(true);
    expect(await svc.setUsername(b.user.id, "chips")).toEqual({ ok: false, reason: "that username is taken" });
    // the owner can re-set their own (same) name without a conflict
    expect((await svc.setUsername(a.user.id, "Chips")).ok).toBe(true);
  });

  it("rejects invalid handles before hitting the store", async () => {
    const { svc } = setup();
    const a = await svc.loginWithGoogle({ sub: "s3", email: "a@y.com", name: "A" });
    const r = await svc.setUsername(a.user.id, "no");
    expect(r.ok).toBe(false);
  });
});

describe("session activation", () => {
  it("rejects sessions for deactivated users", async () => {
    const { store, svc } = setup();
    const r = await svc.loginWithGoogle({ sub: "s9", email: "z@x.com", name: "Z" });
    expect(await svc.userForSession(r.sessionToken)).not.toBeNull();
    const u = await store.findUserById(r.user.id); // InMemory returns the live ref
    u!.isActive = false;
    expect(await svc.userForSession(r.sessionToken)).toBeNull();
  });
});

describe("buildAvatarUrl", () => {
  it("uses the opaque avatar key and cache-busts on the content hash", () => {
    expect(buildAvatarUrl("KEY", null)).toBeNull();
    expect(buildAvatarUrl("KEY", "abc123")).toBe("/avatars/KEY?v=abc123");
  });
});
