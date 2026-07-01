/** Shared-password gate calls. The signed cookie rides along automatically. */

export async function checkGate(): Promise<boolean> {
  try {
    const res = await fetch("/auth/gate", { credentials: "include" });
    return res.ok;
  } catch {
    return false;
  }
}

export async function gateLogin(password: string): Promise<boolean> {
  try {
    const res = await fetch("/auth/gate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ password }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
