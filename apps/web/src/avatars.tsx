/**
 * Placeholder avatars — never letters. A player with no uploaded photo gets a
 * deterministic, name-seeded "icon" avatar: a saturated gradient disc with a clean
 * person silhouette (iOS-Contacts style). The seed → colors mapping is pure, so the
 * same player renders the same disc on every client with nothing extra on the wire.
 * Bots and legacy accounts fall back to this too, so a table never shows a letter.
 *
 * Onboarding offers this same palette as pickable options; the chosen paint is
 * rasterized to a PNG (`renderAvatarPng`) and uploaded through /auth/avatar, so it
 * persists as a real stored image with zero server changes.
 */
import { BOT_PERSONAS } from "@kig/protocol";
import { useId } from "react";

export interface AvatarPaint {
  from: string;
  to: string;
}

/** name → persona emoji, so a bot renders its signature face on every client. */
const BOT_EMOJI = new Map(BOT_PERSONAS.map((p) => [p.name, p.emoji]));
const BOT_EMOJIS = BOT_PERSONAS.map((p) => p.emoji);

/** The emoji face for a bot. Known personas keep their signature; any stray name
 *  still gets a stable, fun emoji so a bot is never a faceless silhouette. */
export function botEmojiFor(name: string): string {
  return BOT_EMOJI.get(name) ?? BOT_EMOJIS[hash(name) % BOT_EMOJIS.length]!;
}

/** Curated gradient pairs — rich and legible on all three table themes. */
export const AVATAR_PAINTS: AvatarPaint[] = [
  { from: "#6366f1", to: "#8b5cf6" }, // indigo → violet
  { from: "#0ea5e9", to: "#22d3ee" }, // sky → cyan
  { from: "#10b981", to: "#34d399" }, // emerald
  { from: "#f59e0b", to: "#f0d67a" }, // amber → gold
  { from: "#ef4444", to: "#fb7185" }, // red → rose
  { from: "#ec4899", to: "#f472b6" }, // pink
  { from: "#14b8a6", to: "#5eead4" }, // teal
  { from: "#f97316", to: "#fb923c" }, // orange
  { from: "#8b5cf6", to: "#c084fc" }, // violet → purple
  { from: "#0891b2", to: "#38bdf8" }, // deep cyan
];

/** Small, stable string hash (FNV-1a) → uint32 — the seed for a name's paint. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Which palette entry a given seed maps to (stable per name/email). */
export const paintIdxForSeed = (seed: string): number => hash(seed || "?") % AVATAR_PAINTS.length;
export const paintForSeed = (seed: string): AvatarPaint => AVATAR_PAINTS[paintIdxForSeed(seed)];

/**
 * The gradient disc + person silhouette. Pass an explicit `paint` (palette chip /
 * onboarding preview) or let it derive one from `name`. Rendered as an SVG so it
 * stays crisp at every table size, from the 21px stack chip to the 96px preview.
 */
export function PlaceholderAvatar({
  name = "",
  size = 34,
  ring,
  paint,
  emoji,
}: {
  name?: string;
  size?: number;
  ring?: boolean;
  paint?: AvatarPaint;
  /** Bots: render this emoji face on the disc instead of the person silhouette. */
  emoji?: string;
}) {
  const p = paint ?? paintForSeed(name);
  const uid = useId().replace(/:/g, ""); // ids must be valid + unique per instance
  const grad = `ag${uid}`;
  const clip = `ac${uid}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      aria-hidden
      style={{ borderRadius: 99, flex: "none", display: "block", border: ring ? "2px solid var(--f-elevated)" : undefined }}
    >
      <defs>
        <linearGradient id={grad} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={p.from} />
          <stop offset="1" stopColor={p.to} />
        </linearGradient>
        <clipPath id={clip}>
          <circle cx="50" cy="50" r="50" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clip})`}>
        <rect width="100" height="100" fill={`url(#${grad})`} />
        {emoji ? (
          // A softening scrim keeps the colored emoji legible on any gradient.
          <>
            <rect width="100" height="100" fill="#000" fillOpacity="0.16" />
            <text x="50" y="52" textAnchor="middle" dominantBaseline="central" fontSize="56">
              {emoji}
            </text>
          </>
        ) : (
          // head + shoulders, clipped to the disc → a clean silhouette
          <>
            <circle cx="50" cy="40" r="16" fill="#fff" fillOpacity="0.95" />
            <circle cx="50" cy="93" r="30" fill="#fff" fillOpacity="0.95" />
          </>
        )}
      </g>
    </svg>
  );
}

/**
 * Rasterize a paint to a 256px PNG File, drawn to match `PlaceholderAvatar` exactly,
 * so an onboarding pick uploads through the normal avatar pipeline (sharp re-encodes
 * to webp). Used only when the player keeps an icon instead of a real photo.
 */
export function renderAvatarPng(paint: AvatarPaint, size = 256): Promise<File> {
  return new Promise((resolve, reject) => {
    const cv = document.createElement("canvas");
    cv.width = size;
    cv.height = size;
    const ctx = cv.getContext("2d");
    if (!ctx) return reject(new Error("no 2d context"));
    const s = size / 100; // viewBox is 0..100
    ctx.save();
    ctx.beginPath();
    ctx.arc(50 * s, 50 * s, 50 * s, 0, Math.PI * 2);
    ctx.clip();
    const g = ctx.createLinearGradient(0, 0, size, size);
    g.addColorStop(0, paint.from);
    g.addColorStop(1, paint.to);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = "rgba(255,255,255,0.95)";
    ctx.beginPath();
    ctx.arc(50 * s, 40 * s, 16 * s, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(50 * s, 93 * s, 30 * s, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    cv.toBlob((blob) => {
      if (!blob) return reject(new Error("encode failed"));
      resolve(new File([blob], "avatar.png", { type: "image/png" }));
    }, "image/png");
  });
}
