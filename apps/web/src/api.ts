/**
 * Auth + profile HTTP calls. The session cookie rides along automatically
 * (credentials: "include"). Every state-changing POST sends the `X-Felt-CSRF`
 * header — a cross-site form can't set custom headers, so this closes CSRF.
 */

export interface Me {
  id: string;
  email: string;
  username: string | null;
  avatarUrl: string | null;
  needsUsername: boolean;
}

/** Where "Continue with Google" points (a top-level navigation). */
export const GOOGLE_LOGIN_URL = "/auth/google/start";

const CSRF: Record<string, string> = { "X-Felt-CSRF": "1" };

/** The signed-in user, or null if unauthenticated. */
export async function fetchMe(): Promise<Me | null> {
  try {
    const res = await fetch("/auth/me", { credentials: "include" });
    if (!res.ok) return null;
    return (await res.json()) as Me;
  } catch {
    return null;
  }
}

/** Advisory availability check for the claim UI (the server index is authoritative). */
export async function checkUsername(u: string): Promise<boolean> {
  try {
    const res = await fetch(`/auth/username/available?u=${encodeURIComponent(u)}`, { credentials: "include" });
    if (!res.ok) return false;
    return ((await res.json()) as { available?: boolean }).available === true;
  } catch {
    return false;
  }
}

export async function claimUsername(username: string): Promise<{ ok: true; me: Me } | { ok: false; error: string }> {
  try {
    const res = await fetch("/auth/username", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...CSRF },
      credentials: "include",
      body: JSON.stringify({ username }),
    });
    if (res.ok) return { ok: true, me: (await res.json()) as Me };
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    return { ok: false, error: body.error ?? "could not set username" };
  } catch {
    return { ok: false, error: "network error" };
  }
}

export async function uploadAvatar(file: File): Promise<{ ok: true; avatarUrl: string | null } | { ok: false; error: string }> {
  try {
    const fd = new FormData();
    fd.append("file", file);
    const res = await fetch("/auth/avatar", { method: "POST", headers: { ...CSRF }, credentials: "include", body: fd });
    if (res.ok) return { ok: true, avatarUrl: ((await res.json()) as { avatarUrl?: string | null }).avatarUrl ?? null };
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    return { ok: false, error: body.error ?? "upload failed" };
  } catch {
    return { ok: false, error: "network error" };
  }
}

export async function logout(): Promise<void> {
  try {
    await fetch("/auth/logout", { method: "POST", headers: { ...CSRF }, credentials: "include" });
  } catch {
    /* best-effort — we reload to /login regardless */
  }
}
