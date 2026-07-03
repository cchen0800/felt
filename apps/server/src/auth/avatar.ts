import { createHash } from "node:crypto";
import sharp from "sharp";
import type { AvatarRecord } from "./store";

/** Reject uploads larger than this before we even decode (DoS guard). */
export const MAX_AVATAR_INPUT_BYTES = 8 * 1024 * 1024; // 8 MB
/** Cap decoded pixels so a tiny file can't expand into a decompression bomb. */
const MAX_INPUT_PIXELS = 50_000_000; // 50 MP
/** Only these raster formats are accepted; SVG (script-capable) is refused. */
const ALLOWED_FORMATS = new Set(["jpeg", "png", "webp", "gif"]);
/** Output square size — small; avatars are shown ≤ ~40px. */
const OUTPUT_SIZE = 256;

/**
 * Validate + re-encode an uploaded image into a safe, uniform avatar. We NEVER
 * pass user bytes through: sharp sniffs the real format from magic bytes (the
 * declared Content-Type is ignored), we reject anything that isn't a known raster
 * format (so no SVG XSS), auto-orient from EXIF then strip ALL metadata, and emit
 * a fixed-size WebP. Throws on anything it can't safely process.
 */
export async function processAvatar(input: Buffer): Promise<AvatarRecord> {
  if (input.length > MAX_AVATAR_INPUT_BYTES) throw new Error("image too large");
  const img = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error" });
  const meta = await img.metadata();
  if (!meta.format || !ALLOWED_FORMATS.has(meta.format)) throw new Error("unsupported image format");
  const bytes = await img
    .rotate() // honor EXIF orientation before we drop metadata
    .resize(OUTPUT_SIZE, OUTPUT_SIZE, { fit: "cover", position: "attention" })
    .webp({ quality: 80 })
    .toBuffer();
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  return { bytes, contentType: "image/webp", hash };
}

/**
 * Fetch a user's Google profile picture ONCE at first login so we can store our
 * own copy (never hotlink — that would leak every table view to Google and undo
 * the wire's no-id privacy). This is a controlled SSRF surface: we pin the host
 * to Google's CDN, refuse redirects, and cap size + time. Returns null on any
 * problem (a missing avatar is fine).
 */
export async function fetchGooglePicture(url: string): Promise<Buffer | null> {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return null;
    if (!/(^|\.)googleusercontent\.com$/.test(u.hostname)) return null; // pin to Google's CDN
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(u, { redirect: "error", signal: ctrl.signal });
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_AVATAR_INPUT_BYTES) return null;
      return buf;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}
