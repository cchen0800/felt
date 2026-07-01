import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Auth tokens (magic links + sessions) are high-entropy random strings. We store
 * only their SHA-256 hash — a DB leak never yields a usable token (docs/PLAN.md
 * §8.1). Compare in constant time.
 */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

export function tokensEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}
