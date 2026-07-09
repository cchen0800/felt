import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AnimatePresence, animate, motion, useAnimationControls, useMotionValue, useSpring, useTransform } from "framer-motion";
import { BOT_STYLE_META, type BotStyle, type HandLogEntry, type LobbyTableView, type SeatView, type SettledSessionView, type TableView } from "@kig/protocol";
import { act, addBot, bombNext, createTable, deleteTable, joinTable, lastHand, leave, removeBot, requestHandHistory, requestSettlements, runItChoice, sendChat, setActionTime, setAutoDeal, setPaused, setRunItTwice, setStraddle, showCards, sit, startHand, straddle, topUp } from "./socket";
import { claimUsername, logout, uploadAvatar } from "./api";
import { botEmojiFor, PlaceholderAvatar } from "./avatars";
import { useStore } from "./store";
import { betTrayRowV, betTrayV, dockV, ease, itemV, quick, smooth, snappy, soft, staggerV, tap } from "./motion";
import { THEMES, type ThemeId } from "./themes";
import type { LayoutPref } from "./layout";

const SUIT: Record<string, string> = { c: "♣", d: "♦", h: "♥", s: "♠" };
type CardSize = "sm" | "md" | "ml" | "lg";
const DIMS: Record<CardSize, { w: number; h: number; r: number; rank: number; suit: number; pad: number }> = {
  sm: { w: 30, h: 42, r: 6, rank: 9, suit: 14, pad: 4 },
  md: { w: 46, h: 64, r: 7, rank: 12, suit: 23, pad: 6 },
  // "ml" (medium-large) — the hero's own hole cards on mobile: prominent, but
  // trimmed from the desktop "lg" so they don't dominate the narrow phone felt.
  ml: { w: 52, h: 73, r: 8, rank: 14, suit: 27, pad: 7 },
  lg: { w: 64, h: 90, r: 9, rank: 16, suit: 32, pad: 8 },
};

// Dealing rhythm: the hole cards pitch seat-by-seat (hero first, then around the
// table) rather than all landing at once, so a deal reads as a dealer sweeping
// the table. `DEAL_STAGGER` offsets each seat; `CARD_GAP` splits a seat's pair.
const DEAL_STAGGER = 0.16;
const CARD_GAP = 0.09;

// Award choreography (ms). When a hand ends, the assembled pot doesn't just vanish:
// it `settle`s for a beat (so the gather-sweep finishes and the full pot reads),
// then slides to the winner over `travel` — deliberately slow, so you watch the
// chips travel. The winner's stack is held at its pre-award value until the chips
// land (settle + travel), then counts up. FeltCenter drives the slide + pot
// deflate; useAwardedStack (below) holds + releases each winner's stack in step.
const AWARD = { settle: 550, travel: 950 } as const;

/**
 * A winner's stack must not jump the instant the hand completes — the chips are
 * still sliding across the felt (see FeltCenter's pot slide). This holds the stack
 * at its pre-award value (`stack − won`) from the moment the payout appears, then
 * releases it once the pot lands, so the count-up plays as the chips arrive. A
 * `useLayoutEffect` sets the hold before paint (no one-frame flash of the final
 * number). Non-winners, and a cold load of an already-finished hand, show the real
 * stack immediately. */
function useAwardedStack(stack: number, won: number): number {
  const [held, setHeld] = useState(false);
  const prevWon = useRef(won); // seed with the first value so a cold mount as winner doesn't count up
  useLayoutEffect(() => {
    const was = prevWon.current;
    prevWon.current = won;
    // Start the hold only on a genuine award edge — the payout just appeared on a
    // seat that wasn't winning. (A cold mount as winner has was === won > 0, so it
    // shows the real stack at once with no count-up.) The +80ms lets the chips
    // land just before the number moves, never the other way round.
    if (won > 0 && was <= 0) {
      setHeld(true);
      const t = window.setTimeout(() => setHeld(false), AWARD.settle + AWARD.travel + 80);
      return () => clearTimeout(t);
    }
    // Any other transition (payout cleared, or a corrected positive payout) must
    // release rather than strand the hold at a pre-award value.
    setHeld(false);
  }, [won]);
  return held && won > 0 ? stack - won : stack;
}

// ---------------- money ----------------
// Every chip amount is stored as an integer number of CENTS (so $0.05/$0.10
// blinds are exact and the engine still works in whole units). The UI shows them
// as dollars via `usd`; amounts are picked with chips/steppers or typed (parseUsd).

/** Cents → dollar string: 4000→"$40", 25→"$0.25", 150→"$1.50", 4025→"$40.25". */
function usd(cents: number): string {
  const v = cents / 100;
  return "$" + (Number.isInteger(v) ? v.toLocaleString() : v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
}

/** Dollar string → cents, the inverse of `usd`: "$40"→4000, "5"→500, "0.05"→5.
 *  Strips "$"/commas/stray chars; returns NaN for un-parseable input so callers
 *  can fall back to the prior value. */
function parseUsd(str: string): number {
  const n = parseFloat(str.replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : NaN;
}

// ---------------- cards ----------------

export function PlayingCard({
  card,
  size = "md",
  tilt = 0,
  delay = 0,
  reveal = false,
  still = false,
}: {
  card?: string | null | "back";
  size?: CardSize;
  tilt?: number;
  /** Stagger offset (s) so a row of cards deals one-by-one. */
  delay?: number;
  /** Community cards: land face-DOWN then flip face-up (a reveal), instead of
   *  just fading in already showing their face. */
  reveal?: boolean;
  /** Render without the deal-in animation — a static card (used in the calm,
   *  scrollable hand-history list where raining cards would be jarring). */
  still?: boolean;
}) {
  const d = DIMS[size];
  const base: React.CSSProperties = { width: d.w, height: d.h, borderRadius: d.r, flex: "0 0 auto", position: "relative" };
  // An empty slot never animates — it's just a placeholder.
  if (!card)
    return <div style={{ ...base, transform: tilt ? `rotate(${tilt}deg)` : undefined, background: "var(--f-slot)", border: "1px dashed var(--f-slot-border)" }} />;

  // Dealt cards glide in from above, landing at their resting tilt. A soft,
  // heavy, OVER-damped spring over a longer drop makes each card legibly
  // *travel* and settle — a deal you can watch, not a flicker (~0.7s).
  const deal = {
    initial: { opacity: 0, y: -56, scale: 0.8, rotateZ: tilt - 8 },
    animate: { opacity: 1, y: 0, scale: 1, rotateZ: tilt },
    transition: { type: "spring" as const, stiffness: 150, damping: 33, mass: 1.15, delay },
  };
  const backStyle: React.CSSProperties = { ...base, transform: tilt ? `rotate(${tilt}deg)` : undefined, background: "var(--f-back)", border: "1px solid var(--f-back-border)", boxShadow: (size === "lg" ? "var(--f-hero-shadow)" : "var(--f-card-shadow)") + ", inset 0 1px 0 rgba(255,255,255,.14)" };
  if (card === "back") return still ? <div style={backStyle} /> : <motion.div {...deal} style={backStyle} />;

  const rank = card[0] === "T" ? "10" : card[0];
  const red = card[1] === "h" || card[1] === "d";
  const color = red ? "var(--f-card-red)" : "var(--f-card-ink)";
  const faceStyle: React.CSSProperties = {
    background: "var(--f-card-face)",
    border: "var(--f-card-border)",
    boxShadow: size === "lg" ? "var(--f-hero-shadow)" : "var(--f-card-shadow)",
  };
  const face = (
    <>
      <span style={{ position: "absolute", top: d.pad - 2, left: d.pad, fontFamily: "var(--f-num-font)", fontWeight: 700, fontSize: d.rank, color }}>
        {rank}
      </span>
      <span style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", fontSize: d.suit, color }}>
        {SUIT[card[1]!]}
      </span>
    </>
  );

  // Community reveal: the card drops in face-DOWN, then turns face-up — the beat
  // that makes a flop/turn/river feel dealt. A perspective wrapper handles the
  // drop; the inner 3D layer rotates 180°→0 just after it lands, its back + face
  // each hiding their reverse side.
  if (reveal) {
    const hidden: React.CSSProperties = { position: "absolute", inset: 0, borderRadius: d.r, backfaceVisibility: "hidden", WebkitBackfaceVisibility: "hidden" };
    return (
      <motion.div
        initial={{ opacity: 0, y: -56, scale: 0.8 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ type: "spring" as const, stiffness: 150, damping: 33, mass: 1.15, delay }}
        style={{ ...base, perspective: 700 }}
      >
        <motion.div
          initial={{ rotateY: 180 }}
          animate={{ rotateY: 0 }}
          transition={{ type: "spring" as const, stiffness: 150, damping: 21, delay: delay + 0.3 }}
          style={{ position: "absolute", inset: 0, transformStyle: "preserve-3d", WebkitTransformStyle: "preserve-3d" } as React.CSSProperties}
        >
          <div style={{ ...hidden, transform: "rotateY(180deg)", background: "var(--f-back)", border: "1px solid var(--f-back-border)" }} />
          <div style={{ ...hidden, ...faceStyle }}>{face}</div>
        </motion.div>
      </motion.div>
    );
  }

  if (still)
    return (
      <div style={{ ...base, ...faceStyle, transform: tilt ? `rotate(${tilt}deg)` : undefined }}>
        {face}
      </div>
    );

  return (
    <motion.div {...deal} style={{ ...base, ...faceStyle }}>
      {face}
    </motion.div>
  );
}

/** A number that springs to its new value (pot growing, stack changing). Pass
 *  `format` to render money ($) or any custom formatting; defaults to a plain count. */
function AnimatedNumber({ value, style, format }: { value: number; style?: React.CSSProperties; format?: (n: number) => string }) {
  const spring = useSpring(value, { stiffness: 130, damping: 26, mass: 0.6 });
  useEffect(() => {
    spring.set(value);
  }, [value, spring]);
  const text = useTransform(spring, (v) => {
    const r = Math.round(v);
    return format ? format(r) : r.toLocaleString();
  });
  return <motion.span style={style}>{text}</motion.span>;
}

// ---------------- action timer ----------------

/**
 * Countdown ring for the player on the clock. The server sends `deadlineTs` and
 * `serverNow` (its clock) in every view; we anchor to the LOCAL clock the first
 * time a given deadline appears, so the tick is smooth and immune to any
 * client/server clock skew. Turns red in the final seconds.
 */
export function TurnTimer({ deadlineTs, serverNow, size = 30 }: { deadlineTs: number; serverNow: number; size?: number }) {
  const anchor = useRef<{ deadlineTs: number; localAt: number; remaining: number }>({ deadlineTs: -1, localAt: 0, remaining: 0 });
  if (anchor.current.deadlineTs !== deadlineTs) {
    anchor.current = { deadlineTs, localAt: Date.now(), remaining: Math.max(0, deadlineTs - serverNow) };
  }
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), 200);
    return () => clearInterval(id);
  }, []);

  const remainingMs = Math.max(0, anchor.current.remaining - (Date.now() - anchor.current.localAt));
  const total = anchor.current.remaining || 1;
  const frac = Math.max(0, Math.min(1, remainingMs / total));
  const secs = Math.ceil(remainingMs / 1000);
  const urgent = remainingMs <= 8000;
  const color = urgent ? "#e2726b" : "var(--f-accent)";
  const r = size / 2 - 2;
  const circ = 2 * Math.PI * r;
  return (
    <div style={{ position: "relative", width: size, height: size, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <svg width={size} height={size} style={{ position: "absolute", transform: "rotate(-90deg)" }}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="var(--f-bg)" stroke="var(--f-surface-border)" strokeWidth="2.5" />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round" strokeDasharray={circ} strokeDashoffset={circ * (1 - frac)} style={{ transition: "stroke-dashoffset .2s linear" }} />
      </svg>
      <span style={{ position: "relative", zIndex: 1, fontSize: size * 0.42, fontWeight: 700, fontFamily: "var(--f-num-font)", lineHeight: 1, color }}>{secs}</span>
    </div>
  );
}

// ---------------- seat pods ----------------

/** Small marker for the table owner, shown on their seat + nameplate. */
function HostBadge({ big = false }: { big?: boolean }) {
  return (
    <span title="Table owner" style={{ fontSize: big ? 10.5 : 7.5, fontWeight: 800, letterSpacing: big ? 0.7 : 0.5, color: "var(--f-accent)", border: "1px solid var(--f-accent)", borderRadius: big ? 6 : 4, padding: big ? "2px 7px" : "0 3px", flex: "none", lineHeight: 1.6 }}>
      HOST
    </span>
  );
}

/** What a seat just did this betting round (RAISE / CALL / CHECK / FOLD / ALL IN),
 *  popped over the seat so every move reads at a glance — the choreography shows
 *  it on the "action landed" beat before the spotlight moves on. */
const ACTION_LABEL: Record<string, string> = { fold: "Fold", check: "Check", call: "Call", bet: "Bet", raise: "Raise", allin: "All In" };
function ActionBadge({ action, desktop = false, hideAmount = false }: { action: SeatView["lastAction"]; desktop?: boolean; hideAmount?: boolean }) {
  if (!action) return null;
  const aggressive = action.kind === "bet" || action.kind === "raise" || action.kind === "allin";
  return (
    <motion.span
      initial={{ opacity: 0, y: -4, scale: aggressive ? 0.85 : 0.94 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      // Aggressive moves pop (snappy); quiet moves (check/call/fold) fade in smoothly.
      transition={aggressive ? snappy : smooth}
      style={{
        fontSize: desktop ? 9 : 8,
        fontWeight: 800,
        letterSpacing: 0.5,
        textTransform: "uppercase",
        borderRadius: 99,
        padding: desktop ? "2px 9px" : "2px 7px",
        whiteSpace: "nowrap",
        background: aggressive ? "var(--f-accent)" : "var(--f-elevated)",
        color: aggressive ? "var(--f-accent-ink)" : action.kind === "fold" ? "var(--f-muted)" : "var(--f-ink)",
        border: aggressive ? "none" : "1px solid var(--f-surface-border)",
        boxShadow: "0 3px 9px rgba(0,0,0,.35)",
      }}
    >
      {/* Aggressive moves carry their size — "RAISE" alone makes everyone re-scan
          the felt for the chip pill to price the call. The hero is the exception
          (`hideAmount`): their own committed chip sits right beside this badge, so
          repeating the number there just reads as a duplicate. */}
      {ACTION_LABEL[action.kind]}
      {aggressive && !hideAmount && action.amount > 0 ? ` ${usd(action.amount)}` : ""}
    </motion.span>
  );
}

/** One committed bet as a chip pill on the felt — a chip disc + the amount. The
 *  redesign's core metaphor: every live bet is a physical chip between the player
 *  and the pot, and the gap to the opponent's chip *is* the amount to call. An
 *  all-in bet gets an accent ring so the do-or-die state still reads at a glance. */
function BetChip({ amount, desktop = false, allin = false }: { amount: number; desktop?: boolean; allin?: boolean }) {
  const disc = desktop ? 8 : 7;
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: desktop ? 5 : 4,
        padding: desktop ? "3px 10px 3px 6px" : "2px 8px 2px 5px",
        borderRadius: 99,
        background: "var(--f-chip)",
        boxShadow: `0 3px 9px rgba(0,0,0,.45), inset 0 0 0 1px rgba(255,255,255,.35)${allin ? ", 0 0 0 1.6px var(--f-accent)" : ""}`,
        whiteSpace: "nowrap",
      }}
    >
      <span style={{ width: disc, height: disc, borderRadius: 99, background: "radial-gradient(circle at 40% 34%,rgba(255,255,255,.9),rgba(255,255,255,.5))", boxShadow: "inset 0 0 0 1px rgba(255,255,255,.55)", flex: "none" }} />
      <span style={{ fontFamily: "var(--f-num-font)", fontSize: desktop ? 12.5 : 11, fontWeight: 700, color: "var(--f-chip-ink)" }}>{usd(amount)}</span>
    </div>
  );
}

/** A seat's resting-position fraction (0..1 of the table layer), reused for both
 *  the seat pod and its committed-bet chip (which is lerped toward the pot). */
type SeatAnchor = { seatNo: number; fx: number; fy: number };

/**
 * The heart of the redesign: the pot pill + the committed-bet chips sitting on the
 * felt between each player and the pot. The pot number counts up as chips are
 * committed (it already includes live bets), a gold halo behind it grows with the
 * pot, and — when a street closes (or the hand ends) — every live chip *sweeps*
 * into the middle, the pot thumps, a ring ripples out and a "+$N" label floats up.
 *
 * All of this is derived from the server view: committed chips are `committedThisRound`,
 * and a collection is detected by `street` (or `phase`) advancing within the same hand.
 */
function FeltCenter({ view, desktop, anchors, potFy, size }: { view: TableView; desktop: boolean; anchors: SeatAnchor[]; potFy: number; size: { w: number; h: number } }) {
  const { w, h } = size;
  const anchorMap = new Map(anchors.map((a) => [a.seatNo, a] as const));
  // Where a seat's committed chip rests: a FIXED distance out from the pod, along the
  // line from that seat toward the pot. Every bet therefore sits "in front of" its
  // owner at the same offset — consistent orientation, unambiguous ownership — and the
  // fixed step clears the pod's own stack pill instead of landing on it (a proportional
  // lerp put top-seat chips under their stack and side-seat chips out by the pot).
  const restFrac = (seatNo: number) => {
    const a = anchorMap.get(seatNo);
    if (!a) return { fx: 0.5, fy: potFy };
    // Direction is computed in pixel space (the felt is wider than it is tall) so the
    // offset points visually at the pot rather than skewing on the wide axis. The step
    // is an ABSOLUTE pixel distance — the pod is a fixed pixel size on any screen, so a
    // fixed step clears it by a fixed margin (a fraction-of-felt step overshot to the
    // pot on the narrow mobile column, and under-cleared the tall pods on desktop).
    if (w > 0 && h > 0) {
      const dxPx = (0.5 - a.fx) * w;
      const dyPx = (potFy - a.fy) * h;
      const len = Math.hypot(dxPx, dyPx) || 1;
      // The hero pod is pinned to the bottom with its big hole cards ABOVE the
      // nameplate, so its chip needs a larger step to clear the cards (a normal-sized
      // step lands in the gap between them); opponents just clear their stack pill.
      const isHero = seatNo === view.youSeat;
      const distPx = isHero ? (desktop ? 150 : 120) : desktop ? 96 : 76;
      return { fx: a.fx + ((dxPx / len) * distPx) / w, fy: a.fy + ((dyPx / len) * distPx) / h };
    }
    // Pre-measure fallback (size not yet known): a simple lerp toward the pot.
    return { fx: a.fx + (0.5 - a.fx) * 0.4, fy: a.fy + (potFy - a.fy) * 0.4 };
  };

  // Resting chips only for LIVE, unfolded bets. A hand that ENDS (showdown /
  // fold-to-win / all-in run-out) leaves committedThisRound intact on the
  // `complete` view — only advanceStreet zeroes it — so without the phase gate the
  // resting chips would double up with the sweep (the collect effect still fires
  // and animates them into the pot). Folded seats' chips are already the pot's
  // (their pod is dimmed), so don't park a bright chip in front of them either;
  // they still sweep with the rest at street close (from prev's committed).
  const bets = view.phase === "complete" ? [] : view.seats.filter((s) => s.committedThisRound > 0 && s.status !== "folded");

  // --- collection → sweep + burst -------------------------------------------
  const prev = useRef<{ street: string; handNo: number; committed: [number, number][]; hadPayout: boolean } | null>(null);
  const [flying, setFlying] = useState<{ id: string; from: { x: number; y: number }; amount: number }[]>([]);
  const [burst, setBurst] = useState<{ id: number; amount: number } | null>(null);
  const seq = useRef(0);
  const thump = useAnimationControls();
  const timers = useRef<number[]>([]);
  // --- pot → winner slide (the award) ---------------------------------------
  // `paying` holds the chips currently sliding from the pot out to each winner's
  // seat; `paidHand` is the handNo whose pot has been pushed out (so the pot pill
  // reads 0 as the chips leave). Fires once, on the transition INTO the awarded
  // state — see the effect below.
  const [paying, setPaying] = useState<{ id: number; chips: { seatNo: number; toFrac: { fx: number; fy: number }; amount: number }[] } | null>(null);
  // Which hand's pot has been pushed out — keyed by table+hand (handNo repeats
  // across tables) so a stale value can never blank a live pot elsewhere.
  const [paidHand, setPaidHand] = useState<string | null>(null);
  const handKey = `${view.tableId}#${view.handNo}`;
  const awardSeq = useRef(0);

  useEffect(() => {
    const p = prev.current;
    const committed = view.seats.map((s) => [s.seatNo, s.committedThisRound] as [number, number]).filter(([, a]) => a > 0);
    // A collection happened when the street advanced within the same hand and there
    // were live chips to gather. (New hand → handNo changes → blinds, not a sweep.)
    if (p && view.handNo === p.handNo && view.street !== p.street && p.committed.length && w > 0 && h > 0) {
      const chips = p.committed.map(([sn, amt]) => {
        const f = restFrac(sn);
        return { id: `${view.handNo}-${p.street}-${sn}`, from: { x: f.fx * w, y: f.fy * h }, amount: amt };
      });
      const total = chips.reduce((a, c) => a + c.amount, 0);
      setFlying(chips);
      const id = ++seq.current;
      const t1 = window.setTimeout(() => {
        setBurst({ id, amount: total });
        thump.start({ scale: [1, 1.15, 1], transition: { duration: 0.5, ease } });
      }, 360);
      const t2 = window.setTimeout(() => setFlying([]), 520);
      const t3 = window.setTimeout(() => setBurst((b) => (b?.id === id ? null : b)), 360 + 900);
      timers.current.push(t1, t2, t3);
    }

    // Award: the hand just completed with payouts → slide the assembled pot out to
    // the winner(s). Fire once, on the transition INTO the awarded state (the prior
    // view for this hand carried no payout), so lingering re-renders and a cold load
    // of an already-finished hand don't replay it.
    const hasPayout = view.phase === "complete" && !!view.payouts && Object.keys(view.payouts).length > 0;
    const prevHadPayout = !!p && p.handNo === view.handNo && p.hadPayout;
    if (hasPayout && p && view.handNo === p.handNo && !prevHadPayout && w > 0 && h > 0) {
      // Store the winner's anchor as a fraction (not pixels): the slide's origin
      // (potPx) and target both derive from the LIVE w/h at render, so a mid-slide
      // resize (phone rotate, keyboard bar) keeps the chips aimed at the seat.
      const chips = Object.entries(view.payouts!).map(([sn, amount]) => {
        const a = anchorMap.get(Number(sn));
        const toFrac = a ? { fx: a.fx, fy: a.fy } : { fx: 0.5, fy: potFy };
        return { seatNo: Number(sn), toFrac, amount };
      });
      const id = ++awardSeq.current;
      // Hold a beat (gather-sweep finishes, full pot reads), then push it out slowly.
      const a1 = window.setTimeout(() => {
        setPaying({ id, chips });
        setPaidHand(handKey); // deflate the pot number to 0 as the chips leave
      }, AWARD.settle);
      // Retire the flying chips just after they land (the stacks count up in step).
      const a2 = window.setTimeout(() => setPaying((cur) => (cur?.id === id ? null : cur)), AWARD.settle + AWARD.travel + 220);
      timers.current.push(a1, a2);
    }

    prev.current = { street: view.street, handNo: view.handNo, committed, hadPayout: hasPayout };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, w, h]);

  useEffect(() => () => timers.current.forEach((t) => clearTimeout(t)), []);

  const potPx = { x: w * 0.5, y: h * potFy };
  // Once the pot has been pushed to the winner, the pill reads 0 (the chips left).
  // Only while THIS hand sits complete — a live hand always shows its true pot.
  const potShown = view.phase === "complete" && paidHand === handKey ? 0 : view.pot;
  const potScale = Math.min(1, potShown / Math.max(1, view.maxBuyIn));
  const halo = `0 0 ${Math.round(16 + potScale * 46)}px ${Math.round(6 + potScale * 13)}px color-mix(in srgb, var(--f-accent) ${Math.round((0.12 + potScale * 0.3) * 100)}%, transparent)`;
  const topPct = (fy: number) => `${(fy * 100).toFixed(2)}%`;

  return (
    <>
      {/* halo glow behind the pot — grows with the pot size */}
      <div style={{ position: "absolute", left: "50%", top: topPct(potFy), width: 12, height: 12, transform: "translate(-50%,-50%)", borderRadius: 99, boxShadow: halo, pointerEvents: "none", zIndex: 1 }} />

      {/* resting bet chips (each seat's live committed chips, on the felt) */}
      {bets.map((s) => {
        const f = restFrac(s.seatNo);
        return (
          <div key={s.seatNo} style={{ position: "absolute", left: "50%", top: topPct(f.fy), transform: "translate(-50%,-50%)", marginLeft: `${((f.fx - 0.5) * 100).toFixed(2)}%`, zIndex: 2, pointerEvents: "none" }}>
            <motion.div initial={{ scale: 0.55, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={snappy}>
              <BetChip amount={s.committedThisRound} desktop={desktop} allin={s.status === "allin"} />
            </motion.div>
          </div>
        );
      })}

      {/* flying chips sweeping into the pot when a street closes */}
      {flying.map((f) => (
        <div key={f.id} style={{ position: "absolute", left: f.from.x, top: f.from.y, transform: "translate(-50%,-50%)", zIndex: 5, pointerEvents: "none" }}>
          <motion.div initial={{ x: 0, y: 0, scale: 1, opacity: 1 }} animate={{ x: potPx.x - f.from.x, y: potPx.y - f.from.y, scale: 0.85, opacity: 0.7 }} transition={{ duration: 0.5, ease: [0.45, 0.05, 0.25, 1] }}>
            <BetChip amount={f.amount} desktop={desktop} />
          </motion.div>
        </div>
      ))}

      {/* the assembled pot sliding out to the winner(s) once the hand is decided —
          slow on purpose; the winner's stack only counts up after these land. */}
      <AnimatePresence>
        {paying && (
          <motion.div key={`pay-${paying.id}`} initial={{ opacity: 1 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: 0.25, ease } }} style={{ position: "absolute", inset: 0, zIndex: 7, pointerEvents: "none" }}>
            {paying.chips.map((c) => {
              const to = { x: c.toFrac.fx * w, y: c.toFrac.fy * h };
              return (
                <div key={c.seatNo} style={{ position: "absolute", left: potPx.x, top: potPx.y, transform: "translate(-50%,-50%)" }}>
                  <motion.div initial={{ x: 0, y: 0, scale: 0.94 }} animate={{ x: to.x - potPx.x, y: to.y - potPx.y, scale: 1 }} transition={{ duration: AWARD.travel / 1000, ease: [0.5, 0, 0.2, 1] }}>
                    <BetChip amount={c.amount} desktop={desktop} />
                  </motion.div>
                </div>
              );
            })}
          </motion.div>
        )}
      </AnimatePresence>

      {/* collection burst: a ripple ring + a floating "+$N" label */}
      <AnimatePresence>
        {burst && (
          <div key={burst.id} style={{ pointerEvents: "none" }}>
            <div style={{ position: "absolute", left: "50%", top: topPct(potFy), width: desktop ? 92 : 64, height: desktop ? 92 : 64, borderRadius: 99, border: "2px solid var(--f-accent)", transform: "translate(-50%,-50%)", animation: "fRipple .6s ease-out forwards", zIndex: 4, opacity: 0.85 }} />
            <div style={{ position: "absolute", left: "50%", top: `calc(${topPct(potFy)} - 32px)`, transform: "translate(-50%,0)", fontFamily: "var(--f-num-font)", fontSize: desktop ? 17 : 15, fontWeight: 700, color: "var(--f-accent)", animation: "fFloatUp .9s ease-out forwards", zIndex: 6, whiteSpace: "nowrap" }}>
              +{usd(burst.amount)}
            </div>
          </div>
        )}
      </AnimatePresence>

      {/* the pot pill — count-up number, thumps when chips land. The translate
          centering lives on a STATIC wrapper; the thump (scale) animates the inner
          pill only. Otherwise Framer's transform control (driving `thump`) resolves
          to `transform: none` at rest and clobbers the inline translate(-50%,-50%),
          which shoved the pill ~half-its-width off-center after every chip sweep. */}
      <div style={{ position: "absolute", left: "50%", top: topPct(potFy), transform: "translate(-50%,-50%)", zIndex: 3 }}>
        <motion.div animate={thump} style={{ display: "flex", alignItems: "center", gap: desktop ? 8 : 6, padding: desktop ? "7px 17px" : "5px 13px", borderRadius: 99, background: "var(--f-elevated)", border: "1px solid var(--f-surface-border)", boxShadow: "0 8px 24px rgba(0,0,0,.5)" }}>
          <span style={{ fontSize: desktop ? 9 : 8.5, fontWeight: 800, letterSpacing: 1.6, color: "var(--f-muted)" }}>POT</span>
          <AnimatedNumber value={potShown} format={usd} style={{ fontFamily: "var(--f-num-font)", fontSize: desktop ? 19 : 17, fontWeight: 700, color: "var(--f-pot-num)" }} />
        </motion.div>
      </div>
    </>
  );
}

// ---------------- seat chat / reaction bubbles ----------------

type SeatChat = TableView["chat"][number];

/**
 * The newest chat/emoji per seat, auto-expiring — this drives the little bubbles that
 * pop from each player's pod. Monotonic on message id: a newer message replaces that
 * seat's bubble and the tracker never rewinds, so it's immune to choreography frames
 * replaying an older `view.chat`. Messages already present when you join don't pop
 * (no retroactive bursts of history).
 */
function useSeatBubbles(chat: SeatChat[]): Map<number, SeatChat> {
  const [active, setActive] = useState<Map<number, SeatChat>>(() => new Map());
  const seen = useRef<number | null>(null);
  const timers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());
  useEffect(() => () => timers.current.forEach((t) => clearTimeout(t)), []);
  useEffect(() => {
    const maxId = chat.reduce((mx, m) => Math.max(mx, m.id), seen.current ?? -1);
    if (seen.current === null) {
      seen.current = maxId; // first mount: adopt history silently, pop only what arrives next
      return;
    }
    const since = seen.current;
    seen.current = maxId;
    const fresh = chat.filter((m) => m.id > since && m.seatNo !== null);
    if (fresh.length === 0) return;
    setActive((prev) => {
      const next = new Map(prev);
      for (const m of fresh) {
        const seat = m.seatNo!;
        next.set(seat, m);
        clearTimeout(timers.current.get(seat));
        timers.current.set(
          seat,
          setTimeout(() => {
            setActive((p) => {
              if (p.get(seat)?.id !== m.id) return p; // a newer bubble already took over
              const n = new Map(p);
              n.delete(seat);
              return n;
            });
            timers.current.delete(seat);
          }, m.kind === "emoji" ? 4000 : 6000),
        );
      }
      return next;
    });
  }, [chat]);
  return active;
}

/**
 * A transient chat line or emoji reaction, popping UP from just above a seat's pod. It's
 * placed in a table-wide overlay at an ALREADY-CLAMPED pixel point (x = bottom-centre,
 * y = its baseline), so it always sits above the player yet never runs off the top or
 * side edges — pods sit tight to the rim and a per-pod bubble would clip there. Kept small.
 */
/** The bubble visual (emoji glyph or text bubble + tail) plus its scale-in/rise pop. */
function BubbleInner({ m, desktop }: { m: SeatChat; desktop: boolean }) {
  const emoji = m.kind === "emoji";
  return (
    <motion.div
      initial={{ scale: 0.4, y: 10 }}
      animate={{ scale: 1, y: 0 }}
      exit={{ scale: 0.7, y: -6 }}
      transition={snappy}
      style={{ display: "flex", flexDirection: "column", alignItems: "center", transformOrigin: "bottom center" }}
    >
      {emoji ? (
        <span style={{ fontSize: desktop ? 36 : 30, lineHeight: 1, filter: "drop-shadow(0 3px 7px rgba(0,0,0,.55))" }}>{m.text}</span>
      ) : (
        <>
          <div style={{ maxWidth: "100%", padding: "6px 11px", borderRadius: 13, background: "var(--f-elevated)", border: "1px solid var(--f-surface-border)", color: "var(--f-ink)", fontSize: 12.5, fontWeight: 600, lineHeight: 1.3, whiteSpace: "pre-wrap", wordBreak: "break-word", textAlign: "center", boxShadow: "0 8px 22px rgba(0,0,0,.45)" }}>
            {m.text}
          </div>
          <div style={{ width: 8, height: 8, marginTop: -4, background: "var(--f-elevated)", borderRight: "1px solid var(--f-surface-border)", borderBottom: "1px solid var(--f-surface-border)", transform: "rotate(45deg)" }} />
        </>
      )}
    </motion.div>
  );
}

function SeatBubble({ m, x, y, width, desktop }: { m: SeatChat; x: number; y: number; width: number; desktop: boolean }) {
  // Outer element owns positioning with a STATIC transform (framer would otherwise
  // clobber a CSS translate the moment it animates scale/y on the same node, un-centering
  // the bubble). It only fades; BubbleInner does the pop.
  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.18 }}
      style={{ position: "absolute", left: x, top: y, width, transform: "translate(-50%,-100%)", transformOrigin: "bottom center", zIndex: 30, pointerEvents: "none" }}
    >
      <BubbleInner m={m} desktop={desktop} />
    </motion.div>
  );
}

/** The hero's own bubble, anchored just ABOVE the hero pod's contents (its big hole
 *  cards / pill) rather than in the overlay — the hero sits at the bottom with room,
 *  and a fixed lift would land the bubble on top of the (large) cards. */
export function HeroBubble({ m, desktop }: { m: SeatChat; desktop: boolean }) {
  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.18 }}
      style={{ position: "absolute", bottom: "100%", left: "50%", transform: "translateX(-50%)", width: desktop ? 200 : 150, marginBottom: 8, transformOrigin: "bottom center", zIndex: 30, pointerEvents: "none" }}
    >
      <BubbleInner m={m} desktop={desktop} />
    </motion.div>
  );
}

/** Places each active seat bubble in the table overlay, clamped to stay fully on-table.
 *  `size` is the measured table layer in px; anchors give each seat's fractional centre.
 *  `excludeSeat` is the hero, whose bubble is rendered in-pod (above its cards) instead. */
function SeatBubbleLayer({ bubbles, anchors, size, desktop, excludeSeat }: { bubbles: Map<number, SeatChat>; anchors: SeatAnchor[]; size: { w: number; h: number }; desktop: boolean; excludeSeat: number | null }) {
  if (size.w === 0) return null;
  const width = desktop ? 196 : 132;
  const pad = 8;
  const half = width / 2;
  const lift = desktop ? 58 : 38; // clear the avatar/cards: sit the bubble above them
  const minY = pad + (desktop ? 60 : 48); // keep the top of an upward bubble on-table
  return (
    <AnimatePresence>
      {[...bubbles.values()].map((m) => {
        if (m.seatNo === excludeSeat) return null;
        const a = anchors.find((an) => an.seatNo === m.seatNo);
        if (!a) return null;
        const x = Math.max(pad + half, Math.min(size.w - pad - half, a.fx * size.w));
        const y = Math.max(minY, a.fy * size.h - lift);
        return <SeatBubble key={`${m.seatNo}:${m.id}`} m={m} x={x} y={y} width={width} desktop={desktop} />;
      })}
    </AnimatePresence>
  );
}

export function SeatPod({ s, deadlineTs, serverNow, won, dealIndex = 0, desktop = false }: { s: SeatView; deadlineTs?: number | null; serverNow?: number; won?: number; dealIndex?: number; desktop?: boolean }) {
  const acting = s.isToAct;
  const winner = (won ?? 0) > 0;
  // Hold the stack at its pre-award value until the pot slide lands, then count up.
  const shownStack = useAwardedStack(s.stack, won ?? 0);
  const base = dealIndex * DEAL_STAGGER;
  // An opponent's hole cards are populated ONLY at a contested showdown (face-down
  // otherwise) — size those UP so the ranks are actually readable. The compact size
  // still governs face-down play, keeping the narrow mobile arc from colliding.
  const revealed = !!s.holeCards;
  const cardSize: CardSize = desktop ? (revealed ? "ml" : "md") : revealed ? "md" : "sm";
  const cd = DIMS[cardSize];
  const pairW = cd.w * 2 + 2;
  // Opponent identity sized up so faces + stacks read at a glance — approaching the
  // hero pod (avatar 56 / name 17 / stack 19), kept a touch smaller so seats still fit.
  const avaSize = desktop ? 52 : 31;
  const nameSize = desktop ? 14.5 : 11.5;
  const stackSize = desktop ? 17 : 12.5;
  const capSize = desktop ? 9 : 7.5;
  return (
    <motion.div initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: s.status === "folded" ? 0.36 : 1, scale: winner ? 1.06 : 1, y: acting ? [0, -5, 0] : 0 }} transition={acting ? { y: { repeat: Infinity, duration: 1.3, ease: "easeInOut" }, default: soft } : soft} style={{ position: "relative", display: "flex", flexDirection: "column", alignItems: "center", gap: 6, width: Math.max(desktop ? 100 : 72, pairW), filter: winner ? "drop-shadow(0 0 9px var(--f-accent))" : undefined, animation: acting ? "fActGlow 1.3s ease-in-out infinite" : undefined }}>
      {/* The last-action badge sits over the top of the cards — fine over face-down
          backs, but at showdown it buries the revealed ranks. Once the cards are up,
          drop it: the hand rank below says everything that matters now. */}
      {s.lastAction && !winner && !revealed && (
        <div style={{ position: "absolute", top: -11, left: "50%", transform: "translateX(-50%)", zIndex: 6 }}>
          <ActionBadge action={s.lastAction} desktop={desktop} />
        </div>
      )}
      <div style={{ position: "relative", display: "flex", gap: 2 }}>
        {acting && deadlineTs != null && serverNow != null && (
          <div style={{ position: "absolute", right: -13, top: -13, zIndex: 3 }}>
            <TurnTimer deadlineTs={deadlineTs} serverNow={serverNow} size={28} />
          </div>
        )}
        {/* The slot holds the dealt cards during a hand and a big avatar between
            hands — same footprint either way, so the pod never changes height and
            you can always see who's in the seat. On a fold the cards MUCK out. */}
        <div style={{ position: "relative", width: pairW, height: cd.h, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <AnimatePresence initial={false}>
            {s.hasCards ? (
              <motion.div key="cards" exit={{ opacity: 0, y: 26, scale: 0.55, rotateZ: 7, transition: { duration: 0.55, ease } }} style={{ position: "absolute", inset: 0, display: "flex", gap: 2 }}>
                {s.holeCards ? (
                  <>
                    <PlayingCard card={s.holeCards[0] ?? "back"} size={cardSize} delay={base} />
                    <PlayingCard card={s.holeCards[1] ?? "back"} size={cardSize} delay={base + CARD_GAP} />
                  </>
                ) : (
                  <>
                    <PlayingCard card="back" size={cardSize} delay={base} />
                    <PlayingCard card="back" size={cardSize} delay={base + CARD_GAP} />
                  </>
                )}
              </motion.div>
            ) : (
              <motion.div key="ava" initial={{ opacity: 0, scale: 0.85 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.85 }} transition={soft} style={{ borderRadius: 99, padding: 2, background: "var(--f-elevated)", boxShadow: "0 3px 12px rgba(0,0,0,.3), 0 0 0 1.5px var(--f-surface-border)" }}>
                <Avatar name={s.name} url={s.avatarUrl} size={avaSize} isBot={s.isBot} />
              </motion.div>
            )}
          </AnimatePresence>
          {/* Face chip: while the cards are up (which otherwise hides who's in the
              seat), a small ringed avatar overlaps the cards' bottom-left corner so
              the opponent's face is always on the table — mirroring the hero, whose
              face anchors its pill. Clear of the timer (top-right), dealer button
              (bottom-right), and action badge (top-center). */}
          <AnimatePresence>
            {s.hasCards && (
              <motion.div
                key="facechip"
                initial={{ opacity: 0, scale: 0.6 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.6 }}
                transition={snappy}
                style={{ position: "absolute", left: desktop ? -14 : -9, bottom: desktop ? -12 : -8, zIndex: 5, borderRadius: 99, padding: 2, background: "var(--f-elevated)", boxShadow: "0 3px 10px rgba(0,0,0,.4), 0 0 0 1.5px var(--f-surface-border)" }}
              >
                <Avatar name={s.name} url={s.avatarUrl} size={desktop ? 30 : 21} isBot={s.isBot} />
              </motion.div>
            )}
          </AnimatePresence>
        </div>
        {s.isButton && (
          <motion.span initial={{ scale: 0 }} animate={{ scale: 1 }} transition={snappy} style={{ position: "absolute", right: -7, bottom: -6, width: 17, height: 17, borderRadius: 99, background: "var(--f-chip)", color: "var(--f-chip-ink)", fontSize: 9, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center" }}>
            D
          </motion.span>
        )}
      </div>
      {s.handRank && (
        <div style={{ fontSize: desktop ? 9 : 8.5, fontWeight: 800, letterSpacing: 0.4, textTransform: "uppercase", color: winner ? "var(--f-accent)" : "var(--f-muted)", marginTop: 1, maxWidth: desktop ? 100 : 72, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {s.handRank}
        </div>
      )}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 4, maxWidth: desktop ? 100 : 68, marginTop: 1 }}>
        {s.isHost && <HostBadge />}
        {s.isBot && <span style={{ fontSize: 7.5, fontWeight: 800, letterSpacing: 0.5, color: "var(--f-muted)", background: "var(--f-slot)", border: "1px solid var(--f-slot-border)", borderRadius: 4, padding: "1px 4px", flex: "none" }}>BOT</span>}
        <span style={{ fontSize: nameSize, fontWeight: 700, color: winner ? "var(--f-accent)" : "var(--f-ink)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {s.name}
        </span>
      </div>
      {/* Stack — captioned so the seat's main number is unmistakably "chips they have",
          not the pot / their bet / their winnings (all bare $-figures otherwise). A
          busted seat says so — "$0" alone looks like a glitch, and the host needs
          the cue to top the player up or clear the seat. */}
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 2 }}>
        {s.status === "idle" && shownStack <= 0 ? (
          // "idle" = seated but not dealt in — never a live all-in (that's "allin").
          <div style={{ fontSize: desktop ? 11 : 9, fontWeight: 800, letterSpacing: 0.6, color: "#e2726b", border: "1px solid #e2726b", borderRadius: 99, padding: "2px 11px" }}>BUSTED</div>
        ) : (
          <div
            style={{
              fontSize: stackSize,
              fontFamily: "var(--f-num-font)",
              fontWeight: 700,
              color: "var(--f-ink)",
              background: "var(--f-slot)",
              border: "1px solid var(--f-slot-border)",
              borderRadius: 99,
              padding: desktop ? "3px 14px" : "2px 10px",
            }}
          >
            <AnimatedNumber value={shownStack} format={usd} />
          </div>
        )}
        <span style={{ fontSize: capSize, fontWeight: 700, letterSpacing: 0.4, color: "var(--f-muted)", textTransform: "uppercase" }}>Stack</span>
      </div>
      {/* The seat's live bet now sits on the felt as a chip (see FeltCenter);
          the pod stays quiet, showing only its winnings when the hand is done. */}
      {winner && (
        <motion.div initial={{ opacity: 0, scale: 0.5, y: -4 }} animate={{ opacity: 1, scale: 1, y: 0 }} transition={snappy} style={{ fontSize: 10, fontWeight: 800, letterSpacing: 0.3, textTransform: "uppercase", color: "var(--f-accent-ink)", background: "var(--f-accent)", borderRadius: 99, padding: "2px 9px" }}>
          Won {usd(won!)}
        </motion.div>
      )}
    </motion.div>
  );
}

// ---------------- board + pot ----------------

/** The community cards. The pot now lives in its own pill above the board (see
 *  FeltCenter), so this renders only the five card slots. */
export function Board({ view, desktop = false, cards }: { view: TableView; desktop?: boolean; cards?: (string | null)[] }) {
  const src = cards ?? view.board;
  const slots = [0, 1, 2, 3, 4].map((i) => src[i] ?? null);
  return (
    <div style={{ display: "flex", gap: desktop ? 9 : 7 }}>
      {slots.map((c, i) => (
        // Flop cards cascade (0/0.16/0.32s); the turn & river get their own beat
        // (they arrive one at a time behind the street hold) and a face-up flip.
        // Key by card value (not index) so a real card never re-mounts + replays
        // its reveal drop on an incidental board re-render (pot count-up, badges).
        <PlayingCard key={c ?? `slot-${i}`} card={c} size={desktop ? "lg" : "md"} delay={i < 3 ? i * 0.16 : 0.12} reveal />
      ))}
    </div>
  );
}

/** Two community boards, stacked and labelled — shown when a hand is RUN TWICE. */
function DualBoard({ view, desktop = false }: { view: TableView; desktop?: boolean }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: desktop ? 9 : 6, alignItems: "flex-start" }}>
      {view.boards.map((b, i) => (
        <div key={i} style={{ display: "flex", alignItems: "center", gap: desktop ? 10 : 7 }}>
          <span style={{ width: desktop ? 40 : 30, flex: "none", fontSize: desktop ? 10 : 9, fontWeight: 800, letterSpacing: 0.5, textTransform: "uppercase", color: "var(--f-muted)" }}>Run {i + 1}</span>
          <Board view={view} desktop={desktop} cards={b} />
        </div>
      ))}
    </div>
  );
}

/** A small marker over the board flagging this hand as a bomb pot (its board mode). */
function BombBadge({ mode }: { mode: "flop" | "river" }) {
  return (
    <motion.div initial={{ opacity: 0, y: -4, scale: 0.9 }} animate={{ opacity: 1, y: 0, scale: 1 }} transition={snappy} style={{ fontSize: 10, fontWeight: 800, letterSpacing: 0.6, textTransform: "uppercase", color: "var(--f-accent-ink)", background: "var(--f-accent)", borderRadius: 99, padding: "3px 11px", whiteSpace: "nowrap" }}>
      💣 Bomb Pot{mode === "river" ? " · to river" : ""}
    </motion.div>
  );
}

// ---------------- oval table ----------------

/** A seat's position as 0..1 fractions of the table layer. The hero owns the bottom
 *  (90°); the k opponents are spread EVENLY around the rest of the oval at equal
 *  360/(k+1) gaps, symmetric to the hero on both sides — so 4 players sit N/E/S/W, 6
 *  form an even hexagon, etc. Shared by the pod placement and its committed-bet chip. */
function arcFrac(i: number, k: number, desktop: boolean): { fx: number; fy: number } {
  const cx = 0.5;
  // Mobile: pull the ring up so the widest side seats + their stack pills clear the
  // (now lower, more central) community board on a short portrait column.
  const cy = desktop ? 0.5 : 0.40;
  // Mobile: keep the ring narrow enough that the far-left/right seats (and their
  // cards + stack pills) stay fully on a ~380–500px viewport.
  const rx = desktop ? 0.378 : 0.34;
  const ry = desktop ? 0.396 : 0.33;
  // 90° = bottom center (the hero's spot); step evenly around from there.
  const deg = 90 + (i + 1) * (360 / (k + 1));
  const a = (deg * Math.PI) / 180;
  return { fx: cx + rx * Math.cos(a), fy: cy + ry * Math.sin(a) };
}

/** The same arc position as CSS left/top percentages (for absolute placement). */
function arcPos(i: number, k: number, desktop: boolean): React.CSSProperties {
  const { fx, fy } = arcFrac(i, k, desktop);
  return { left: `${fx * 100}%`, top: `${fy * 100}%`, transform: "translate(-50%,-50%)" };
}

function Felt({ desktop }: { desktop: boolean }) {
  const inset: React.CSSProperties = desktop
    ? { top: "13%", left: "16%", right: "16%", bottom: "13%" }
    : { top: "-1.5%", left: "-1.5%", right: "-1.5%", bottom: "-0.5%" };
  const radius = desktop ? 9999 : "50%"; // stadium/racetrack on desktop, ellipse on mobile
  return (
    <div style={{ position: "absolute", ...inset, borderRadius: radius, background: "var(--f-felt-bg)", border: desktop ? "2px solid var(--f-felt-border)" : "1px solid var(--f-felt-border)", boxShadow: desktop ? "inset 0 14px 70px rgba(0,0,0,.32), 0 30px 70px -24px rgba(0,0,0,.4)" : "inset 0 10px 46px rgba(0,0,0,.34)", zIndex: 0, pointerEvents: "none" }}>
      <div style={{ position: "absolute", inset: desktop ? 20 : 16, borderRadius: radius, border: "1px solid var(--f-felt-inner)" }} />
      <div style={{ position: "absolute", top: desktop ? "62%" : "33%", left: 0, right: 0, textAlign: "center", fontFamily: "var(--f-brand-font)", fontStyle: "var(--f-brand-style)", fontSize: desktop ? 44 : 34, fontWeight: 700, letterSpacing: 1, color: "var(--f-felt-logo)" }}>
        Kig
      </div>
    </div>
  );
}

export function OvalTable({ view, desktop = false }: { view: TableView; desktop?: boolean }) {
  const heroSeat = view.youSeat ?? 0;
  const opponents = view.seats
    .filter((s) => s.seatNo !== view.youSeat)
    .sort((a, b) => ((a.seatNo - heroSeat + 9) % 9) - ((b.seatNo - heroSeat + 9) % 9));
  const hero = view.seats.find((s) => s.seatNo === view.youSeat) ?? null;
  const heroWon = hero && view.phase === "complete" ? view.payouts?.[String(hero.seatNo)] ?? 0 : 0;
  // Hold the hero's stack at its pre-award value until the pot slide lands (matches
  // the opponent pods via useAwardedStack), then let it count up.
  const heroShownStack = useAwardedStack(hero?.stack ?? 0, heroWon);
  // When the hero's bet-sizing tray is open it pops up over this bottom-center
  // area; fade the hero's cards + nameplate so they don't collide with it.
  const betTray = useStore((s) => s.betTray);
  // Chat/emoji pop-ups, anchored to each seat's pod (see useSeatBubbles / SeatBubbleLayer).
  // The hero's own bubble renders in-pod (above its big cards); opponents go in the overlay.
  const bubbles = useSeatBubbles(view.chat ?? []);
  const heroBubble = hero ? bubbles.get(hero.seatNo) ?? null : null;

  // Measure the table layer in pixels so the chip-sweep can animate from each
  // seat's felt position into the pot (the resting chips are placed with %, but
  // the fly-to-pot delta needs real px).
  const layerRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = layerRef.current;
    if (!el) return;
    // Only re-render on a real size change (>1px). An unguarded setSize fires on
    // every sub-pixel ResizeObserver tick — dock growth, iOS URL-bar show/hide —
    // and (with %-positioned pods) reflows the whole seat ring, reading as "swim".
    const measure = () =>
      setSize((prev) => {
        const w = el.clientWidth;
        const h = el.clientHeight;
        return Math.abs(w - prev.w) > 1 || Math.abs(h - prev.h) > 1 ? { w, h } : prev;
      });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Where the pot, board, and hero sit vertically (0..1 of the layer). The pot
  // pill floats above the board; committed chips rest a fixed step out from each
  // pod toward the pot (see FeltCenter `restFrac`).
  const POT_FY = desktop ? 0.32 : 0.36;
  const BOARD_FY = desktop ? 0.45 : 0.57;
  const HERO_FY = desktop ? 0.9 : 0.86;
  const anchors: SeatAnchor[] = [
    ...opponents.map((s, i) => ({ seatNo: s.seatNo, ...arcFrac(i, opponents.length, desktop) })),
    ...(hero ? [{ seatNo: hero.seatNo, fx: 0.5, fy: HERO_FY }] : []),
  ];

  return (
    <div style={{ flex: 1, position: "relative", zIndex: 2 }}>
      <Felt desktop={desktop} />
      {/* Who's at the table without a seat — the railbirds watching (see view.watchers). */}
      {view.watchers.length > 0 && (
        <motion.div
          initial={{ opacity: 0, y: -4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={soft}
          style={{ position: "absolute", top: 8, right: 12, zIndex: 5, display: "flex", alignItems: "center", gap: 7, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 99, padding: "3px 11px 3px 5px", pointerEvents: "none" }}
        >
          <Avatars players={view.watchers} size={20} />
          <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.2, color: "var(--f-muted)", whiteSpace: "nowrap" }}>{view.watchers.length} watching</span>
        </motion.div>
      )}
      <div ref={layerRef} style={{ position: "absolute", inset: 0, zIndex: 1 }}>
        {/* pot pill + halo + committed-bet chips + chip-sweep — drawn first so the
            seat pods and cards paint on top of the felt chips. */}
        <FeltCenter view={view} desktop={desktop} anchors={anchors} potFy={POT_FY} size={size} />

        <AnimatePresence>
          {opponents.length === 0 && (
            <motion.div key="empty" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} style={{ position: "absolute", top: desktop ? "18%" : "12%", left: 0, right: 0, textAlign: "center", fontSize: 12, color: "var(--f-faint)" }}>
              No one else here yet — share the table.
            </motion.div>
          )}
        </AnimatePresence>
        <AnimatePresence>
          {opponents.map((s, i) => (
            <motion.div
              key={s.seatNo}
              initial={{ opacity: 0, scale: 0.7 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.7 }}
              transition={soft}
              style={{ position: "absolute", ...arcPos(i, opponents.length, desktop), transform: undefined, x: "-50%", y: "-50%", zIndex: 4 }}
            >
              <SeatPod s={s} deadlineTs={view.deadlineTs} serverNow={view.serverNow} won={view.phase === "complete" ? view.payouts?.[String(s.seatNo)] : undefined} dealIndex={i + 1} desktop={desktop} />
            </motion.div>
          ))}
        </AnimatePresence>

        <div style={{ position: "absolute", top: `${BOARD_FY * 100}%`, left: "50%", transform: "translate(-50%,-50%)", zIndex: 4, display: "flex", flexDirection: "column", alignItems: "center", gap: desktop ? 8 : 6 }}>
          {view.bombPotMode && <BombBadge mode={view.bombPotMode} />}
          {view.boards.length > 1 ? <DualBoard view={view} desktop={desktop} /> : <Board view={view} desktop={desktop} />}
        </div>

        {hero && (
          <motion.div animate={{ opacity: betTray ? 0 : 1 }} transition={quick} style={{ position: "absolute", bottom: desktop ? "3%" : "3%", left: "50%", transform: "translateX(-50%)", display: "flex", flexDirection: "column", alignItems: "center", gap: desktop ? 10 : 8, pointerEvents: betTray ? "none" : "auto", zIndex: 4 }}>
            <AnimatePresence>{heroBubble && <HeroBubble key={heroBubble.id} m={heroBubble} desktop={desktop} />}</AnimatePresence>
            <AnimatePresence>
              {hero.hasCards && (
                <motion.div key="hc" exit={{ opacity: 0, y: 30, scale: 0.6, rotateZ: 6, transition: { duration: 0.55, ease } }} style={{ display: "flex", gap: 10 }}>
                  <PlayingCard card={hero.holeCards?.[0] ?? "back"} size={desktop ? "lg" : "ml"} tilt={-4} delay={0} />
                  <PlayingCard card={hero.holeCards?.[1] ?? "back"} size={desktop ? "lg" : "ml"} tilt={4} delay={CARD_GAP} />
                </motion.div>
              )}
            </AnimatePresence>
            {hero.handRank && (
              <div style={{ fontSize: 10, fontWeight: 800, letterSpacing: 0.5, textTransform: "uppercase", color: heroWon > 0 ? "var(--f-accent)" : "var(--f-muted)" }}>
                {hero.handRank}
              </div>
            )}
            {hero.lastAction && heroWon <= 0 && <ActionBadge action={hero.lastAction} desktop={desktop} hideAmount />}
            {/* Avatar broken out into its own bigger, ringed circle that sits on the
                pill's left edge — the player's face is the anchor of their seat. */}
            <div style={{ display: "flex", alignItems: "center", maxWidth: desktop ? undefined : "calc(100vw - 16px)" }}>
              {!hero.isBot && (
                <div style={{ position: "relative", zIndex: 1, flex: "none", marginRight: desktop ? -18 : -14, borderRadius: 99, padding: 3, background: "var(--f-elevated)", boxShadow: "0 6px 18px rgba(0,0,0,.5), 0 0 0 2px var(--f-accent)" }}>
                  <Avatar name={hero.name} url={hero.avatarUrl} size={desktop ? 56 : 44} />
                </div>
              )}
              <motion.div
                animate={{ y: hero.isToAct ? [0, -5, 0] : 0 }}
                transition={hero.isToAct ? { y: { repeat: Infinity, duration: 1.3, ease: "easeInOut" } } : soft}
                style={{
                  display: "flex",
                  alignItems: "center",
                  minWidth: 0,
                  gap: desktop ? 12 : 8,
                  background: hero.isToAct ? "var(--f-acting-bg)" : "var(--f-surface)",
                  border: hero.isToAct ? "2px solid var(--f-accent)" : "2px solid var(--f-surface-border)",
                  borderRadius: 99,
                  padding: hero.isBot ? (desktop ? "10px 22px" : "8px 16px") : desktop ? "10px 22px 10px 30px" : "8px 14px 8px 22px",
                  animation: hero.isToAct ? "fPulse 1.3s ease-in-out infinite" : undefined,
                  boxShadow: heroWon > 0 ? "0 0 22px -2px var(--f-accent)" : "var(--f-glow-soft)",
                }}
              >
                {hero.isToAct && view.deadlineTs != null && (
                  <TurnTimer deadlineTs={view.deadlineTs} serverNow={view.serverNow} size={desktop ? 40 : 32} />
                )}
                {/* On mobile the pill is narrow; when the celebratory "Won $N" is also
                    present, drop the (redundant — TopBar already shows it) HOST badge so
                    the name doesn't get squeezed to an ellipsis. */}
                {hero.isHost && (desktop || heroWon <= 0) && <HostBadge big={desktop} />}
                <span style={{ fontSize: desktop ? 17 : 14, fontWeight: 700, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{hero.name}</span>
                {/* Stack, captioned to match the opponent pods — so "$196" reads as chips-in-hand. */}
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", flex: "none", lineHeight: 1.05 }}>
                  <AnimatedNumber value={heroShownStack} format={usd} style={{ fontSize: desktop ? 19 : 16, fontWeight: 800, color: hero.isToAct ? "var(--f-accent)" : "var(--f-ink)", fontFamily: "var(--f-num-font)" }} />
                  <span style={{ fontSize: desktop ? 10 : 9, fontWeight: 800, letterSpacing: 1, color: "var(--f-muted)", textTransform: "uppercase" }}>Stack</span>
                </div>
                {heroWon > 0 && <span style={{ fontSize: desktop ? 14 : 12, fontWeight: 800, letterSpacing: 0.3, textTransform: "uppercase", color: "var(--f-accent)", fontFamily: "var(--f-num-font)", flex: "none" }}>Won {usd(heroWon)}</span>}
              </motion.div>
            </div>
          </motion.div>
        )}

        {/* Chat/emoji pop-ups — drawn last so they float above every pod. */}
        <SeatBubbleLayer bubbles={bubbles} anchors={anchors} size={size} desktop={desktop} excludeSeat={view.youSeat} />
      </div>
    </div>
  );
}

// ---------------- simplified table ----------------

/** One opponent in the simplified layout: a compact vertical stack — cards (or an
 *  avatar between hands), name, stack pill, and their live bet chip. Mirrors the
 *  SeatPod's states (acting glow, fold dim, winner, busted) in a tidier footprint. */
function SimpleSeat({ s, deadlineTs, serverNow, won = 0, playing }: { s: SeatView; deadlineTs?: number | null; serverNow?: number; won?: number; playing: boolean }) {
  const acting = s.isToAct;
  const winner = won > 0;
  const folded = s.status === "folded";
  const busted = s.status === "idle" && s.stack <= 0;
  const shownStack = useAwardedStack(s.stack, won);
  const committed = playing ? s.committedThisRound : 0;
  return (
    <motion.div
      initial={{ opacity: 0, y: -6 }}
      animate={{ opacity: folded ? 0.4 : 1, y: 0, scale: winner ? 1.05 : 1 }}
      exit={{ opacity: 0, scale: 0.8 }}
      transition={soft}
      style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 4, minWidth: 56, filter: winner ? "drop-shadow(0 0 8px var(--f-accent))" : undefined }}
    >
      <div style={{ position: "relative", display: "flex", gap: 3, alignItems: "center", justifyContent: "center", minHeight: 44 }}>
        {acting && deadlineTs != null && serverNow != null && (
          <div style={{ position: "absolute", right: -12, top: -11, zIndex: 4 }}>
            <TurnTimer deadlineTs={deadlineTs} serverNow={serverNow} size={24} />
          </div>
        )}
        {s.lastAction && !winner && (
          <div style={{ position: "absolute", top: -13, left: "50%", transform: "translateX(-50%)", zIndex: 5 }}>
            <ActionBadge action={s.lastAction} />
          </div>
        )}
        {s.hasCards ? (
          <div style={{ display: "flex", gap: 3 }}>
            <PlayingCard card={s.holeCards?.[0] ?? "back"} size="sm" />
            <PlayingCard card={s.holeCards?.[1] ?? "back"} size="sm" delay={CARD_GAP} />
          </div>
        ) : (
          <div style={{ borderRadius: 99, padding: 2, background: "var(--f-elevated)", boxShadow: "0 3px 10px rgba(0,0,0,.3), 0 0 0 1.5px var(--f-surface-border)" }}>
            <Avatar name={s.name} url={s.avatarUrl} size={34} isBot={s.isBot} />
          </div>
        )}
        {s.isButton && (
          <span style={{ position: "absolute", right: -6, bottom: -5, width: 15, height: 15, borderRadius: 99, background: "var(--f-chip)", color: "var(--f-chip-ink)", fontSize: 8, fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center", zIndex: 4 }}>D</span>
        )}
      </div>
      {/* At a contested showdown the seat's hand reads out (matches the oval pod). */}
      {s.handRank && (
        <div style={{ fontSize: 8, fontWeight: 800, letterSpacing: 0.3, textTransform: "uppercase", color: winner ? "var(--f-accent)" : "var(--f-muted)", maxWidth: 74, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.handRank}</div>
      )}
      <div style={{ display: "flex", alignItems: "center", gap: 4, maxWidth: 74 }}>
        {s.isBot && <span style={{ fontSize: 7, fontWeight: 800, letterSpacing: 0.4, color: "var(--f-muted)", background: "var(--f-slot)", border: "1px solid var(--f-slot-border)", borderRadius: 4, padding: "1px 3px", flex: "none" }}>BOT</span>}
        <span style={{ fontSize: 11, fontWeight: 700, color: winner || acting ? "var(--f-accent)" : "var(--f-ink)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.name}</span>
      </div>
      {busted ? (
        <div style={{ fontSize: 9, fontWeight: 800, letterSpacing: 0.5, color: "#e2726b", border: "1px solid #e2726b", borderRadius: 99, padding: "1px 9px" }}>BUSTED</div>
      ) : (
        <div style={{ fontSize: 10, fontFamily: "var(--f-num-font)", fontWeight: 700, color: "var(--f-ink)", background: acting ? "transparent" : "var(--f-slot)", border: `1px solid ${acting ? "var(--f-accent)" : "var(--f-slot-border)"}`, borderRadius: 99, padding: "1px 8px", boxShadow: acting ? "var(--f-glow-soft)" : undefined }}>
          <AnimatedNumber value={shownStack} format={usd} />
        </div>
      )}
      <AnimatePresence>
        {committed > 0 && (
          <motion.div key="bet" initial={{ opacity: 0, scale: 0.6 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.6 }} transition={snappy}>
            <BetChip amount={committed} allin={s.status === "allin"} />
          </motion.div>
        )}
      </AnimatePresence>
      {winner && (
        <motion.div initial={{ opacity: 0, scale: 0.5 }} animate={{ opacity: 1, scale: 1 }} transition={snappy} style={{ fontSize: 9, fontWeight: 800, letterSpacing: 0.3, textTransform: "uppercase", color: "var(--f-accent-ink)", background: "var(--f-accent)", borderRadius: 99, padding: "1px 8px" }}>
          Won {usd(won)}
        </motion.div>
      )}
    </motion.div>
  );
}

/**
 * The simplified table: a clean, phone-first single column — opponents in a row up
 * top, the community board in its own boxed panel with the pot, and the hero's
 * cards + name pill anchored at the bottom (the action bar is the shared `Dock`,
 * rendered by App.tsx). Reuses the same cards, chips, timers, and award holds as
 * the oval, so gameplay behaves identically — only the arrangement differs.
 */
export function SimpleTable({ view }: { view: TableView }) {
  const heroSeat = view.youSeat ?? 0;
  const opponents = view.seats
    .filter((s) => s.seatNo !== view.youSeat)
    .sort((a, b) => ((a.seatNo - heroSeat + 9) % 9) - ((b.seatNo - heroSeat + 9) % 9));
  const hero = view.seats.find((s) => s.seatNo === view.youSeat) ?? null;
  const playing = view.phase === "playing";
  const heroWon = hero && view.phase === "complete" ? view.payouts?.[String(hero.seatNo)] ?? 0 : 0;
  const heroShownStack = useAwardedStack(hero?.stack ?? 0, heroWon);
  const heroCommitted = playing ? hero?.committedThisRound ?? 0 : 0;
  const betTray = useStore((s) => s.betTray);
  const bubbles = useSeatBubbles(view.chat ?? []);
  const heroBubble = hero ? bubbles.get(hero.seatNo) ?? null : null;

  return (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", position: "relative", zIndex: 2, minHeight: 0 }}>
      {view.watchers.length > 0 && (
        <motion.div
          initial={{ opacity: 0, y: -4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={soft}
          style={{ position: "absolute", top: 2, right: 14, zIndex: 6, display: "flex", alignItems: "center", gap: 6, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 99, padding: "3px 10px 3px 5px", pointerEvents: "none" }}
        >
          <Avatars players={view.watchers} size={18} />
          <span style={{ fontSize: 10, fontWeight: 700, color: "var(--f-muted)", whiteSpace: "nowrap" }}>{view.watchers.length} watching</span>
        </motion.div>
      )}

      {/* Opponents — a centred, wrapping row. */}
      <div style={{ display: "flex", gap: 14, justifyContent: "center", flexWrap: "wrap", padding: "16px 12px 0", minHeight: 104 }}>
        {opponents.length === 0 ? (
          <div style={{ fontSize: 12, color: "var(--f-faint)", padding: "30px 0" }}>No one else here yet — share the table.</div>
        ) : (
          <AnimatePresence>
            {opponents.map((s) => (
              <SimpleSeat key={s.seatNo} s={s} deadlineTs={view.deadlineTs} serverNow={view.serverNow} won={view.phase === "complete" ? view.payouts?.[String(s.seatNo)] ?? 0 : 0} playing={playing} />
            ))}
          </AnimatePresence>
        )}
      </div>

      {/* Board panel — the community cards + pot, boxed on the felt. */}
      <div style={{ margin: "18px 14px 0", padding: "16px 10px", borderRadius: 20, background: "var(--f-felt-bg)", border: "1px solid var(--f-felt-border)", boxShadow: "inset 0 0 0 1px var(--f-felt-inner), inset 0 8px 34px rgba(0,0,0,.26)", display: "flex", flexDirection: "column", alignItems: "center", gap: 12 }}>
        {view.bombPotMode && <BombBadge mode={view.bombPotMode} />}
        {view.boards.length > 1 ? <DualBoard view={view} /> : <Board view={view} />}
        <div style={{ fontSize: 12, color: "var(--f-muted)", fontWeight: 600, letterSpacing: 0.6 }}>
          POT · <AnimatedNumber value={view.pot} format={usd} style={{ color: "var(--f-pot-num)", fontFamily: "var(--f-num-font)", fontWeight: 800 }} />
        </div>
      </div>

      {/* Hero — cards + name pill, pinned toward the dock. */}
      <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "flex-end", gap: 8, padding: "14px 8px 6px", minHeight: 0 }}>
        {hero && (
          <motion.div animate={{ opacity: betTray ? 0 : 1 }} transition={quick} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8, pointerEvents: betTray ? "none" : "auto", maxWidth: "100%" }}>
            <AnimatePresence>{heroBubble && <HeroBubble key={heroBubble.id} m={heroBubble} desktop={false} />}</AnimatePresence>
            <AnimatePresence>
              {heroCommitted > 0 && (
                <motion.div key="herobet" initial={{ opacity: 0, scale: 0.6 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.6 }} transition={snappy}>
                  <BetChip amount={heroCommitted} allin={hero.status === "allin"} />
                </motion.div>
              )}
            </AnimatePresence>
            <AnimatePresence>
              {hero.hasCards && (
                <motion.div key="hc" exit={{ opacity: 0, y: 30, scale: 0.6, rotateZ: 6, transition: { duration: 0.55, ease } }} style={{ display: "flex", gap: 8 }}>
                  <PlayingCard card={hero.holeCards?.[0] ?? "back"} size="ml" tilt={-4} delay={0} />
                  <PlayingCard card={hero.holeCards?.[1] ?? "back"} size="ml" tilt={4} delay={CARD_GAP} />
                </motion.div>
              )}
            </AnimatePresence>
            {hero.handRank && (
              <div style={{ fontSize: 10, fontWeight: 800, letterSpacing: 0.5, textTransform: "uppercase", color: heroWon > 0 ? "var(--f-accent)" : "var(--f-muted)" }}>{hero.handRank}</div>
            )}
            {hero.lastAction && heroWon <= 0 && <ActionBadge action={hero.lastAction} hideAmount />}
            {/* Name pill — avatar anchored on the left edge, timer when it's your turn. */}
            <div style={{ display: "flex", alignItems: "center", maxWidth: "calc(100vw - 24px)" }}>
              {!hero.isBot && (
                <div style={{ position: "relative", zIndex: 1, flex: "none", marginRight: -14, borderRadius: 99, padding: 3, background: "var(--f-elevated)", boxShadow: "0 6px 18px rgba(0,0,0,.5), 0 0 0 2px var(--f-accent)" }}>
                  <Avatar name={hero.name} url={hero.avatarUrl} size={40} />
                </div>
              )}
              <motion.div
                animate={{ y: hero.isToAct ? [0, -5, 0] : 0 }}
                transition={hero.isToAct ? { y: { repeat: Infinity, duration: 1.3, ease: "easeInOut" } } : soft}
                style={{
                  display: "flex",
                  alignItems: "center",
                  minWidth: 0,
                  gap: 8,
                  background: hero.isToAct ? "var(--f-acting-bg)" : "var(--f-elevated)",
                  border: `2px solid ${hero.isToAct ? "var(--f-accent)" : "var(--f-surface-border)"}`,
                  borderRadius: 99,
                  padding: hero.isBot ? "6px 15px" : "6px 14px 6px 20px",
                  animation: hero.isToAct ? "fPulse 1.3s ease-in-out infinite" : undefined,
                  boxShadow: heroWon > 0 ? "0 0 22px -2px var(--f-accent)" : "var(--f-glow-soft)",
                }}
              >
                {hero.isToAct && view.deadlineTs != null && <TurnTimer deadlineTs={view.deadlineTs} serverNow={view.serverNow} size={30} />}
                {hero.isHost && (heroWon <= 0 || !hero.isToAct) && <HostBadge />}
                <span style={{ fontSize: 14, fontWeight: 700, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{hero.name}</span>
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", flex: "none", lineHeight: 1.05 }}>
                  <AnimatedNumber value={heroShownStack} format={usd} style={{ fontSize: 15, fontWeight: 800, color: hero.isToAct ? "var(--f-accent)" : "var(--f-ink)", fontFamily: "var(--f-num-font)" }} />
                  <span style={{ fontSize: 8.5, fontWeight: 800, letterSpacing: 1, color: "var(--f-muted)", textTransform: "uppercase" }}>Stack</span>
                </div>
                {heroWon > 0 && <span style={{ fontSize: 12, fontWeight: 800, letterSpacing: 0.3, textTransform: "uppercase", color: "var(--f-accent)", fontFamily: "var(--f-num-font)", flex: "none" }}>Won {usd(heroWon)}</span>}
              </motion.div>
            </div>
          </motion.div>
        )}
      </div>
    </div>
  );
}

// ---------------- dock / controls ----------------

/**
 * Between-hands controls for a seated player: add chips (rebuy/top-up) or leave
 * the table. Only rendered between hands — the server rejects both mid-hand.
 * A busted player (stack 0) uses this to buy back in.
 */
function SeatControls({ view, desktop = false, compact = false }: { view: TableView; desktop?: boolean; compact?: boolean }) {
  const you = view.seats.find((s) => s.isYou);
  const [rebuy, setRebuy] = useState(false);
  if (view.youSeat === null || !you) return null;
  const busted = you.stack <= 0;
  const box: React.CSSProperties = { background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 12, color: "var(--f-ink)", padding: "10px 18px", fontSize: 13, fontWeight: 600, cursor: "pointer" };
  return (
    <>
      {/* `compact` drops the top margin so these sit inline in the desktop dock's single row. */}
      <div style={{ display: "flex", gap: 8, marginTop: compact ? 0 : 12, justifyContent: "center", alignItems: "center" }}>
        <motion.button whileTap={tap} onClick={() => setRebuy(true)} style={{ ...box, fontWeight: 700, color: busted ? "var(--f-accent)" : "var(--f-ink)", borderColor: busted ? "var(--f-accent)" : "var(--f-surface-border)" }}>
          {busted ? "Rebuy" : "Add chips"}
        </motion.button>
        <motion.button whileTap={tap} onClick={() => leave()} style={{ ...box, color: "var(--f-muted)" }}>
          Leave
        </motion.button>
      </div>
      <AnimatePresence>{rebuy && <RebuyOverlay view={view} desktop={desktop} onClose={() => setRebuy(false)} />}</AnimatePresence>
    </>
  );
}

/** The run-it-twice offer, shown in the dock to each all-in contesting player.
 *  Picking "twice" waits for the others; any "once" (or the deadline) runs a
 *  single board. Both stay live so a player can change their mind before it resolves. */
function RunoutPrompt({ view, desktop = false }: { view: TableView; desktop?: boolean }) {
  const p = view.runoutPrompt!;
  const status = p.youChoice
    ? p.youChoice === "twice"
      ? p.waiting > 0
        ? `Waiting on ${p.waiting} more…`
        : "Running it twice"
      : "Running once"
    : "You're all in — run the board twice?";
  return (
    <DockWrap desktop={desktop}>
      <div style={{ textAlign: "center", marginBottom: 10 }}>
        <div style={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.8, textTransform: "uppercase", color: "var(--f-accent)" }}>All in</div>
        <div style={{ fontSize: 13, color: "var(--f-muted)", marginTop: 3 }}>{status}</div>
      </div>
      <div style={{ display: "flex", gap: 10 }}>
        <SecondaryBtn tone={p.youChoice === "once" ? "warn" : "safe"} label="Run once" onClick={() => runItChoice("once")} />
        <PrimaryBtn grow label={p.youChoice === "twice" ? "✓ Run it twice" : "Run it twice"} onClick={() => runItChoice("twice")} />
      </div>
    </DockWrap>
  );
}

/** Between-hands control to voluntarily flash your hole card(s) after a fold or an
 *  uncontested win — tap a card to reveal just that one, or "Show both". Each shows
 *  to the whole table and lands in the hand history. Cards already public are dimmed. */
function ShowCardsControl({ hero }: { hero: SeatView }) {
  const cards = hero.holeCards;
  const shown = hero.shown;
  if (!cards || !shown) return null;
  const bothShown = shown[0] && shown[1];
  const noneShown = !shown[0] && !shown[1];
  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={smooth} style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <span style={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.6, color: "var(--f-faint)" }}>SHOW</span>
      <div style={{ display: "flex", gap: 5 }}>
        {[0, 1].map((i) => (
          <motion.button
            key={i}
            whileTap={shown[i] ? undefined : tap}
            disabled={shown[i]}
            onClick={() => showCards(i === 0 ? "first" : "second")}
            aria-label={shown[i] ? `Card ${i + 1} shown` : `Show card ${i + 1}`}
            style={{ padding: 0, border: "none", background: "transparent", cursor: shown[i] ? "default" : "pointer", borderRadius: 8, opacity: shown[i] ? 0.5 : 1, lineHeight: 0 }}
          >
            <PlayingCard card={cards[i] ?? "back"} size="sm" still />
          </motion.button>
        ))}
      </div>
      {!bothShown && (
        <motion.button whileTap={tap} onClick={() => showCards("both")} style={{ height: 30, borderRadius: 99, padding: "0 13px", background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", color: "var(--f-ink)", fontSize: 12, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap" }}>
          {noneShown ? "Show both" : "Show other"}
        </motion.button>
      )}
    </motion.div>
  );
}

export function Dock({ view, onSettle, onSummary, desktop = false }: { view: TableView; onSettle?: () => void; onSummary?: () => void; desktop?: boolean }) {
  const [raising, setRaising] = useState(false);
  const [amt, setAmt] = useState(0);
  // Guard against a double-tap on "Bet" bleeding straight into the confirm tap:
  // the button relabels in place to "Raise to X", so swallow confirm taps for a
  // short beat after the tray opens (B1). Interacting with the tray (slider or a
  // preset) arms immediately — sizing a raise IS the proof it's deliberate.
  const [armed, setArmed] = useState(false);
  const legal = view.legal;
  const min = legal?.minRaiseTo ?? 0;
  const max = legal?.maxRaiseTo ?? 0;
  const me = view.seats.find((s) => s.isYou);
  const preselect = useStore((s) => s.preselect);
  // A hand needs ≥2 players holding chips (busted seats linger until they rebuy).
  const dealable = view.seats.filter((s) => s.stack > 0).length >= 2;
  // The tall complete-state controls (Deal / rebuy / host link) expand the dock,
  // which reflows the whole felt — never let that happen DURING the award: hold
  // them until the pot slide + count-up have played. A cold mount of an
  // already-complete hand shows them immediately.
  const [awardSettled, setAwardSettled] = useState(view.phase === "complete");
  const prevPhase = useRef(view.phase);
  useEffect(() => {
    const was = prevPhase.current;
    prevPhase.current = view.phase;
    if (view.phase === "complete" && was !== "complete") {
      setAwardSettled(false);
      const id = window.setTimeout(() => setAwardSettled(true), AWARD.settle + AWARD.travel + 900);
      return () => clearTimeout(id);
    }
    if (view.phase !== "complete") setAwardSettled(true);
  }, [view.phase]);
  // Reset the bet-sizing tray whenever it's not our turn, so a new hand starts on the
  // Fold/Call/Raise buttons instead of re-opening the raise slider from the previous turn.
  useEffect(() => {
    if (!legal) setRaising(false);
  }, [legal]);
  // Opening the tray seeds the amount to the min raise and arms the confirm after
  // a beat (so the same tap that popped it open can't also fire the raise).
  useEffect(() => {
    if (!raising) return;
    setAmt(min);
    setArmed(false);
    const id = setTimeout(() => setArmed(true), 220);
    return () => clearTimeout(id);
  }, [raising, min]);
  // Let the table know the bet tray is open so it fades the hero's own cards out
  // of the way (they'd otherwise sit on top of the popover). Always clear on exit.
  const setStore = useStore((s) => s.set);
  useEffect(() => {
    setStore({ betTray: raising });
    return () => setStore({ betTray: false });
  }, [raising, setStore]);

  // A run-it-twice offer is live for this (all-in) player — the choice takes over
  // the dock until the board is dealt.
  if (view.runoutPrompt) return <RunoutPrompt view={view} desktop={desktop} />;

  if (view.phase === "complete") {
    const winners = Object.entries(view.payouts ?? {});
    // Name the winner(s) instead of "Seat N" (cryptic + off-by-one vs the seat labels),
    // personalize for the hero, and show every winner so split pots read correctly.
    const nameForSeat = (seatNo: number) => {
      const s = view.seats.find((x) => x.seatNo === seatNo);
      return s?.isYou ? "You" : s?.name ?? `Seat ${seatNo + 1}`;
    };
    const winLabel = winners.length
      ? winners
          .map(([seat, amt]) => {
            const who = nameForSeat(Number(seat));
            return `${who} ${who === "You" ? "win" : "wins"} ${usd(amt)}`;
          })
          .join("   ·   ")
      : "Hand complete";
    // You may flash your hand after a fold / uncontested win — i.e. you were dealt
    // in (you can see your own cards) and at least one isn't already public.
    const canShow = !!me?.holeCards && !!me.shown && (!me.shown[0] || !me.shown[1]);
    // The between-hands action: any seated player can deal (not host-only) so the
    // table never stalls; else see-results or a "need 2 players" note. When auto-deal
    // is on the next hand comes on its own — show a calm static "dealing…" note
    // rather than a manual button that fades in and then vanishes the instant the
    // auto-deal fires (that flash, once per hand, is the between-hands "flicker").
    const betweenAction = view.sessionEnded ? (
      <PrimaryBtn pill label="See results →" onClick={() => onSummary?.()} />
    ) : !dealable ? (
      <span style={{ fontSize: 13, color: "var(--f-faint)" }}>Need 2 players with chips to deal.</span>
    ) : view.autoDeal ? (
      <span style={{ fontSize: 13, color: "var(--f-faint)", whiteSpace: "nowrap" }}>{view.lastCall ? "Dealing the last hand…" : "Next hand dealing…"}</span>
    ) : (
      <PrimaryBtn pill label={view.lastCall ? "Deal last hand" : "Deal next hand"} onClick={() => startHand()} />
    );
    // Desktop: one centred row (winner note · action · seat controls) at the dock's
    // fixed height, so nothing stacks and the felt never shifts between hands.
    if (desktop) {
      return (
        <DockWrap desktop>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 22, width: "100%" }}>
            <motion.span initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={snappy} style={{ fontSize: 14, fontWeight: 600, color: "var(--f-muted)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 300 }}>
              {winLabel}
            </motion.span>
            {canShow && <ShowCardsControl hero={me!} />}
            {awardSettled && (
              <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={smooth} style={{ display: "flex", alignItems: "center", gap: 12 }}>
                {betweenAction}
                <SeatControls view={view} desktop compact />
              </motion.div>
            )}
          </div>
        </DockWrap>
      );
    }
    return (
      <DockWrap>
        <motion.div initial={{ opacity: 0, scale: 0.9, y: 6 }} animate={{ opacity: 1, scale: 1, y: 0 }} transition={snappy} style={{ textAlign: "center", fontSize: 14, color: "var(--f-muted)", marginBottom: canShow ? 10 : 12 }}>
          {winLabel}
        </motion.div>
        {canShow && (
          <div style={{ display: "flex", justifyContent: "center", marginBottom: 12 }}>
            <ShowCardsControl hero={me!} />
          </div>
        )}
        {awardSettled && (
          <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={smooth}>
            {view.sessionEnded ? (
              <>
                <div style={{ textAlign: "center", fontSize: 12, color: "var(--f-accent)", fontWeight: 700, letterSpacing: 0.5, marginBottom: 10 }}>THAT WAS THE LAST HAND</div>
                <PrimaryBtn label="See results →" onClick={() => onSummary?.()} />
              </>
            ) : !dealable ? (
              <div style={{ textAlign: "center", fontSize: 13, color: "var(--f-faint)", padding: "4px 0" }}>Need 2 players with chips to deal.</div>
            ) : view.autoDeal ? (
              <div style={{ textAlign: "center", fontSize: 13, color: "var(--f-faint)", padding: "4px 0" }}>{view.lastCall ? "Dealing the last hand…" : "Next hand dealing…"}</div>
            ) : (
              <PrimaryBtn pill label={view.lastCall ? "Deal last hand" : "Deal next hand"} onClick={() => startHand()} />
            )}
            <SeatControls view={view} desktop={desktop} />
          </motion.div>
        )}
      </DockWrap>
    );
  }

  if (!legal) {
    // Mid-hand, waiting on others: offer a check/fold pre-select so the player can
    // disengage — the armed action fires itself the moment their turn opens
    // (socket.ts onRealView), turning dead waiting time into set-and-forget.
    const canPreselect = view.phase === "playing" && me?.status === "active";
    // A player who just sat while a hand is running isn't in it (status "idle")
    // — reassure them they're in for the next one rather than "waiting on others".
    const joiningMidHand = view.phase === "playing" && me?.status === "idle";
    const waitingText = joiningMidHand
      ? "You're in — dealt in next hand"
      : view.phase === "playing"
        ? "Waiting for other players…"
        : dealable
          ? "Ready when you are" // a Deal button sits alongside — anyone can start it
          : "Waiting for another player…";
    const preselectBtn = canPreselect && (
      <motion.button
        whileTap={tap}
        onClick={() => setStore({ preselect: preselect === "checkfold" ? null : "checkfold" })}
        style={{
          padding: "8px 16px",
          borderRadius: 99,
          fontSize: 12,
          fontWeight: 700,
          whiteSpace: "nowrap",
          background: preselect === "checkfold" ? "var(--f-primary)" : "transparent",
          color: preselect === "checkfold" ? "var(--f-primary-ink)" : "var(--f-muted)",
          border: preselect === "checkfold" ? "none" : "1px solid var(--f-surface-border)",
          cursor: "pointer",
        }}
      >
        {preselect === "checkfold" ? "✓ Check/Fold" : "Check/Fold"}
      </motion.button>
    );
    const dealBtn = view.phase === "waiting" && dealable && !view.sessionEnded && (
      <PrimaryBtn pill label={view.lastCall ? "Deal last hand" : "Deal"} onClick={() => startHand()} />
    );
    // A UTG straddle is a per-player preference (auto-posts when you're under the
    // gun) — offered to any seated player when the table allows straddles.
    const straddleBtn = view.straddleAllowed && me && (
      <motion.button
        whileTap={tap}
        onClick={() => straddle(!view.youStraddle)}
        title="Auto-post a UTG straddle (2× BB) the hands you're under the gun"
        style={{
          padding: "8px 16px",
          borderRadius: 99,
          fontSize: 12,
          fontWeight: 700,
          whiteSpace: "nowrap",
          background: view.youStraddle ? "var(--f-accent)" : "transparent",
          color: view.youStraddle ? "var(--f-accent-ink)" : "var(--f-muted)",
          border: view.youStraddle ? "none" : "1px solid var(--f-surface-border)",
          cursor: "pointer",
          fontFamily: "inherit",
        }}
      >
        {view.youStraddle ? "✓ Straddle" : "Straddle"}
      </motion.button>
    );
    // Desktop: one centred row at the dock's fixed height (no stacking → no felt shift).
    if (desktop) {
      return (
        <DockWrap desktop>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 18, width: "100%" }}>
            {view.lastCall && <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.8, color: "var(--f-accent)" }}>· LAST HAND ·</span>}
            <span style={{ fontSize: 13, color: "var(--f-faint)" }}>{waitingText}</span>
            {preselectBtn}
            {straddleBtn}
            {dealBtn}
            {view.phase === "waiting" && <SeatControls view={view} desktop compact />}
          </div>
        </DockWrap>
      );
    }
    return (
      <DockWrap>
        {view.lastCall && (
          <div style={{ textAlign: "center", fontSize: 11, fontWeight: 700, letterSpacing: 0.8, color: "var(--f-accent)", marginBottom: 8 }}>· LAST HAND ·</div>
        )}
        {/* One row, same height as the action row — the waiting ↔ my-turn dock swap
            must not change the dock's height (the felt above reflows if it does). */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: canPreselect || straddleBtn ? "space-between" : "center", gap: 10, minHeight: 48, padding: "0 2px" }}>
          <span style={{ fontSize: 13, color: "var(--f-faint)" }}>{waitingText}</span>
          <div style={{ display: "flex", gap: 8 }}>
            {straddleBtn}
            {preselectBtn}
          </div>
        </div>
        {dealBtn && <div style={{ marginTop: 8 }}>{dealBtn}</div>}
        {/* Rebuy / leave are only safe between hands (server blocks them mid-hand). */}
        {view.phase === "waiting" && <SeatControls view={view} desktop={desktop} />}
      </DockWrap>
    );
  }

  const confirmLabel = `${view.currentBet === 0 ? "Bet" : "Raise to"} ${usd(amt)}`;
  const confirmRaise = () => {
    if (!armed) return;
    act({ kind: "raise", to: amt });
    setRaising(false);
  };

  return (
    <DockWrap desktop={desktop}>
      {/* The bet display pops up ABOVE the action row (anchored popover) rather than
          swapping the whole dock to a separate screen — the Fold/Call row never moves. */}
      <AnimatePresence>
        {raising && legal.canRaise && (
          <RaiseTray view={view} amt={amt} setAmt={setAmt} min={min} max={max} desktop={desktop} onInteract={() => setArmed(true)} />
        )}
      </AnimatePresence>
      {view.lastCall && (
        <div style={{ textAlign: "center", fontSize: 11, fontWeight: 700, letterSpacing: 0.8, color: "var(--f-accent)", marginBottom: 8 }}>· LAST HAND ·</div>
      )}
      <div style={{ display: "flex", gap: 10 }}>
        <SecondaryBtn tone="danger" label="Fold" onClick={() => act({ kind: "fold" })} />
        <SecondaryBtn tone={legal.canCheck ? "safe" : "warn"} label={legal.canCheck ? "Check" : `Call ${usd(legal.callAmount)}`} onClick={() => act(legal.canCheck ? { kind: "check" } : { kind: "call" })} />
        {legal.canRaise &&
          (raising ? (
            // Not visually disabled while unarmed — the guard in confirmRaise just
            // swallows the double-tap bleed; the button must look (and be) live.
            <PrimaryBtn label={confirmLabel} grow onClick={confirmRaise} />
          ) : (
            <PrimaryBtn label={view.currentBet === 0 ? "Bet" : "Raise"} grow onClick={() => setRaising(true)} />
          ))}
      </div>
    </DockWrap>
  );
}

/**
 * The bet-sizing tray — an anchored popover above the action row (see `Dock`).
 * Controlled: the amount + confirm live in `Dock` (its Raise button relabels to
 * "Raise to X"), so this renders the readout, ±BB nudges, pot-relative presets,
 * and a pot-relative slider. The slider's scale devotes ~78% of the track to the
 * useful min→2×pot range and compresses the deep-stack tail, so the sizing you
 * actually reach for gets the resolution. No screen switch — the Fold/Call row
 * stays put.
 */
function RaiseTray({
  view,
  amt,
  setAmt,
  min,
  max,
  desktop = false,
  onInteract,
}: {
  view: TableView;
  amt: number;
  setAmt: (n: number) => void;
  min: number;
  max: number;
  desktop?: boolean;
  onInteract?: () => void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const step = Math.max(1, view.bigBlind);
  const thumbW = desktop ? 20 : 28; // fatter thumb on mobile so a fingertip can grab it
  const clamp = (v: number) => Math.max(min, Math.min(max, v));
  // Presets land on big-blind multiples like the slider (a pot of $12.37 must
  // not produce a $6.19 bet), still clamped to the legal [min, max].
  const snap = (v: number) => clamp(Math.round(v / step) * step);

  // Tap the amount to type an exact bet; clamps into the legal [min,max] raise range.
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const cancelEdit = useRef(false);
  const openEdit = () => {
    setDraft(String(amt / 100));
    setEditing(true);
  };
  const commitEdit = () => {
    if (cancelEdit.current) {
      cancelEdit.current = false;
      setEditing(false);
      return;
    }
    const c = parseUsd(draft);
    setAmt(clamp(Number.isNaN(c) ? amt : c));
    setEditing(false);
  };

  // The pot AS IT STANDS AFTER YOU CALL — the base every pot-relative size
  // multiplies. `view.pot` already contains every live bet including yours, so
  // only your call is missing. A pot-size raise-TO = currentBet + that pot.
  const toCall = Math.max(0, view.currentBet - (view.seats.find((s) => s.isYou)?.committedThisRound ?? 0));
  const potInc = view.pot + toCall;
  const raiseTo = (mult: number) => view.currentBet + potInc * mult;
  const potTo = raiseTo(1);
  const twoPotTo = raiseTo(2);

  // Slider anchors in raise-TO space as [value, track%]. Kept strictly
  // increasing by only adding a landmark when it sits inside the open interval,
  // so a short stack whose all-in falls below 2×pot — or even below pot —
  // degrades gracefully toward a linear track.
  const anchors: [number, number][] = [[min, 0]];
  if (potTo > anchors[anchors.length - 1][0] && potTo < max) anchors.push([potTo, 55]);
  if (twoPotTo > anchors[anchors.length - 1][0] && twoPotTo < max) anchors.push([twoPotTo, 78]);
  anchors.push([max, 100]);
  const posOf = (v: number) => {
    if (v <= anchors[0][0]) return 0;
    for (let i = 0; i < anchors.length - 1; i++) {
      const [v0, p0] = anchors[i];
      const [v1, p1] = anchors[i + 1];
      if (v <= v1) return v1 === v0 ? p1 : p0 + ((v - v0) / (v1 - v0)) * (p1 - p0);
    }
    return 100;
  };
  const valOf = (p: number) => {
    if (p <= 0) return anchors[0][0];
    for (let i = 0; i < anchors.length - 1; i++) {
      const [v0, p0] = anchors[i];
      const [v1, p1] = anchors[i + 1];
      if (p <= p1) return p1 === p0 ? v1 : v0 + ((p - p0) / (p1 - p0)) * (v1 - v0);
    }
    return max;
  };

  // --- Slider drag, tuned for 60fps ----------------------------------------
  // The thumb + fill are driven by a Framer motion value (`pos`, the 0..1
  // fraction along the track) written imperatively on each pointer move, so the
  // thumb stays glued to the finger at the display's refresh rate — entirely off
  // React's render path. Only the readout + "Raise to" label commit through
  // state, and only once per frame. Positioning is `transform`/`width` on the
  // compositor, not `left`% (which would relayout every frame).
  const dragging = useRef(false);
  const rectRef = useRef({ left: 0, width: 0 });
  const [trackW, setTrackW] = useState(0);
  const pos = useMotionValue(posOf(amt) / 100); // 0..1 fraction along the track
  const thumbX = useMotionValue(0); // px translateX (compositor-only)
  const fillW = useMotionValue(0); // px fill width
  const glide = useRef<ReturnType<typeof animate> | null>(null);

  // Keep the measured track width current (orientation / layout shifts) so the
  // px transforms below stay pixel-accurate.
  useLayoutEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const measure = () => setTrackW(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Derive the px thumb offset + fill width from the fraction `pos` × the
  // measured width. Re-subscribes on resize and fires on every `pos` change
  // (drag / glide) — entirely off React's render path (no useTransform-vs-state
  // staleness). `pos`/`thumbX`/`fillW` are stable, so this only re-runs on width.
  useLayoutEffect(() => {
    const apply = (p: number) => {
      thumbX.set(p * trackW - thumbW / 2); // thumb centered on p
      fillW.set(Math.max(0, p * trackW));
    };
    apply(pos.get());
    return pos.on("change", apply);
  }, [trackW, pos, thumbX, fillW, thumbW]);

  // amt changed from OUTSIDE a drag (preset, ± nudge, a fresh turn) → glide the
  // thumb there with a quick spring. The first sync (tray open) snaps, so the
  // thumb doesn't slide in from zero every time the tray appears.
  const firstSync = useRef(true);
  useLayoutEffect(() => {
    if (dragging.current) return;
    const target = posOf(amt) / 100;
    if (firstSync.current) {
      firstSync.current = false;
      pos.set(target);
      return;
    }
    glide.current = animate(pos, target, { type: "spring", stiffness: 520, damping: 40 });
    return () => glide.current?.stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [amt, min, max, potTo, twoPotTo]);

  // Commit the dragged value to React state at most once per frame — the thumb
  // is already moving imperatively, so the number + label just need to catch up
  // (a 120Hz pointer would otherwise fire setAmt 120×/s and choke the render).
  const rafId = useRef(0);
  const nextAmt = useRef(amt);
  useEffect(() => () => { if (rafId.current) cancelAnimationFrame(rafId.current); }, []);
  const commit = (v: number) => {
    nextAmt.current = clamp(Math.round(v));
    if (!rafId.current) rafId.current = requestAnimationFrame(() => { rafId.current = 0; setAmt(nextAmt.current); });
  };

  const fromEvent = (clientX: number) => {
    const { left, width } = rectRef.current;
    if (!width) return;
    const p = Math.min(1, Math.max(0, (clientX - left) / width));
    pos.set(p); // finger-tracking, no React in the hot path
    commit(valOf(p * 100)); // exact cents — smooth drag, no big-blind snapping
  };

  // A "raise" (facing a bet — the Dock button reads "Raise" whenever currentBet > 0)
  // gets the stripped-down popup: number + slider only. Pot-fraction presets/vocab
  // only make sense for an opening bet where YOU set the price, so they stay there.
  const simple = view.currentBet > 0;
  // Readout subtitle: absolute depth in big blinds, plus — for opening bets only —
  // how big the bet is as a fraction of the pot. These are the numbers you size against.
  const potMult = potInc > 0 ? (amt - view.currentBet) / potInc : 0;
  const bbDeep = amt / step;
  const multStr = potInc > 0 ? (potMult < 1 ? potMult.toFixed(2).replace(/0$/, "") : potMult.toFixed(1).replace(/\.0$/, "")) + "× pot" : "";
  const bbStr = (Number.isInteger(bbDeep) ? bbDeep : bbDeep.toFixed(1)) + " BB";
  const sub = simple ? bbStr : [multStr, bbStr].filter(Boolean).join(" · ");

  // Presets follow how players actually size: preflop it's big-blind multiples
  // (opens/3-bets), postflop it's pot geometry (½/¾/pot). `view.board` is empty
  // preflop. Everything still snaps to a BB multiple and clamps to [min, max].
  const preflop = view.board.length === 0;
  const bbTo = (n: number) => n * view.bigBlind; // raise-TO of n big blinds
  const presets: { label: string; v: number }[] = preflop
    ? [
        { label: "2BB", v: bbTo(2) },
        { label: "3BB", v: bbTo(3) },
        { label: "4BB", v: bbTo(4) },
        { label: "5BB", v: bbTo(5) },
        { label: "Max", v: max },
      ]
    : desktop
      ? [
          { label: "⅓", v: raiseTo(1 / 3) },
          { label: "½", v: raiseTo(0.5) },
          { label: "¾", v: raiseTo(0.75) },
          { label: "Pot", v: potTo },
          { label: "1½×", v: raiseTo(1.5) },
          { label: "2×", v: twoPotTo },
          { label: "Max", v: max },
        ]
      : // Mobile: 5 chips so each clears the ~44px touch target; 1½×/2× stay as
        // slider ticks (reachable by drag) rather than a cramped 7-across row.
        [
          { label: "⅓", v: raiseTo(1 / 3) },
          { label: "½", v: raiseTo(0.5) },
          { label: "¾", v: raiseTo(0.75) },
          { label: "Pot", v: potTo },
          { label: "Max", v: max },
        ];
  const ticks = (preflop
    ? [
        { label: "2BB", v: bbTo(2) },
        { label: "3BB", v: bbTo(3) },
        { label: "5BB", v: bbTo(5) },
        { label: "All-in", v: max },
      ]
    : simple
      ? // A raise: keep the slider clean — the pot-fraction ticks are the confusing
        // part, so only mark the all-in edge for orientation.
        [{ label: "All-in", v: max }]
      : [
          { label: "½", v: raiseTo(0.5) },
          { label: "Pot", v: potTo },
          { label: "2×", v: twoPotTo },
          { label: "All-in", v: max },
        ]
  ).filter((t) => t.v >= min && t.v <= max);

  const nudge = (dir: 1 | -1) => (
    <motion.button
      whileTap={tap}
      onClick={() => setAmt(snap(amt + dir * step))}
      aria-label={dir > 0 ? "Increase bet" : "Decrease bet"}
      style={{ width: desktop ? 40 : 44, height: desktop ? 40 : 44, flex: "none", borderRadius: 12, border: "1px solid var(--f-surface-border)", background: "var(--f-surface)", color: "var(--f-ink)", fontSize: 22, lineHeight: 1, cursor: "pointer" }}
    >
      {dir > 0 ? "＋" : "−"}
    </motion.button>
  );

  return (
    <motion.div
      variants={betTrayV}
      initial="initial"
      animate="animate"
      exit="exit"
      // Any interaction with the tray (slider drag, preset/nudge tap) proves the
      // raise is deliberate — the Dock uses this to arm the confirm immediately.
      onPointerDownCapture={onInteract}
      style={{
        position: "absolute",
        left: 16,
        right: 16,
        bottom: "calc(100% - 8px)",
        // Pivot the bottom edge so the panel unfurls upward out of the Raise button.
        transformOrigin: "bottom center",
        // Opaque elevated panel (not the translucent --f-surface) so the bright
        // cards + nameplate underneath don't bleed through the bet display.
        background: "var(--f-elevated)",
        border: "1px solid var(--f-surface-border)",
        borderRadius: 18,
        padding: "16px 18px",
        boxShadow: "0 -12px 40px rgba(0,0,0,.6)",
        zIndex: 5,
      }}
    >
      <motion.div variants={betTrayRowV} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, marginBottom: simple ? 18 : 14 }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 11, minWidth: 0 }}>
          {editing ? (
            <input
              autoFocus
              inputMode="decimal"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onFocus={(e) => e.target.select()}
              onBlur={commitEdit}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
                else if (e.key === "Escape") {
                  cancelEdit.current = true;
                  e.currentTarget.blur();
                }
              }}
              style={{ width: 128, fontSize: 32, fontWeight: 800, fontFamily: "var(--f-num-font)", color: "var(--f-accent)", lineHeight: 1, background: "transparent", border: "none", borderBottom: "2px solid var(--f-accent)", outline: "none", padding: 0 }}
            />
          ) : (
            <span onClick={openEdit} style={{ fontSize: 32, fontWeight: 800, fontFamily: "var(--f-num-font)", color: "var(--f-accent)", lineHeight: 1, cursor: "text" }}>{usd(amt)}</span>
          )}
          {sub && <span style={{ fontSize: 12.5, color: "var(--f-muted)", fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{sub}</span>}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flex: "none" }}>
          {nudge(-1)}
          {nudge(1)}
        </div>
      </motion.div>

      {!simple && (
        <motion.div variants={betTrayRowV} style={{ display: "flex", gap: 6, marginBottom: 16 }}>
          {presets.map((p) => {
            const active = Math.abs(amt - snap(p.v)) < step / 2;
            return (
              <motion.button
                key={p.label}
                whileTap={tap}
                onClick={() => setAmt(snap(p.v))}
                style={{ flex: 1, minWidth: 0, minHeight: desktop ? undefined : 40, padding: desktop ? "10px 0" : "11px 2px", borderRadius: 11, cursor: "pointer", fontFamily: "inherit", fontSize: desktop ? 12.5 : 13.5, fontWeight: 700, border: active ? "1px solid transparent" : "1px solid var(--f-surface-border)", background: active ? "var(--f-accent)" : "transparent", color: active ? "var(--f-accent-ink)" : "var(--f-ink)" }}
              >
                {p.label}
              </motion.button>
            );
          })}
        </motion.div>
      )}

      <motion.div variants={betTrayRowV} style={{ position: "relative", height: 54 }}>
        <div
          ref={trackRef}
          style={{ position: "absolute", left: 0, right: 0, top: 14, height: 34, cursor: "pointer", touchAction: "none" }}
          onPointerDown={(e) => {
            dragging.current = true;
            const r = e.currentTarget.getBoundingClientRect();
            rectRef.current = { left: r.left, width: r.width }; // cache once — no per-move layout read
            glide.current?.stop();
            e.currentTarget.setPointerCapture(e.pointerId);
            fromEvent(e.clientX);
          }}
          onPointerMove={(e) => { if (dragging.current) fromEvent(e.clientX); }}
          onPointerUp={(e) => { dragging.current = false; try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* capture already released */ } }}
        >
          <div style={{ position: "absolute", left: 0, right: 0, top: 0, height: 34, borderRadius: 13, background: "var(--f-slider-track)", border: "1px solid var(--f-surface-border)" }} />
          <motion.div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: fillW, borderRadius: "13px 0 0 13px", background: "var(--f-slider-fill)", opacity: 0.85 }} />
          <motion.div style={{ position: "absolute", top: -3, left: 0, x: thumbX, width: thumbW, height: 40, borderRadius: 8, background: "var(--f-thumb)", boxShadow: "0 2px 8px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.4)", pointerEvents: "none", willChange: "transform" }} />
          {ticks.map((t) => (
            <div key={t.label} style={{ position: "absolute", left: `${posOf(t.v)}%`, top: 0, bottom: 0, pointerEvents: "none" }}>
              <div style={{ position: "absolute", left: 0, top: 6, width: 2, height: 22, marginLeft: -1, background: "var(--f-tick)", borderRadius: 2 }} />
              <div style={{ position: "absolute", left: 0, top: 36, transform: "translateX(-50%)", fontSize: 9.5, fontWeight: 700, color: "var(--f-faint)", whiteSpace: "nowrap" }}>{t.label}</div>
            </div>
          ))}
        </div>
      </motion.div>
    </motion.div>
  );
}

// ---------------- buy-in / rebuy ----------------

/** The lowest unoccupied seat, or null when the table is full. */
function lowestFreeSeat(view: TableView): number | null {
  const occ = new Set(view.seats.map((s) => s.seatNo));
  for (let i = 0; i < view.maxSeats; i++) if (!occ.has(i)) return i;
  return null;
}

/**
 * The buy-in / rebuy controls: a −/＋ stepper (± one big blind), a range track,
 * quick presets, and the confirm button. Shared by the sit screen (`SeatPicker`)
 * and the between-hands rebuy overlay. Amounts are in cents, clamped to the
 * table's buy-in bounds; "sit" drops you into the lowest free seat.
 */
function BuyInPanel({ view, mode, onDone, grabber = false }: { view: TableView; mode: "sit" | "rebuy"; onDone?: () => void; grabber?: boolean }) {
  const you = view.seats.find((s) => s.isYou);
  const min = view.minBuyIn;
  const max = view.maxBuyIn;
  const step = Math.max(1, view.bigBlind);
  const clamp = (c: number) => Math.max(min, Math.min(max, c));
  const [amt, setAmt] = useState(() => clamp(view.bigBlind * 100)); // ~100 BB by default
  const deep = Math.round(amt / Math.max(1, view.bigBlind));
  const pct = max > min ? ((amt - min) / (max - min)) * 100 : 100;
  const seat = mode === "sit" ? lowestFreeSeat(view) : you?.seatNo ?? null;

  // Tap the amount to type a custom buy-in. Committed values clamp into [min,max]
  // exactly like the steppers/presets; Escape cancels without changing the amount.
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const cancelEdit = useRef(false);
  const openEdit = () => {
    setDraft(String(amt / 100));
    setEditing(true);
  };
  const commitEdit = () => {
    if (cancelEdit.current) {
      cancelEdit.current = false;
      setEditing(false);
      return;
    }
    const c = parseUsd(draft);
    setAmt(clamp(Number.isNaN(c) ? amt : c));
    setEditing(false);
  };

  const p1 = clamp(min + Math.round((max - min) / 3 / step) * step);
  const p2 = clamp(min + Math.round((2 * (max - min)) / 3 / step) * step);
  const presets: { label: string; value: number }[] = [
    { label: "Min", value: min },
    { label: usd(p1), value: p1 },
    { label: usd(p2), value: p2 },
    { label: "Max", value: max },
  ];
  const chipStyle = (active: boolean): React.CSSProperties => ({
    flex: 1,
    padding: "9px 0",
    borderRadius: 10,
    cursor: "pointer",
    fontFamily: "inherit",
    fontSize: 12.5,
    fontWeight: 600,
    border: active ? "1px solid transparent" : "1px solid var(--f-surface-border)",
    background: active ? "var(--f-accent)" : "transparent",
    color: active ? "var(--f-accent-ink)" : "var(--f-ink)",
  });
  const stepBtn: React.CSSProperties = { width: 46, height: 46, borderRadius: 14, border: "1px solid var(--f-surface-border)", background: "var(--f-surface)", color: "var(--f-ink)", fontSize: 24, fontWeight: 600, cursor: "pointer", lineHeight: 1 };

  const confirm = () => {
    if (mode === "sit") {
      if (seat !== null) sit(seat, amt);
    } else {
      topUp(amt);
      onDone?.();
    }
  };
  const canConfirm = mode === "rebuy" ? amt > 0 : seat !== null;

  return (
    <>
      {grabber && <div style={{ width: 38, height: 4, borderRadius: 999, background: "var(--f-surface-border)", margin: "0 auto 2px" }} />}
      <div>
        <div style={{ fontSize: 19, fontWeight: 800, letterSpacing: -0.3 }}>{mode === "rebuy" ? "Add chips" : "Buy in"}</div>
        <div style={{ fontSize: 12.5, color: "var(--f-muted)", marginTop: 3 }}>
          {view.name} · <span style={{ fontFamily: "var(--f-num-font)" }}>{usd(view.smallBlind)} / {usd(view.bigBlind)}</span> blinds
        </div>
      </div>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 14 }}>
        <motion.button whileTap={tap} onClick={() => setAmt((a) => clamp(a - step))} style={stepBtn} aria-label="Less">−</motion.button>
        <div style={{ textAlign: "center" }}>
          {editing ? (
            <input
              autoFocus
              inputMode="decimal"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onFocus={(e) => e.target.select()}
              onBlur={commitEdit}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
                else if (e.key === "Escape") {
                  cancelEdit.current = true;
                  e.currentTarget.blur();
                }
              }}
              style={{ width: 150, textAlign: "center", fontFamily: "var(--f-num-font)", fontSize: 42, fontWeight: 700, color: "var(--f-accent)", lineHeight: 1, background: "transparent", border: "none", borderBottom: "2px solid var(--f-accent)", outline: "none", padding: 0 }}
            />
          ) : (
            <div onClick={openEdit} style={{ display: "inline-flex", alignItems: "baseline", gap: 7, fontFamily: "var(--f-num-font)", fontSize: 42, fontWeight: 700, color: "var(--f-accent)", lineHeight: 1, cursor: "text", borderBottom: "1.5px dashed color-mix(in srgb, var(--f-accent) 50%, transparent)", paddingBottom: 4 }}>
              {usd(amt)}
              <span aria-hidden style={{ fontSize: 15, opacity: 0.65 }}>✎</span>
            </div>
          )}
          <div style={{ fontSize: 11.5, color: editing ? "var(--f-faint)" : "var(--f-muted)", marginTop: 6 }}>{editing ? "type an amount · enter to set" : `${deep} BB deep · tap to type`}</div>
        </div>
        <motion.button whileTap={tap} onClick={() => setAmt((a) => clamp(a + step))} style={stepBtn} aria-label="More">＋</motion.button>
      </div>

      <div style={{ height: 6, borderRadius: 999, background: "var(--f-track)", overflow: "hidden" }}>
        <div style={{ height: "100%", borderRadius: 999, background: "var(--f-track-fill)", width: `${pct}%` }} />
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10.5, color: "var(--f-faint)", marginTop: -6 }}>
        <span>min {usd(min)}</span>
        <span>max {usd(max)}</span>
      </div>

      <div style={{ display: "flex", gap: 8 }}>
        {presets.map((p, i) => (
          <motion.button key={i} whileTap={tap} onClick={() => setAmt(clamp(p.value))} style={chipStyle(amt === p.value)}>
            {p.label}
          </motion.button>
        ))}
      </div>

      {mode === "rebuy" && you && (
        <div style={{ display: "flex", alignItems: "center", gap: 9, fontSize: 12, color: "var(--f-muted)", background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 12, padding: "11px 13px" }}>
          <span style={{ color: "var(--f-faint)" }}>Rebuy</span> Current stack <b style={{ fontFamily: "var(--f-num-font)", color: "var(--f-ink)" }}>{usd(you.stack)}</b> — this tops you back up.
        </div>
      )}

      <motion.button
        whileTap={canConfirm ? tap : undefined}
        disabled={!canConfirm}
        onClick={confirm}
        style={{ width: "100%", padding: "16px 0", borderRadius: 14, border: "none", cursor: canConfirm ? "pointer" : "default", fontFamily: "inherit", fontSize: 15, fontWeight: 700, background: "var(--f-primary)", color: "var(--f-primary-ink)", boxShadow: "var(--f-primary-shadow)", opacity: canConfirm ? 1 : 0.5 }}
      >
        {mode === "rebuy" ? `Add ${usd(amt)}` : seat !== null ? `Sit down with ${usd(amt)}` : "Table full"}
      </motion.button>
    </>
  );
}

/** A faint felt oval behind the mobile buy-in sheet — the table you're joining. */
function FeltHint() {
  return (
    <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "flex-start", justifyContent: "center", paddingTop: 70, opacity: 0.5, pointerEvents: "none" }}>
      <div style={{ width: 300, height: 190, borderRadius: "50%", background: "var(--f-felt-bg)", border: "1.5px solid var(--f-felt-border)" }} />
    </div>
  );
}

/** Sit down: the buy-in as a bottom sheet (mobile) or a modal over the live felt
 *  (desktop). Rendered when you're watching a table without a seat. */
export function SeatPicker({ view, desktop = false }: { view: TableView; desktop?: boolean }) {
  if (desktop) {
    return (
      <div style={{ flex: 1, position: "relative", zIndex: 2, display: "flex", flexDirection: "column" }}>
        <OvalTable view={view} desktop />
        <div style={{ position: "absolute", inset: 0, background: "rgba(0,0,0,.5)", zIndex: 3 }} />
        <div style={{ position: "absolute", inset: 0, zIndex: 4, display: "flex", alignItems: "center", justifyContent: "center", pointerEvents: "none" }}>
          <motion.div
            initial={{ opacity: 0, y: 12, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={snappy}
            style={{ width: 430, maxWidth: "calc(100% - 32px)", pointerEvents: "auto", background: "var(--f-elevated)", border: "1px solid var(--f-surface-border)", borderRadius: 22, padding: "28px 30px", display: "flex", flexDirection: "column", gap: 17, boxShadow: "0 30px 70px rgba(0,0,0,.5)" }}
          >
            <BuyInPanel view={view} mode="sit" />
          </motion.div>
        </div>
      </div>
    );
  }
  return (
    <div style={{ flex: 1, position: "relative", zIndex: 2, display: "flex", flexDirection: "column" }}>
      <FeltHint />
      <motion.div
        variants={dockV}
        initial="initial"
        animate="animate"
        style={{ marginTop: "auto", position: "relative", background: "var(--f-elevated)", borderTop: "1px solid var(--f-surface-border)", borderRadius: "26px 26px 0 0", padding: "20px 22px calc(30px + env(safe-area-inset-bottom))", display: "flex", flexDirection: "column", gap: 16, boxShadow: "0 -18px 40px rgba(0,0,0,.35)" }}
      >
        <BuyInPanel view={view} mode="sit" grabber />
      </motion.div>
    </div>
  );
}

/** Between-hands rebuy/top-up as an overlay over the table (mobile sheet / desktop modal). */
export function RebuyOverlay({ view, desktop = false, onClose }: { view: TableView; desktop?: boolean; onClose: () => void }) {
  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 40, display: "flex", flexDirection: "column", justifyContent: desktop ? "center" : "flex-end" }}>
      <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onClose} style={{ position: "absolute", inset: 0, background: "rgba(0,0,0,.55)" }} />
      <motion.div
        initial={desktop ? { opacity: 0, scale: 0.98, y: 10 } : { y: "100%" }}
        animate={desktop ? { opacity: 1, scale: 1, y: 0 } : { y: 0 }}
        exit={desktop ? { opacity: 0, scale: 0.98 } : { y: "100%" }}
        transition={snappy}
        style={{
          position: "relative",
          zIndex: 1,
          ...(desktop
            ? { width: 430, maxWidth: "calc(100% - 32px)", margin: "0 auto", borderRadius: 22, border: "1px solid var(--f-surface-border)", boxShadow: "0 30px 70px rgba(0,0,0,.5)" }
            : { borderRadius: "26px 26px 0 0", borderTop: "1px solid var(--f-surface-border)", maxWidth: 460, width: "100%", marginInline: "auto", boxShadow: "0 -18px 40px rgba(0,0,0,.35)" }),
          background: "var(--f-elevated)",
          padding: desktop ? "28px 30px" : "20px 22px calc(30px + env(safe-area-inset-bottom))",
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        <BuyInPanel view={view} mode="rebuy" onDone={onClose} grabber={!desktop} />
      </motion.div>
    </div>
  );
}

// ---------------- lobby / home ----------------

/** A player's profile picture — the image when set, else a name-seeded placeholder
 *  icon (never a letter). Falls back to the icon if the image fails to load. Used at
 *  the table, lobby, and chat. */
export function Avatar({ name, url, size = 34, ring, isBot }: { name: string; url?: string | null; size?: number; ring?: boolean; isBot?: boolean }) {
  const [failed, setFailed] = useState(false);
  if (url && !failed) {
    return (
      <img
        src={url}
        alt=""
        onError={() => setFailed(true)}
        style={{ width: size, height: size, borderRadius: 99, flex: "none", border: ring ? "2px solid var(--f-elevated)" : undefined, objectFit: "cover", background: "var(--f-avatar-bg)" }}
      />
    );
  }
  // Bots get a fun emoji persona; humans get the gradient + silhouette.
  return <PlaceholderAvatar name={name} size={size} ring={ring} emoji={isBot ? botEmojiFor(name) : undefined} />;
}

/** Signed money for a net result (+$60 / −$30). Values are cents. */
const signedUsd = (cents: number): string => (cents > 0 ? "+" : cents < 0 ? "−" : "") + usd(Math.abs(cents));

/** The player's last finished session, remembered locally for the lobby footer. */
interface LastSession {
  net: number; // cents, signed
  when: string; // short human date, e.g. "Sat"
}
function loadLastSession(): LastSession | null {
  try {
    const raw = localStorage.getItem("felt.lastSession");
    return raw ? (JSON.parse(raw) as LastSession) : null;
  } catch {
    return null;
  }
}
export function saveLastSession(net: number): void {
  const when = new Date().toLocaleDateString(undefined, { weekday: "short" });
  try {
    localStorage.setItem("felt.lastSession", JSON.stringify({ net, when }));
  } catch {
    /* private mode / quota — the footer just stays empty */
  }
}

/** Overlapping avatar stack of the seated players (photo or initials). */
function Avatars({ players, size = 34 }: { players: { name: string; avatarUrl: string | null }[]; size?: number }) {
  if (players.length === 0) return null;
  const shown = players.slice(0, 5);
  const extra = players.length - shown.length;
  return (
    <div style={{ display: "flex" }}>
      {shown.map((p, i) => (
        <div key={i} style={{ marginLeft: i ? -9 : 0 }}>
          <Avatar name={p.name} url={p.avatarUrl} size={size} ring />
        </div>
      ))}
      {extra > 0 && (
        <div style={{ marginLeft: -9, width: size, height: size, borderRadius: 99, background: "var(--f-avatar-bg)", color: "var(--f-avatar-ink)", display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 700, fontSize: size * 0.38, border: "2px solid var(--f-elevated)" }}>
          +{extra}
        </div>
      )}
    </div>
  );
}

/** The lobby footer: your last finished session's result (kept locally), tapping
 *  through to the full history of every table's settle-up. */
function LastSessionCard({ onHistory }: { onHistory: () => void }) {
  const last = loadLastSession();
  return (
    <motion.button
      whileTap={tap}
      onClick={onHistory}
      style={{ marginTop: 4, width: "100%", textAlign: "left", cursor: "pointer", fontFamily: "inherit", background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 16, padding: "14px 16px", display: "flex", alignItems: "center", justifyContent: "space-between" }}
    >
      <div>
        <div style={{ fontSize: 11, color: "var(--f-faint)", fontWeight: 700, letterSpacing: 0.6 }}>SESSION HISTORY</div>
        <div style={{ fontSize: 13, color: "var(--f-muted)", marginTop: 3 }}>{last ? `Last: ${last.when} · settled up` : "See every table's settle-up"}</div>
      </div>
      <div style={{ textAlign: "right" }}>
        {last && <div style={{ fontFamily: "var(--f-num-font)", fontSize: 18, fontWeight: 700, color: last.net >= 0 ? "var(--f-up)" : "var(--f-down)" }}>{signedUsd(last.net)}</div>}
        <div style={{ fontSize: 11, color: "var(--f-faint)" }}>View all →</div>
      </div>
    </motion.button>
  );
}

/**
 * The lobby: every live table on the server as a "LIVE NOW" card, plus starting
 * a new one and your last-session result. Each card is the join surface — take a
 * seat (→ buy-in) or watch instead — with the ⋮ menu for invite links / delete.
 */
export function Home({ desktop = false, onCreate, onHistory }: { desktop?: boolean; onCreate: () => void; onHistory: () => void }) {
  const lobby = useStore((s) => s.lobby);
  return (
    <div style={{ flex: 1, position: "relative", zIndex: 2, overflowY: "auto", padding: desktop ? "10px 24px 34px" : "10px 20px 28px" }}>
      <div style={{ maxWidth: desktop ? 760 : 620, margin: "0 auto", display: "flex", flexDirection: "column", gap: 18 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1.4, color: "var(--f-faint)" }}>LIVE NOW</div>
          <div style={{ fontSize: 12, color: "var(--f-muted)" }}>{lobby === null ? "Loading…" : `${lobby.length} ${lobby.length === 1 ? "table" : "tables"}`}</div>
        </div>

        <motion.div variants={staggerV} initial="initial" animate="animate" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <AnimatePresence mode="popLayout">
            {lobby !== null && lobby.length === 0 && (
              <motion.div key="empty" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} style={{ textAlign: "center", color: "var(--f-faint)", fontSize: 14, padding: "36px 0 20px" }}>
                No live tables yet — start one below.
              </motion.div>
            )}
            {(lobby ?? []).map((t) => (
              <TableCard key={t.id} t={t} />
            ))}
          </AnimatePresence>
        </motion.div>

        <LobbyPresence />

        <div style={{ height: 1, background: "var(--f-surface-border)" }} />

        <motion.button
          whileTap={tap}
          onClick={onCreate}
          style={{ width: "100%", padding: "15px 0", borderRadius: 14, border: "1px dashed var(--f-surface-border)", cursor: "pointer", fontFamily: "inherit", fontSize: 14, fontWeight: 600, background: "transparent", color: "var(--f-ink)" }}
        >
          ＋&nbsp;&nbsp;Start a new table
        </motion.button>

        <LastSessionCard onHistory={onHistory} />
      </div>
    </div>
  );
}

/** The lobby-side presence roster: who ELSE is standing in the lobby right now
 *  (server excludes you). Hidden when you're the only one here. Mirrors the table's
 *  "N watching" chip — one glance tells you where everyone is. */
function LobbyPresence() {
  const people = useStore((s) => s.lobbyPeople);
  if (people.length === 0) return null;
  return (
    <motion.div initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={soft} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1.4, color: "var(--f-faint)" }}>IN THE LOBBY</div>
        <div style={{ fontSize: 12, color: "var(--f-muted)" }}>{people.length} {people.length === 1 ? "other" : "others"}</div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <Avatars players={people} size={30} />
        <div style={{ fontSize: 12.5, color: "var(--f-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{people.map((p) => p.name).join(", ")}</div>
      </div>
    </motion.div>
  );
}

/**
 * The per-table "⋮" options menu in the lobby: copy an invite link (opens straight
 * into the table for a friend) and — for the owner — delete the table. A fixed
 * backdrop closes it on an outside tap; delete is a two-tap confirm inside the menu.
 */
function TableMenu({ t }: { t: LobbyTableView }) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  // The menu is position:fixed (anchored to the button's rect) so it escapes the
  // lobby's overflow:auto scroll clip; it flips upward when a bottom row lacks room.
  const [pos, setPos] = useState<{ right: number; top?: number; bottom?: number }>({ right: 0, top: 0 });
  const [confirmDel, setConfirmDel] = useState(false);
  const [copied, setCopied] = useState(false);
  const [manualUrl, setManualUrl] = useState<string | null>(null);

  const toggle = () => {
    if (open) return setOpen(false);
    const r = btnRef.current?.getBoundingClientRect();
    if (r) {
      const right = Math.max(8, window.innerWidth - r.right);
      setPos(window.innerHeight - r.bottom < 140 ? { right, bottom: window.innerHeight - r.top + 6 } : { right, top: r.bottom + 6 });
    }
    setConfirmDel(false);
    setCopied(false);
    setManualUrl(null);
    setOpen(true);
  };

  const invite = () => {
    const url = `${location.origin}/?t=${t.id}`;
    const ok = () => {
      setCopied(true);
      setTimeout(() => setOpen(false), 1100);
    };
    // Only claim success when the clipboard actually took it; otherwise (insecure
    // context / rejection) show the link so it can be copied by hand.
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(url).then(ok, () => setManualUrl(url));
    else setManualUrl(url);
  };

  const item: React.CSSProperties = { display: "flex", alignItems: "center", width: "100%", textAlign: "left", padding: "12px 15px", background: "transparent", border: "none", fontSize: 13, fontWeight: 600, cursor: "pointer", whiteSpace: "nowrap" };

  return (
    <div style={{ flex: "none", display: "flex" }}>
      <motion.button
        ref={btnRef}
        whileTap={tap}
        aria-label="Table options"
        onClick={toggle}
        style={{ width: 44, alignSelf: "stretch", borderRadius: 14, background: open ? "var(--f-acting-bg)" : "var(--f-surface)", border: open ? "var(--f-acting-border)" : "1px solid var(--f-surface-border)", color: "var(--f-muted)", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20, fontWeight: 700, lineHeight: 1 }}
      >
        ⋮
      </motion.button>
      <AnimatePresence>
        {open && (
          <>
            <div onClick={() => setOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 40 }} />
            <motion.div
              initial={{ opacity: 0, y: -6, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -6, scale: 0.96 }}
              transition={quick}
              style={{ position: "fixed", right: pos.right, top: pos.top, bottom: pos.bottom, zIndex: 41, minWidth: 210, maxWidth: "calc(100vw - 16px)", background: "var(--f-elevated)", border: "1px solid var(--f-surface-border)", borderRadius: 12, overflow: "hidden", boxShadow: "0 14px 36px rgba(0,0,0,.4)" }}
            >
              {manualUrl ? (
                <div style={{ padding: "12px 15px", fontSize: 12 }}>
                  <div style={{ color: "var(--f-muted)", marginBottom: 6 }}>Copy this invite link:</div>
                  <div style={{ userSelect: "all", wordBreak: "break-all", fontFamily: "var(--f-num-font)", color: "var(--f-ink)" }}>{manualUrl}</div>
                </div>
              ) : (
                <>
                  <motion.button whileTap={tap} onClick={invite} style={{ ...item, color: copied ? "var(--f-accent)" : "var(--f-ink)" }}>
                    {copied ? "Invite link copied ✓" : "Invite a friend"}
                  </motion.button>
                  {t.isHost && (
                    <motion.button
                      whileTap={tap}
                      onClick={() => (confirmDel ? deleteTable(t.id) : setConfirmDel(true))}
                      style={{ ...item, color: "#e2726b", borderTop: "1px solid var(--f-surface-border)" }}
                    >
                      {confirmDel ? "Tap again to delete" : "Delete table"}
                    </motion.button>
                  )}
                </>
              )}
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </div>
  );
}

/** One live table as a "LIVE NOW" card — the design's featured join surface. */
function TableCard({ t }: { t: LobbyTableView }) {
  const open = t.maxSeats - t.seated;
  const full = open <= 0;
  const pill =
    t.phase === "playing"
      ? { label: "LIVE", color: "var(--f-status)" }
      : t.phase === "complete"
        ? { label: "BETWEEN", color: "var(--f-muted)" }
        : { label: "OPEN", color: "var(--f-status)" };
  return (
    <motion.div layout variants={itemV} style={{ background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 20, padding: 20, display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 19, fontWeight: 800, letterSpacing: -0.3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.name}</div>
          <div style={{ fontSize: 12.5, color: "var(--f-muted)", marginTop: 3 }}>
            Blinds <span style={{ fontFamily: "var(--f-num-font)" }}>{usd(t.smallBlind)} / {usd(t.bigBlind)}</span> · Hand #{t.handNo}
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flex: "none" }}>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11, fontWeight: 700, color: pill.color, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", padding: "5px 10px", borderRadius: 999 }}>
            <span style={{ width: 7, height: 7, borderRadius: 999, background: pill.color }} />
            {pill.label}
          </div>
          <TableMenu t={t} />
        </div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <Avatars players={t.players} />
        <div style={{ fontSize: 12.5, color: "var(--f-muted)" }}>
          {t.seated} playing · <span style={{ color: "var(--f-ink)", fontWeight: 600 }}>{full ? "table full" : `${open} seat${open === 1 ? "" : "s"} open`}</span>
        </div>
      </div>
      <PrimaryBtn label={full ? "Watch this table →" : "Take a seat →"} onClick={() => joinTable(t.id, full)} />
      {!full && (
        <motion.button whileTap={tap} onClick={() => joinTable(t.id, true)} style={{ width: "100%", padding: 0, border: "none", background: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 13, fontWeight: 600, color: "var(--f-muted)" }}>
          Watch instead
        </motion.button>
      )}
    </motion.div>
  );
}

/** A pill chip for the blinds presets — accent-filled when it's the picked one. */
function ChipButton({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <motion.button whileTap={tap} onClick={onClick} style={{ padding: "9px 13px", borderRadius: 11, cursor: "pointer", fontFamily: "inherit", fontSize: 13, fontWeight: 700, border: active ? "1px solid transparent" : "1px solid var(--f-surface-border)", background: active ? "var(--f-accent)" : "transparent", color: active ? "var(--f-accent-ink)" : "var(--f-ink)", whiteSpace: "nowrap" }}>
      {label}
    </motion.button>
  );
}

/** A numeric chip (max-seats picker) that flexes to share a row equally. */
function SeatChip({ n, active, onClick }: { n: number; active: boolean; onClick: () => void }) {
  return (
    <motion.button whileTap={tap} onClick={onClick} style={{ flex: 1, padding: "10px 0", borderRadius: 10, cursor: "pointer", fontFamily: "var(--f-num-font)", fontSize: 14, fontWeight: 700, border: active ? "1px solid transparent" : "1px solid var(--f-surface-border)", background: active ? "var(--f-accent)" : "transparent", color: active ? "var(--f-accent-ink)" : "var(--f-ink)" }}>
      {n}
    </motion.button>
  );
}

/** A small square −/＋ button for the buy-in steppers. */
function StepBtn({ dir, onClick }: { dir: 1 | -1; onClick: () => void }) {
  return (
    <motion.button whileTap={tap} onClick={onClick} aria-label={dir > 0 ? "Increase" : "Decrease"} style={{ width: 34, height: 34, flex: "none", borderRadius: 10, border: "1px solid var(--f-surface-border)", background: "var(--f-bg)", color: "var(--f-ink)", fontSize: 19, cursor: "pointer", lineHeight: 1 }}>
      {dir > 0 ? "＋" : "−"}
    </motion.button>
  );
}

/** A buy-in bound as a stepper card: −/＋ around the dollar value + BB depth. */
function BuyStepper({ label, cents, sub, onDown, onUp }: { label: string; cents: number; sub: string; onDown: () => void; onUp: () => void }) {
  return (
    <div style={{ flex: 1, minWidth: 0, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 14, padding: "12px 13px" }}>
      <div style={{ fontSize: 11, color: "var(--f-faint)", fontWeight: 600, marginBottom: 8 }}>{label}</div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <StepBtn dir={-1} onClick={onDown} />
        <div style={{ textAlign: "center", minWidth: 0 }}>
          <div style={{ fontSize: 18, fontWeight: 800, fontFamily: "var(--f-num-font)", color: "var(--f-ink)", lineHeight: 1 }}>{usd(cents)}</div>
          <div style={{ fontSize: 10.5, color: "var(--f-faint)", marginTop: 3 }}>{sub}</div>
        </div>
        <StepBtn dir={1} onClick={onUp} />
      </div>
    </div>
  );
}

/** An uppercase field label with an optional right-aligned readout. */
function FieldLabel({ children, right }: { children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: 9, gap: 10 }}>
      <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.5, color: "var(--f-faint)", textTransform: "uppercase" }}>{children}</span>
      {right}
    </div>
  );
}

/**
 * The "New table" screen: pick a name, blinds (preset chips), max seats, and a
 * buy-in range (stepper cards showing BB depth), optionally seating bots. On
 * desktop a live Preview card sits alongside; on mobile it's a single column.
 * Money is in CENTS ($1 = 100). Defaults: $1/$2 blinds, 20–100 BB buy-in.
 */
// A realistic table personality mix for one-tap "fill with bots" — mostly solid
// regs, seasoned with a rock, a station, a maniac, and a wildcard.
const FILL_CYCLE: BotStyle[] = ["balanced", "nit", "station", "aggressive", "balanced", "random", "nit", "station"];
const botAssortment = (n: number): BotStyle[] =>
  Array.from({ length: Math.max(0, n) }, (_, i) => FILL_CYCLE[i % FILL_CYCLE.length]!);

export function CreateForm({ desktop = false, onDone }: { desktop?: boolean; onDone: () => void }) {
  const [name, setName] = useState("");
  const [sb, setSb] = useState(100);
  const [bb, setBb] = useState(200);
  const [seats, setSeats] = useState(6);
  const [minBuy, setMinBuy] = useState(4000);
  const [maxBuy, setMaxBuy] = useState(20000);
  const [bots, setBots] = useState<BotStyle[]>([]);
  const [straddleOn, setStraddleOn] = useState(false);
  const [ritOn, setRitOn] = useState(false);
  const [bombEvery, setBombEvery] = useState(0); // 0 = only when the host triggers one
  const maxBots = Math.max(0, seats - 1); // always leave a seat for the creator
  const buyStep = Math.max(bb, 1000); // step by a big blind, but never finer than $10

  const err = !name.trim()
    ? "Give your table a name"
    : bb < sb
      ? "Big blind must be ≥ small blind"
      : maxBuy < minBuy
        ? "Max buy-in must be ≥ min buy-in"
        : minBuy < bb
          ? "Min buy-in must cover the big blind"
          : null;

  const submit = () => {
    if (err) return;
    const seated = bots.slice(0, maxBots);
    createTable({
      name: name.trim(),
      smallBlind: sb,
      bigBlind: bb,
      maxSeats: seats,
      minBuyIn: minBuy,
      maxBuyIn: maxBuy,
      bots: seated.length ? seated : undefined,
      straddle: straddleOn,
      runItTwice: ritOn,
      bombPotEvery: bombEvery,
    });
    onDone();
  };

  // Blinds presets in cents. Picking one rescales the buy-in range to keep the
  // same BB depth, so switching stakes never lands you on a min-below-blind error.
  const STAKES: [number, number][] = [
    [5, 10], [10, 25], [25, 50], [50, 100], [100, 200], [250, 500], [500, 1000], [1000, 2000], [2500, 5000],
  ];
  const pickStake = (s: number, b: number) => {
    const minBB = Math.max(1, Math.round(minBuy / bb));
    const maxBB = Math.max(minBB, Math.round(maxBuy / bb));
    setSb(s);
    setBb(b);
    setMinBuy(minBB * b);
    setMaxBuy(maxBB * b);
  };
  const pickSeats = (n: number) => {
    setSeats(n);
    setBots((b) => b.slice(0, Math.max(0, n - 1)));
  };

  const blindsStr = `${usd(sb)} / ${usd(bb)}`;
  const buyDepthStr = `${Math.round(minBuy / bb)}–${Math.round(maxBuy / bb)} BB deep`;

  const nameInput = (
    <input value={name} maxLength={40} placeholder="Friday Night" onChange={(e) => setName(e.target.value)} style={{ width: "100%", background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 12, color: "var(--f-ink)", padding: "13px 14px", fontSize: 15, fontFamily: "inherit", outline: "none" }} />
  );
  const stakeChips = (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
      {STAKES.map(([s, b]) => (
        <ChipButton key={`${s}-${b}`} label={`${usd(s)} / ${usd(b)}`} active={sb === s && bb === b} onClick={() => pickStake(s, b)} />
      ))}
    </div>
  );
  const seatChips = (
    <div style={{ display: "flex", gap: 6 }}>
      {[2, 3, 4, 5, 6, 7, 8, 9].map((n) => (
        <SeatChip key={n} n={n} active={seats === n} onClick={() => pickSeats(n)} />
      ))}
    </div>
  );
  const buyFields = (
    <>
      <BuyStepper label="Minimum" cents={minBuy} sub={`${Math.round(minBuy / bb)} BB`} onDown={() => setMinBuy(Math.max(bb, minBuy - buyStep))} onUp={() => setMinBuy(Math.min(maxBuy, minBuy + buyStep))} />
      <BuyStepper label="Maximum" cents={maxBuy} sub={`${Math.round(maxBuy / bb)} BB`} onDown={() => setMaxBuy(Math.max(minBuy, maxBuy - buyStep))} onUp={() => setMaxBuy(maxBuy + buyStep)} />
    </>
  );
  const botsLabel = (
    <>
      Bots <span style={{ fontWeight: 500, textTransform: "none", letterSpacing: 0 }}>· optional</span>
    </>
  );
  const botCount = (
    <span style={{ fontSize: 11, color: "var(--f-muted)", fontFamily: "var(--f-num-font)" }}>{Math.min(bots.length, maxBots)} / {maxBots}</span>
  );
  const full = bots.length >= maxBots;
  const botAdders = (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 7 }}>
      <motion.button key="fill" type="button" whileTap={full ? undefined : tap} disabled={full} onClick={() => setBots((b) => [...b, ...botAssortment(maxBots - b.length)])} title="Fill every seat with an assorted mix of bots" style={{ padding: "8px 12px", borderRadius: 10, background: "var(--f-accent)", border: "1px solid var(--f-accent)", color: "var(--f-accent-ink)", fontSize: 12.5, fontWeight: 700, cursor: full ? "default" : "pointer", opacity: full ? 0.35 : 1, fontFamily: "inherit" }}>
        ✨ Fill table
      </motion.button>
      {BOT_STYLE_META.map((m) => (
        <motion.button key={m.id} type="button" whileTap={full ? undefined : tap} disabled={full} onClick={() => setBots((b) => [...b, m.id])} title={m.blurb} style={{ padding: "8px 12px", borderRadius: 10, background: "transparent", border: "1px solid var(--f-surface-border)", color: "var(--f-ink)", fontSize: 12.5, fontWeight: 600, cursor: full ? "default" : "pointer", opacity: full ? 0.35 : 1, fontFamily: "inherit" }}>
          + {m.label}
        </motion.button>
      ))}
      {bots.length > 0 && (
        <motion.button key="clear" type="button" whileTap={tap} onClick={() => setBots([])} style={{ padding: "8px 12px", borderRadius: 10, background: "transparent", border: "1px solid var(--f-surface-border)", color: "var(--f-muted)", fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
          Clear
        </motion.button>
      )}
    </div>
  );
  const seatedBots =
    bots.length > 0 ? (
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
        {bots.map((id, i) => {
          const m = BOT_STYLE_META.find((x) => x.id === id)!;
          return (
            <motion.button key={i} layout type="button" whileTap={tap} onClick={() => setBots((b) => b.filter((_, j) => j !== i))} style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 10px", borderRadius: 99, background: "var(--f-acting-bg)", border: "var(--f-acting-border)", color: "var(--f-ink)", fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
              {m.label} <span style={{ color: "var(--f-muted)", fontSize: 15, lineHeight: 1 }}>×</span>
            </motion.button>
          );
        })}
      </div>
    ) : (
      <div style={{ fontSize: 12, color: "var(--f-faint)", marginTop: 10 }}>No bots — invite friends to fill the seats.</div>
    );

  const featureFields = (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <ToggleRow title="Straddles" sub="Let players post a UTG straddle (a voluntary 2× big blind before the deal)." on={straddleOn} onToggle={() => setStraddleOn((v) => !v)} />
      <ToggleRow title="Run it twice" sub="Offer to deal the board twice when players are all-in with cards to come." on={ritOn} onToggle={() => setRitOn((v) => !v)} />
      <SegRow
        title="Bomb pots"
        sub="Auto-run a bomb pot (everyone antes, straight to the flop) on a cadence. Off = only when the host triggers one."
        options={[
          { value: 0, label: "Off" },
          { value: 5, label: "Every 5" },
          { value: 10, label: "Every 10" },
        ]}
        value={bombEvery}
        onPick={(v) => setBombEvery(v)}
      />
    </div>
  );

  // Desktop: two columns — inputs on the left, live preview + bots on the right.
  if (desktop) {
    return (
      <div style={{ flex: 1, position: "relative", zIndex: 2, overflowY: "auto", padding: "16px 32px 26px" }}>
        <div style={{ maxWidth: 920, margin: "0 auto" }}>
          <div style={{ margin: "4px 0 22px" }}>
            <div style={{ fontSize: 27, fontWeight: 800, letterSpacing: -0.6, fontFamily: "var(--f-brand-font)", fontStyle: "var(--f-brand-style)", color: "var(--f-brand-color)" }}>New table</div>
            <div style={{ fontSize: 13, color: "var(--f-muted)", marginTop: 3 }}>Set the stakes and seats for your home game.</div>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1.25fr .95fr", gap: 26, alignItems: "start" }}>
            <div style={{ display: "flex", flexDirection: "column", gap: 22 }}>
              <div>
                <FieldLabel>Table name</FieldLabel>
                {nameInput}
              </div>
              <div>
                <FieldLabel right={<span style={{ fontSize: 13, fontWeight: 700, fontFamily: "var(--f-num-font)", color: "var(--f-accent)" }}>{blindsStr}</span>}>Blinds</FieldLabel>
                {stakeChips}
              </div>
              <div>
                <FieldLabel>Max seats</FieldLabel>
                {seatChips}
              </div>
              <div>
                <FieldLabel right={<span style={{ fontSize: 12, color: "var(--f-muted)", fontFamily: "var(--f-num-font)" }}>{buyDepthStr}</span>}>Buy-in range</FieldLabel>
                <div style={{ display: "flex", gap: 12 }}>{buyFields}</div>
              </div>
              <div>
                <FieldLabel>Action features</FieldLabel>
                {featureFields}
              </div>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
              <div style={{ background: "var(--f-elevated)", border: "1px solid var(--f-surface-border)", borderRadius: 18, padding: 17 }}>
                <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 0.6, color: "var(--f-faint)", marginBottom: 8, textTransform: "uppercase" }}>Preview</div>
                <div style={{ fontSize: 20, fontWeight: 800, letterSpacing: -0.3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name.trim() || "Untitled table"}</div>
                <div style={{ fontSize: 12.5, color: "var(--f-muted)", marginTop: 4 }}>
                  Blinds <span style={{ fontFamily: "var(--f-num-font)" }}>{blindsStr}</span> · {seats} seats
                </div>
                <div style={{ display: "flex", gap: 22, marginTop: 16 }}>
                  <div>
                    <div style={{ fontSize: 10, color: "var(--f-faint)", textTransform: "uppercase", letterSpacing: 0.5 }}>Buy-in</div>
                    <div style={{ fontSize: 15, fontWeight: 700, fontFamily: "var(--f-num-font)", marginTop: 3 }}>{usd(minBuy)} – {usd(maxBuy)}</div>
                  </div>
                  <div>
                    <div style={{ fontSize: 10, color: "var(--f-faint)", textTransform: "uppercase", letterSpacing: 0.5 }}>Depth</div>
                    <div style={{ fontSize: 15, fontWeight: 700, fontFamily: "var(--f-num-font)", marginTop: 3 }}>{Math.round(minBuy / bb)}–{Math.round(maxBuy / bb)} BB</div>
                  </div>
                </div>
              </div>
              <div>
                <FieldLabel right={botCount}>{botsLabel}</FieldLabel>
                {botAdders}
                {seatedBots}
              </div>
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 14, justifyContent: "flex-end", marginTop: 26 }}>
            {err && <span style={{ fontSize: 12.5, color: "var(--f-danger)", fontWeight: 600, marginRight: "auto" }}>{err}</span>}
            <motion.button whileTap={tap} onClick={onDone} style={{ padding: "13px 22px", borderRadius: 13, background: "transparent", border: "1px solid var(--f-surface-border)", color: "var(--f-muted)", fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>Cancel</motion.button>
            <motion.button whileTap={err ? undefined : tap} disabled={!!err} onClick={submit} style={{ padding: "13px 30px", borderRadius: 13, background: "var(--f-primary)", border: "none", color: "var(--f-primary-ink)", fontSize: 15, fontWeight: 800, cursor: err ? "default" : "pointer", fontFamily: "inherit", boxShadow: "var(--f-primary-shadow)", opacity: err ? 0.5 : 1 }}>Create table</motion.button>
          </div>
        </div>
      </div>
    );
  }

  // Mobile: a single scrolling column; the top-bar back arrow cancels.
  return (
    <div style={{ flex: 1, position: "relative", zIndex: 2, overflowY: "auto", padding: "8px 18px calc(24px + env(safe-area-inset-bottom))", display: "flex", flexDirection: "column", gap: 20 }}>
      <div>
        <div style={{ fontSize: 23, fontWeight: 800, letterSpacing: -0.5, fontFamily: "var(--f-brand-font)", fontStyle: "var(--f-brand-style)", color: "var(--f-brand-color)" }}>New table</div>
        <div style={{ fontSize: 12.5, color: "var(--f-muted)", marginTop: 3 }}>Set the stakes for your home game.</div>
      </div>
      <div>
        <FieldLabel>Table name</FieldLabel>
        {nameInput}
      </div>
      <div>
        <FieldLabel right={<span style={{ fontSize: 13, fontWeight: 700, fontFamily: "var(--f-num-font)", color: "var(--f-accent)" }}>{blindsStr}</span>}>Blinds</FieldLabel>
        {stakeChips}
      </div>
      <div>
        <FieldLabel>Max seats</FieldLabel>
        {seatChips}
      </div>
      <div>
        <FieldLabel right={<span style={{ fontSize: 12, color: "var(--f-muted)", fontFamily: "var(--f-num-font)" }}>{buyDepthStr}</span>}>Buy-in range</FieldLabel>
        <div style={{ display: "flex", gap: 10 }}>{buyFields}</div>
      </div>
      <div>
        <FieldLabel>Action features</FieldLabel>
        {featureFields}
      </div>
      <div>
        <FieldLabel right={botCount}>{botsLabel}</FieldLabel>
        {botAdders}
        {seatedBots}
      </div>
      {err && <div style={{ fontSize: 12.5, color: "var(--f-danger)", fontWeight: 600 }}>{err}</div>}
      <motion.button whileTap={err ? undefined : tap} disabled={!!err} onClick={submit} style={{ marginTop: 4, width: "100%", padding: "16px 0", borderRadius: 14, background: "var(--f-primary)", border: "none", color: "var(--f-primary-ink)", fontSize: 15, fontWeight: 800, cursor: err ? "default" : "pointer", fontFamily: "inherit", boxShadow: "var(--f-primary-shadow)", opacity: err ? 0.5 : 1 }}>Create table</motion.button>
    </div>
  );
}

// ---------------- settings / theme picker ----------------

/** Your profile: avatar (tap to replace) + email card, and the unique-username
 *  editor. Shared verbatim by the desktop Profile tab and the mobile section;
 *  sign-out lives in `SignOutButton` so each layout can place it differently. */
function ProfileSection() {
  const me = useStore((s) => s.me);
  const [username, setUsername] = useState(me?.username ?? "");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  if (!me) return null;

  const dirty = username.trim() !== (me.username ?? "") && username.trim().length >= 3;

  const saveUsername = async () => {
    if (!dirty || busy) return;
    setBusy(true);
    setMsg(null);
    const r = await claimUsername(username.trim());
    setBusy(false);
    if (r.ok) {
      useStore.setState({ me: r.me });
      setUsername(r.me.username ?? "");
      setMsg({ ok: true, text: "Username updated" });
    } else setMsg({ ok: false, text: r.error });
  };

  const onPickFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ""; // allow re-picking the same file
    if (!file) return;
    setBusy(true);
    setMsg(null);
    const r = await uploadAvatar(file);
    setBusy(false);
    if (r.ok) {
      useStore.setState({ me: { ...me, avatarUrl: r.avatarUrl } });
      setMsg({ ok: true, text: "Photo updated" });
    } else setMsg({ ok: false, text: r.error });
  };

  const input: React.CSSProperties = { flex: 1, minWidth: 0, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 11, color: "var(--f-ink)", padding: "12px 13px", fontSize: 14, outline: "none" };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 15, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 16, padding: 15 }}>
        <button onClick={() => fileRef.current?.click()} title="Change photo" style={{ padding: 0, border: "none", background: "none", cursor: "pointer", position: "relative", lineHeight: 0, flex: "none" }}>
          <Avatar name={me.username ?? me.email} url={me.avatarUrl} size={56} ring />
          <span style={{ position: "absolute", right: -2, bottom: -2, width: 20, height: 20, borderRadius: 99, background: "var(--f-accent)", color: "var(--f-accent-ink)", fontSize: 11, display: "flex", alignItems: "center", justifyContent: "center", border: "2px solid var(--f-elevated)" }}>✎</span>
        </button>
        <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" onChange={onPickFile} style={{ display: "none" }} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: "var(--f-ink)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{me.email}</div>
          <div style={{ fontSize: 11, color: "var(--f-faint)", marginTop: 2 }}>Tap your photo to change it</div>
        </div>
      </div>
      <div>
        <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.5, color: "var(--f-faint)", marginBottom: 8, textTransform: "uppercase" }}>Username</div>
        <div style={{ display: "flex", gap: 9 }}>
          <input value={username} maxLength={20} placeholder="username" onChange={(e) => setUsername(e.target.value)} style={input} />
          <motion.button whileTap={dirty ? tap : undefined} disabled={!dirty || busy} onClick={saveUsername} style={{ padding: "0 20px", borderRadius: 11, border: "none", background: dirty ? "var(--f-primary)" : "var(--f-surface)", color: dirty ? "var(--f-primary-ink)" : "var(--f-faint)", fontSize: 14, fontWeight: 700, cursor: dirty ? "pointer" : "default" }}>
            Save
          </motion.button>
        </div>
        {msg && <div style={{ fontSize: 12, marginTop: 8, color: msg.ok ? "var(--f-status)" : "#e2726b" }}>{msg.text}</div>}
      </div>
    </div>
  );
}

function SignOutButton() {
  const doLogout = async () => {
    await logout();
    location.href = "/";
  };
  return (
    <button onClick={doLogout} style={{ width: "100%", padding: 13, borderRadius: 12, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", color: "var(--f-muted)", fontSize: 13.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
      Sign out
    </button>
  );
}

/** A small uppercase section label — the mobile Settings section headers. */
function SectionLabel({ children }: { children: React.ReactNode }) {
  return <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.5, color: "var(--f-faint)", marginTop: 4, textTransform: "uppercase" }}>{children}</div>;
}

/** A left-nav item for the desktop Settings tabs (Profile / Table / Appearance). */
function NavBtn({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <motion.button whileTap={tap} onClick={onClick} style={{ display: "flex", alignItems: "center", width: "100%", padding: "11px 14px", borderRadius: 12, cursor: "pointer", fontFamily: "inherit", fontSize: 14, fontWeight: 600, textAlign: "left", border: `1px solid ${active ? "var(--f-surface-border)" : "transparent"}`, background: active ? "var(--f-surface)" : "transparent", color: active ? "var(--f-ink)" : "var(--f-muted)" }}>
      {label}
    </motion.button>
  );
}

/** The pill switch as a plain div (no handler) — safe to nest inside a `ToggleRow`
 *  button, where the whole row is the hit target. */
function SwitchVisual({ on }: { on: boolean }) {
  return (
    <div style={{ width: 44, height: 26, borderRadius: 999, background: on ? "var(--f-accent)" : "var(--f-surface-border)", position: "relative", flex: "none", transition: "background .18s ease" }}>
      <motion.div animate={{ x: on ? 18 : 0 }} transition={snappy} style={{ position: "absolute", top: 3, left: 3, width: 20, height: 20, borderRadius: 999, background: "#fff", boxShadow: "0 1px 3px rgba(0,0,0,.35)" }} />
    </div>
  );
}

/** A full-width labeled switch row: title + sub on the left, the pill on the
 *  right; the entire row is one tap target (host session toggles). */
function ToggleRow({ title, sub, on, onToggle }: { title: string; sub: string; on: boolean; onToggle: () => void }) {
  return (
    <motion.button whileTap={tap} onClick={onToggle} style={{ display: "flex", alignItems: "center", gap: 14, width: "100%", padding: 15, borderRadius: 16, textAlign: "left", cursor: "pointer", background: on ? "var(--f-acting-bg)" : "var(--f-surface)", border: on ? "var(--f-acting-border)" : "1px solid var(--f-surface-border)", fontFamily: "inherit" }}>
      <div style={{ flex: 1 }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: on ? "var(--f-accent)" : "var(--f-ink)" }}>{title}</div>
        <div style={{ fontSize: 11.5, color: "var(--f-muted)", marginTop: 2, lineHeight: 1.35 }}>{sub}</div>
      </div>
      <SwitchVisual on={on} />
    </motion.button>
  );
}

/** A labeled row with a segmented control instead of a switch — title + sub, then
 *  a track of equal-width preset pills (e.g. the turn clock). Sibling to ToggleRow. */
function SegRow<T extends string | number>({ title, sub, options, value, onPick }: { title: string; sub: string; options: { value: T; label: string }[]; value: T; onPick: (v: T) => void }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, width: "100%", padding: 15, borderRadius: 16, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)" }}>
      <div>
        <div style={{ fontSize: 14, fontWeight: 700, color: "var(--f-ink)" }}>{title}</div>
        <div style={{ fontSize: 11.5, color: "var(--f-muted)", marginTop: 2, lineHeight: 1.35 }}>{sub}</div>
      </div>
      <div style={{ display: "flex", gap: 5, background: "var(--f-elevated)", borderRadius: 12, padding: 4 }}>
        {options.map((o) => {
          const active = o.value === value;
          return (
            <motion.button
              key={String(o.value)}
              whileTap={tap}
              onClick={() => onPick(o.value)}
              aria-pressed={active}
              style={{ flex: 1, padding: "9px 0", borderRadius: 9, border: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 13, fontWeight: 700, background: active ? "var(--f-accent)" : "transparent", color: active ? "var(--f-accent-ink)" : "var(--f-muted)", transition: "background .16s ease, color .16s ease" }}
            >
              {o.label}
            </motion.button>
          );
        })}
      </div>
    </div>
  );
}

/** Host-selectable base turn clock (seconds). 60s is the default; the time bank
 *  stacks on top of whichever is chosen. */
const TURN_CLOCKS = [15, 30, 45, 60];

/** Per-theme mini preview (background + accent ring) for the Appearance cards. */
const THEME_PREVIEW: Record<ThemeId, { bg: string; ring: string }> = {
  neon: { bg: "radial-gradient(120% 90% at 50% 0%,#0d1a22,#05060a)", ring: "#22d3ee" },
  luxe: { bg: "radial-gradient(120% 90% at 50% 20%,#15543f,#061a12)", ring: "#e6c667" },
  clean: { bg: "#f3f3f0", ring: "#4f46e5" },
  claret: { bg: "radial-gradient(120% 90% at 50% 20%,#4a1420,#12060a)", ring: "#c68a3f" },
  dusk: { bg: "radial-gradient(120% 90% at 50% 8%,#3a1546,#0c0716)", ring: "#ff8a4c" },
  terminal: { bg: "radial-gradient(120% 90% at 50% 0%,#04140a,#000000)", ring: "#34e78c" },
  sandstone: { bg: "#f4ecdb", ring: "#c1663a" },
  marin: { bg: "url('/marin/field.jpeg') center/cover, radial-gradient(120% 90% at 50% 4%,#4a123a,#12040e)", ring: "#ff5fa2" },
};

/** One theme as a preview card (swatch + name + check) for the Appearance grid. */
function ThemeCard({ id, active, onPick }: { id: ThemeId; active: boolean; onPick: () => void }) {
  const p = THEME_PREVIEW[id];
  return (
    <motion.button whileTap={tap} whileHover={{ scale: 1.01 }} onClick={onPick} style={{ flex: "1 1 150px", minWidth: 150, display: "flex", flexDirection: "column", gap: 11, padding: 13, borderRadius: 16, background: "var(--f-surface)", border: active ? "1px solid var(--f-accent)" : "1px solid var(--f-surface-border)", cursor: "pointer", textAlign: "left", fontFamily: "inherit" }}>
      <div style={{ height: 54, borderRadius: 11, background: p.bg, border: `1px solid ${p.ring}66` }} />
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 13.5, fontWeight: 700, color: "var(--f-ink)" }}>{THEMES[id].label}</div>
          <div style={{ fontSize: 11, color: "var(--f-muted)", marginTop: 2 }}>{THEMES[id].sub}</div>
        </div>
        <AnimatePresence>
          {active && (
            <motion.div key="check" initial={{ scale: 0, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0, opacity: 0 }} transition={snappy} style={{ width: 19, height: 19, flex: "none", borderRadius: 99, background: "var(--f-accent)", color: "var(--f-accent-ink)", fontSize: 11, fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center" }}>✓</motion.div>
          )}
        </AnimatePresence>
      </div>
    </motion.button>
  );
}

export function Settings({ current, onPick, layout, onPickLayout, view, desktop = false }: { current: ThemeId; onPick: (id: ThemeId) => void; layout: LayoutPref; onPickLayout: (v: LayoutPref) => void; view?: TableView | null; desktop?: boolean }) {
  // "Table" tab only exists while seated at a table you host; if it's hidden the
  // tab state can still read "table" (host left / table closed), so fall back.
  const isHost = !!view?.isHost && !!view;
  const [tab, setTab] = useState<"profile" | "table" | "appearance">("profile");
  const effTab = tab === "table" && !isHost ? "profile" : tab;

  const themeGrid = (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
      {(Object.keys(THEMES) as ThemeId[]).map((id) => (
        <ThemeCard key={id} id={id} active={current === id} onPick={() => onPick(id)} />
      ))}
    </div>
  );

  // Standard = the full spatial table (the phone oval / the wide desktop stadium);
  // Simplified = the compact single-column view (opponents in a row, a boxed board,
  // your cards + a name pill). Applies live on every device.
  const layoutRow = (
    <SegRow
      title="Table layout"
      sub="Standard is the full poker table. Simplified is a clean, compact single-column view."
      options={[
        { value: "standard", label: "Standard" },
        { value: "simplified", label: "Simplified" },
      ]}
      value={layout}
      onPick={onPickLayout}
    />
  );

  // Session-level host toggles. "Ending" covers both the announced-last-hand and
  // already-ended states; tapping in either resumes play, so ending is never a
  // dead-end. Auto-deal reuses the host wiring the drawer already exposes.
  const tableToggles =
    isHost && view ? (
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <ToggleRow
          title={view.sessionEnded ? "Session ended" : view.lastCall ? "Last hand called" : "Call last hand"}
          sub={
            view.sessionEnded
              ? "That was the final hand. Tap to resume playing."
              : view.lastCall
                ? "The final hand is set. Tap to cancel and keep playing."
                : "End the session after the current (or next) hand."
          }
          on={view.lastCall || view.sessionEnded}
          onToggle={() => lastHand(!(view.lastCall || view.sessionEnded))}
        />
        <ToggleRow title="Auto-deal next hand" sub="Deal the next hand automatically once everyone is ready." on={view.autoDeal} onToggle={() => setAutoDeal(!view.autoDeal)} />
        <SegRow
          title="Turn clock"
          sub="How long each player has to act before their time bank kicks in — then they're auto-checked or folded. Takes effect next turn."
          options={TURN_CLOCKS.map((s) => ({ value: s, label: `${s}s` }))}
          value={view.actionSeconds}
          onPick={(s) => setActionTime(s)}
        />
        <ToggleRow title="Straddles" sub="Let players post a UTG straddle — a voluntary 2× big blind before the deal." on={view.straddleAllowed} onToggle={() => setStraddle(!view.straddleAllowed)} />
        <ToggleRow title="Run it twice" sub="When players are all-in with cards to come, offer to deal the remaining board twice." on={view.runItTwice} onToggle={() => setRunItTwice(!view.runItTwice)} />
        <SegRow
          title="Bomb pot — next hand"
          sub={
            view.bombArmed
              ? `Armed: the next hand is a bomb pot run ${view.bombArmed === "river" ? "to the river" : "to the flop"}.`
              : "Everyone antes, no preflop — deal straight to the flop. Pick a mode to run one next hand."
          }
          options={[
            { value: "flop", label: "To flop" },
            { value: "river", label: "To river" },
          ]}
          value={view.bombArmed ?? ""}
          onPick={(m) => bombNext(m as "flop" | "river")}
        />
      </div>
    ) : null;

  // Desktop: a left rail of tabs beside a single content panel.
  if (desktop) {
    return (
      <div style={{ flex: 1, position: "relative", zIndex: 2, overflowY: "auto", padding: "16px 32px 26px" }}>
        <div style={{ maxWidth: 880, margin: "0 auto" }}>
          <div style={{ fontSize: 27, fontWeight: 800, letterSpacing: -0.6, fontFamily: "var(--f-brand-font)", fontStyle: "var(--f-brand-style)", color: "var(--f-brand-color)" }}>Settings</div>
          <div style={{ display: "flex", gap: 30, marginTop: 22, alignItems: "flex-start" }}>
            <div style={{ width: 200, flex: "none", display: "flex", flexDirection: "column", gap: 6 }}>
              <NavBtn label="Profile" active={effTab === "profile"} onClick={() => setTab("profile")} />
              {isHost && <NavBtn label="Table" active={effTab === "table"} onClick={() => setTab("table")} />}
              <NavBtn label="Appearance" active={effTab === "appearance"} onClick={() => setTab("appearance")} />
            </div>
            <div style={{ flex: 1, maxWidth: 560, minWidth: 0 }}>
              {effTab === "profile" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                  <ProfileSection />
                  <SignOutButton />
                </div>
              )}
              {effTab === "table" && tableToggles && (
                <div>
                  <div style={{ fontSize: 12.5, color: "var(--f-muted)", marginBottom: 12 }}>Host-only controls for the table you own.</div>
                  {tableToggles}
                </div>
              )}
              {effTab === "appearance" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                  <div style={{ fontSize: 12.5, color: "var(--f-muted)", marginBottom: -2 }}>Pick the look of your table. Applies instantly.</div>
                  {layoutRow}
                  {themeGrid}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Mobile: every section stacked, closed by the top-bar back arrow.
  return (
    <div style={{ flex: 1, position: "relative", zIndex: 2, overflowY: "auto", padding: "8px 20px calc(24px + env(safe-area-inset-bottom))", display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ fontSize: 23, fontWeight: 800, letterSpacing: -0.5, fontFamily: "var(--f-brand-font)", fontStyle: "var(--f-brand-style)", color: "var(--f-brand-color)" }}>Settings</div>
      <SectionLabel>Profile</SectionLabel>
      <ProfileSection />
      {tableToggles && (
        <>
          <SectionLabel>Table</SectionLabel>
          {tableToggles}
        </>
      )}
      <SectionLabel>Appearance</SectionLabel>
      {layoutRow}
      {themeGrid}
      <div style={{ marginTop: 6 }}>
        <SignOutButton />
      </div>
    </div>
  );
}

// ---------------- session duration ----------------

/** "2h 14m" / "14m" from a millisecond span (settle-up subtitle). */
function fmtDur(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}
/** "2:14" clock form from a millisecond span (summary stat card). */
function fmtClock(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}` : `${m}m`;
}

// ---------------- settle-up ----------------

/** One "who owes whom" line with a local mark-paid toggle (design row). */
function TransferRow({ t, paid, onToggle }: { t: { from: string; to: string; amount: number }; paid: boolean; onToggle: () => void }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "13px 14px", borderRadius: 14, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", transition: "opacity .2s", opacity: paid ? 0.55 : 1 }}>
      <PlaceholderAvatar name={t.from} size={30} />
      <div style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 7, fontSize: 13.5, fontWeight: 600 }}>
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.from}</span>
        <span style={{ color: "var(--f-faint)", fontSize: 15, flexShrink: 0 }}>→</span>
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.to}</span>
      </div>
      <div style={{ fontFamily: "var(--f-num-font)", fontSize: 16, fontWeight: 700, flexShrink: 0 }}>{usd(t.amount)}</div>
      <motion.button
        whileTap={tap}
        onClick={onToggle}
        style={{ flexShrink: 0, border: paid ? "none" : "1px solid var(--f-surface-border)", cursor: "pointer", fontFamily: "inherit", fontSize: 11.5, fontWeight: 700, padding: "7px 12px", borderRadius: 999, background: paid ? "var(--f-up)" : "transparent", color: paid ? "#04120b" : "var(--f-accent)" }}
      >
        {paid ? "✓ Paid" : "Mark paid"}
      </motion.button>
    </div>
  );
}

/** A "who's up / down" standings row (settle desktop column + summary). */
function StandingRow({ name, net, isYou, boughtIn, chips, top, rank }: { name: string; net: number; isYou?: boolean; boughtIn?: number; chips?: number; top?: boolean; rank?: number }) {
  const col = net > 0 ? "var(--f-up)" : net < 0 ? "var(--f-down)" : "var(--f-muted)";
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 12, background: "var(--f-surface)", border: top ? "1px solid var(--f-up)" : "1px solid var(--f-surface-border)", borderRadius: 14, padding: "13px 15px" }}>
      {rank != null && <div style={{ width: 18, fontFamily: "var(--f-num-font)", fontSize: 14, color: "var(--f-faint)" }}>{rank}</div>}
      <PlaceholderAvatar name={name} size={34} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 14.5, fontWeight: top ? 700 : 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {name}
          {isYou && <span style={{ fontSize: 10.5, color: "var(--f-accent)", fontWeight: 700, marginLeft: 4 }}>YOU</span>}
          {top && <span style={{ fontSize: 11, color: "var(--f-up)", marginLeft: 4 }}>🏆 top</span>}
        </div>
        {boughtIn != null && chips != null && (
          <div style={{ fontSize: 11.5, color: "var(--f-faint)", fontFamily: "var(--f-num-font)", marginTop: 2 }}>{usd(boughtIn)} → {usd(chips)}</div>
        )}
      </div>
      <div style={{ fontFamily: "var(--f-num-font)", fontSize: 17, fontWeight: 700, color: col }}>{signedUsd(net)}</div>
    </div>
  );
}

/** Round each player's net to the nearest whole dollar while keeping the set
 *  zero-sum: after rounding, nudge the $1 residual onto the seats we rounded the
 *  hardest (largest-remainder), so the re-derived transfers are whole dollars and
 *  still balance to zero. `net` is in cents. */
function roundNetsToWhole(players: { name: string; net: number }[]): { name: string; net: number }[] {
  const r = players.map((p) => {
    const whole = Math.round(p.net / 100) * 100;
    return { name: p.name, net: whole, err: p.net - whole };
  });
  const k = r.reduce((a, x) => a + x.net, 0) / 100; // whole-dollars off from zero
  if (k > 0) [...r].sort((a, b) => a.err - b.err).slice(0, k).forEach((x) => (x.net -= 100));
  else if (k < 0) [...r].sort((a, b) => b.err - a.err).slice(0, -k).forEach((x) => (x.net += 100));
  return r.map(({ name, net }) => ({ name, net }));
}

/** Greedy minimum-transfer settlement from signed nets (cents): match the biggest
 *  debtor to the biggest creditor until everyone is square. Whole-dollar nets in →
 *  whole-dollar transfers out (mirrors the server's own settlement shape). */
function greedySettle(nets: { name: string; net: number }[]): { from: string; to: string; amount: number }[] {
  const debtors = nets.filter((n) => n.net < 0).map((n) => ({ name: n.name, amt: -n.net })).sort((a, b) => b.amt - a.amt);
  const creditors = nets.filter((n) => n.net > 0).map((n) => ({ name: n.name, amt: n.net })).sort((a, b) => b.amt - a.amt);
  const out: { from: string; to: string; amount: number }[] = [];
  let di = 0;
  let ci = 0;
  while (di < debtors.length && ci < creditors.length) {
    const pay = Math.min(debtors[di].amt, creditors[ci].amt);
    if (pay > 0) out.push({ from: debtors[di].name, to: creditors[ci].name, amount: pay });
    debtors[di].amt -= pay;
    creditors[ci].amt -= pay;
    if (debtors[di].amt === 0) di++;
    if (creditors[ci].amt === 0) ci++;
  }
  return out;
}

/**
 * Session settle-up: the minimized "who owes whom" with a local mark-paid toggle,
 * plus (on desktop) the final standings alongside. Read-only view of the server's
 * ledger — no money moves through the app. "Done — close session" closes the table
 * for everyone when the host ends an ended session.
 */
export function Settle({ view, onClose, desktop = false }: { view: TableView; onClose: () => void; desktop?: boolean }) {
  const s = view.settlement;
  const [paid, setPaid] = useState<Set<number>>(new Set());
  const togglePaid = (i: number) =>
    setPaid((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });

  // "Friendly rounding": re-derive whole-dollar transfers that still balance, so
  // the off-app Venmo/cash payoff is round numbers. Resets the mark-paid set since
  // the transfer indices change with the set.
  const [roundWhole, setRoundWhole] = useState(false);
  const roundedNets = roundWhole ? roundNetsToWhole(s.players) : null;
  const activeTransfers = roundedNets ? greedySettle(roundedNets) : s.transfers;
  // When rounding is on, show the standings at the same rounded nets the transfers
  // were derived from, so the two columns can't disagree (−$3.40 vs a $3 transfer).
  const displayPlayers = roundedNets ? s.players.map((p, i) => ({ ...p, net: roundedNets[i].net })) : s.players;
  const toggleRound = () => {
    setRoundWhole((v) => !v);
    setPaid(new Set());
  };

  // Remember your result locally for the lobby's "last session" footer.
  useEffect(() => {
    if (!view.sessionEnded) return;
    const you = s.players.find((p) => p.isYou);
    if (you) saveLastSession(you.net);
  }, [view.sessionEnded, s.players]);

  const settledCount = activeTransfers.filter((_, i) => paid.has(i)).length;
  const remaining = activeTransfers.reduce((a, t, i) => (paid.has(i) ? a : a + t.amount), 0);
  const footerLeft = `${settledCount} of ${activeTransfers.length} settled`;
  const footerRight = remaining === 0 ? "All settled — nice game." : `${usd(remaining)} left to change hands`;
  const meta = `${view.sessionEnded ? "Session ended" : "Session running"} · ${fmtDur(view.serverNow - view.startedTs)} · ${view.handNo} hands`;
  const label: React.CSSProperties = { fontSize: 11, fontWeight: 700, letterSpacing: 1.2, color: "var(--f-faint)" };

  const owesList =
    !s.balanced ? (
      <div style={{ padding: "12px 14px", borderRadius: 12, background: "var(--f-surface)", border: "1px solid var(--f-danger)", color: "var(--f-danger)", fontSize: 13 }}>
        The ledger doesn't balance — hold off on settling. (Chips should always sum to zero; this flags a leak rather than rounding it away.)
      </div>
    ) : s.transfers.length === 0 ? (
      <div style={{ padding: 14, borderRadius: 12, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", color: "var(--f-muted)", fontSize: 13, textAlign: "center" }}>All square — nobody owes anyone.</div>
    ) : (
      <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
        <motion.button
          whileTap={tap}
          onClick={toggleRound}
          style={{ alignSelf: "flex-start", border: roundWhole ? "none" : "1px solid var(--f-surface-border)", cursor: "pointer", fontFamily: "inherit", fontSize: 11.5, fontWeight: 700, padding: "7px 12px", borderRadius: 999, background: roundWhole ? "var(--f-accent)" : "transparent", color: roundWhole ? "var(--f-accent-ink)" : "var(--f-muted)" }}
        >
          {roundWhole ? "✓ Rounded to whole $" : "Round to whole $"}
        </motion.button>
        {activeTransfers.map((t, i) => (
          <TransferRow key={i} t={t} paid={paid.has(i)} onToggle={() => togglePaid(i)} />
        ))}
      </div>
    );

  const offApp = (
    <div style={{ background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 14, padding: "13px 15px", display: "flex", alignItems: "center", gap: 10, fontSize: 12, color: "var(--f-muted)" }}>
      <span style={{ fontSize: 15 }}>💸</span> Pay off-app — Venmo or cash. Felt just keeps score.
    </div>
  );

  if (desktop) {
    return (
      <div style={{ flex: 1, position: "relative", zIndex: 2, display: "flex", flexDirection: "column", overflow: "hidden" }}>
        <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", padding: "6px 40px 0", overflow: "auto" }}>
          <div style={{ textAlign: "center" }}>
            <div style={{ fontSize: 26, fontWeight: 800, letterSpacing: -0.5 }}>Settle up</div>
            <div style={{ fontSize: 13, color: "var(--f-muted)", marginTop: 4 }}>{meta}</div>
          </div>
          <div style={{ display: "flex", gap: 26, width: "100%", maxWidth: 900, marginTop: 24, flex: 1 }}>
            <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={label}>FINAL STANDINGS</div>
              {displayPlayers.map((p, i) => (
                <StandingRow key={i} name={p.name} net={p.net} isYou={p.isYou} />
              ))}
            </div>
            <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={label}>WHO OWES WHOM</div>
              {owesList}
              {offApp}
            </div>
          </div>
        </div>
        <div style={{ borderTop: "1px solid var(--f-surface-border)", padding: "16px 40px", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ fontSize: 13 }}>
            <span style={{ color: "var(--f-muted)", fontWeight: 600 }}>{footerLeft}</span>
            <span style={{ color: "var(--f-faint)" }}> · </span>
            <span style={{ color: "var(--f-ink)", fontWeight: 700 }}>{footerRight}</span>
          </div>
          <div style={{ width: 260 }}>
            <PrimaryBtn label="Done — close session" onClick={onClose} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div style={{ flex: 1, position: "relative", zIndex: 2, padding: "8px 20px calc(24px + env(safe-area-inset-bottom))", overflowY: "auto", display: "flex", flexDirection: "column", gap: 16 }}>
      <div>
        <div style={{ fontSize: 22, fontWeight: 800, letterSpacing: -0.4 }}>Settle up</div>
        <div style={{ fontSize: 12.5, color: "var(--f-muted)", marginTop: 3 }}>{meta}</div>
      </div>
      <div style={label}>WHO OWES WHOM</div>
      <motion.div variants={staggerV} initial="initial" animate="animate">{owesList}</motion.div>
      {offApp}
      <div style={{ marginTop: "auto", display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 13 }}>
          <span style={{ color: "var(--f-muted)", fontWeight: 600 }}>{footerLeft}</span>
          <span style={{ color: "var(--f-ink)", fontWeight: 700 }}>{footerRight}</span>
        </div>
        <PrimaryBtn label="Done — close session" onClick={onClose} />
      </div>
    </div>
  );
}

// ---------------- session history (lobby) ----------------

/** Short "when" label for an archived session (client clock vs the stored end ms). */
function fmtAgo(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "yesterday" : `${d}d ago`;
}

/**
 * The lobby's session history: the settle-up for EVERY table ever — live tables'
 * standings so far plus the permanent archive of closed sessions, newest first
 * (pulled on open). Each session is a one-line result; tap to expand its full
 * standings + who-owes-whom. Read-only — a snapshot, so no mark-paid here.
 */
export function SettleHistory({ desktop = false }: { desktop?: boolean }) {
  const sessions = useStore((s) => s.settlements);
  const me = useStore((s) => s.me);
  const [open, setOpen] = useState<Set<string>>(new Set());
  useEffect(() => {
    requestSettlements();
  }, []);
  const toggle = (id: string) =>
    setOpen((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  return (
    <div style={{ flex: 1, position: "relative", zIndex: 2, overflowY: "auto", padding: desktop ? "10px 24px 34px" : "10px 20px 28px" }}>
      <div style={{ maxWidth: desktop ? 760 : 620, margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}>
        <div>
          <div style={{ fontSize: desktop ? 26 : 22, fontWeight: 800, letterSpacing: -0.4 }}>Session history</div>
          <div style={{ fontSize: 13, color: "var(--f-muted)", marginTop: 3 }}>Every table's settle-up — who owed whom.</div>
        </div>
        {sessions === null ? (
          <div style={{ textAlign: "center", color: "var(--f-faint)", fontSize: 14, padding: "36px 0" }}>Loading…</div>
        ) : sessions.length === 0 ? (
          <div style={{ textAlign: "center", color: "var(--f-faint)", fontSize: 14, padding: "36px 0" }}>No sessions yet — play a hand and it'll show up here.</div>
        ) : (
          <motion.div variants={staggerV} initial="initial" animate="animate" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {sessions.map((s) => (
              <SessionHistoryCard key={s.id} s={s} expanded={open.has(s.id)} onToggle={() => toggle(s.id)} myName={me?.username ?? null} />
            ))}
          </motion.div>
        )}
      </div>
    </div>
  );
}

/** One session in the history list: a collapsed result line that expands to full
 *  standings + the minimized "who owes whom". Highlights the viewer by username
 *  (the wire carries no ids, so we match names — same basis as the live screen). */
function SessionHistoryCard({ s, expanded, onToggle, myName }: { s: SettledSessionView; expanded: boolean; onToggle: () => void; myName: string | null }) {
  const players = [...s.settlement.players].sort((a, b) => b.net - a.net);
  const isMe = (name: string) => myName != null && name.toLowerCase() === myName.toLowerCase();
  const winner = players[0];
  const you = players.find((p) => isMe(p.name));
  const when = s.live ? "live now" : s.endedTs != null ? fmtAgo(s.endedTs) : "";
  const summary = !s.settlement.balanced
    ? "unbalanced"
    : winner && winner.net > 0
      ? `${winner.name} ${signedUsd(winner.net)}`
      : "all square";
  const label: React.CSSProperties = { fontSize: 11, fontWeight: 700, letterSpacing: 1.2, color: "var(--f-faint)" };

  return (
    <motion.button
      variants={itemV}
      whileTap={tap}
      onClick={onToggle}
      style={{ textAlign: "left", cursor: "pointer", fontFamily: "inherit", width: "100%", background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 16, padding: "14px 16px", display: "flex", flexDirection: "column", gap: expanded ? 14 : 6 }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ fontSize: 15, fontWeight: 700, color: "var(--f-ink)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.name}</span>
            {s.live && <span style={{ fontSize: 9.5, fontWeight: 800, letterSpacing: 0.6, color: "var(--f-accent-ink)", background: "var(--f-accent)", borderRadius: 99, padding: "2px 7px", flexShrink: 0 }}>LIVE</span>}
          </div>
          <div style={{ fontSize: 11.5, color: "var(--f-faint)", marginTop: 2, fontFamily: "var(--f-num-font)" }}>
            {usd(s.smallBlind)}/{usd(s.bigBlind)} · {s.handsPlayed} {s.handsPlayed === 1 ? "hand" : "hands"}
            {when ? ` · ${when}` : ""}
          </div>
        </div>
        <div style={{ textAlign: "right", flexShrink: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: "var(--f-muted)" }}>{summary}</div>
          {you && (
            <div style={{ fontFamily: "var(--f-num-font)", fontSize: 13, fontWeight: 700, color: you.net > 0 ? "var(--f-up)" : you.net < 0 ? "var(--f-down)" : "var(--f-muted)" }}>you {signedUsd(you.net)}</div>
          )}
        </div>
        <span style={{ fontSize: 15, color: "var(--f-faint)", flexShrink: 0, transform: expanded ? "rotate(90deg)" : "none", transition: "transform .18s" }}>›</span>
      </div>

      {expanded && (
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={label}>STANDINGS</div>
            {players.map((p, i) => (
              <StandingRow key={i} name={p.name} net={p.net} isYou={isMe(p.name)} boughtIn={p.boughtIn} chips={p.chips} />
            ))}
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={label}>WHO OWES WHOM</div>
            {!s.settlement.balanced ? (
              <div style={{ padding: 12, borderRadius: 12, background: "var(--f-elevated)", color: "var(--f-danger)", fontSize: 12.5, textAlign: "center" }}>The ledger doesn't balance — chips didn't sum to zero.</div>
            ) : s.settlement.transfers.length === 0 ? (
              <div style={{ padding: 12, borderRadius: 12, background: "var(--f-elevated)", color: "var(--f-muted)", fontSize: 13, textAlign: "center" }}>All square — nobody owes anyone.</div>
            ) : (
              s.settlement.transfers.map((t, i) => (
                <div key={i} style={{ display: "flex", alignItems: "center", gap: 10, padding: "11px 14px", borderRadius: 12, background: "var(--f-elevated)", border: "1px solid var(--f-surface-border)" }}>
                  <PlaceholderAvatar name={t.from} size={26} />
                  <div style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 7, fontSize: 13, fontWeight: 600 }}>
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.from}</span>
                    <span style={{ color: "var(--f-faint)", fontSize: 15, flexShrink: 0 }}>→</span>
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.to}</span>
                  </div>
                  <div style={{ fontFamily: "var(--f-num-font)", fontSize: 15, fontWeight: 700, flexShrink: 0 }}>{usd(t.amount)}</div>
                </div>
              ))
            )}
          </div>
        </motion.div>
      )}
    </motion.button>
  );
}

// ---------------- session summary ----------------

/**
 * End-of-session recap: headline stats + final standings (winner flagged), the
 * bridge from "last hand played" to settle-up. All derived from the live table
 * view + settlement — no extra round-trip.
 */
export function SessionSummary({ view, onSettle, desktop = false }: { view: TableView; onSettle: () => void; desktop?: boolean }) {
  const players = view.settlement.players; // already sorted by net desc
  const topNet = players.length ? players[0]!.net : 0;
  const stat = (value: string, label: string, accent = false): React.ReactNode => (
    <div style={{ flex: 1, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: desktop ? 15 : 14, padding: desktop ? "16px 18px" : "13px 12px", textAlign: desktop ? "left" : "center" }}>
      <div style={{ fontFamily: "var(--f-num-font)", fontSize: desktop ? 22 : 17, fontWeight: 700, color: accent ? "var(--f-accent)" : "var(--f-ink)" }}>{value}</div>
      <div style={{ fontSize: 10.5, color: "var(--f-faint)", marginTop: desktop ? 4 : 3, letterSpacing: 0.4 }}>{label}</div>
    </div>
  );
  const stats = (
    <div style={{ display: "flex", gap: desktop ? 12 : 9 }}>
      {stat(fmtClock(view.serverNow - view.startedTs), "DURATION")}
      {stat(String(view.handNo), desktop ? "HANDS PLAYED" : "HANDS")}
      {stat(usd(view.biggestPot), desktop ? "BIGGEST POT" : "BIG POT", true)}
      {desktop && stat(`${usd(view.smallBlind)} / ${usd(view.bigBlind)}`, "STAKES")}
    </div>
  );
  const standings = (
    <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
      {players.map((p, i) => (
        <StandingRow key={i} name={p.name} net={p.net} isYou={p.isYou} boughtIn={p.boughtIn} chips={p.chips} top={i === 0 && topNet > 0} rank={desktop ? i + 1 : undefined} />
      ))}
    </div>
  );

  if (desktop) {
    return (
      <div style={{ flex: 1, position: "relative", zIndex: 2, display: "flex", flexDirection: "column", overflow: "hidden" }}>
        <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", padding: "8px 44px 0", overflow: "auto" }}>
          <div style={{ width: "100%", maxWidth: 940, display: "flex", flexDirection: "column", gap: 20 }}>
            <div style={{ fontSize: 26, fontWeight: 800, letterSpacing: -0.5 }}>Session summary</div>
            {stats}
            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1.2, color: "var(--f-faint)" }}>STANDINGS</div>
            {standings}
          </div>
        </div>
        <div style={{ borderTop: "1px solid var(--f-surface-border)", padding: "16px 44px", display: "flex", justifyContent: "flex-end" }}>
          <div style={{ width: 220 }}>
            <PrimaryBtn label="Settle up →" onClick={onSettle} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div style={{ flex: 1, position: "relative", zIndex: 2, padding: "8px 20px calc(24px + env(safe-area-inset-bottom))", overflowY: "auto", display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ fontSize: 22, fontWeight: 800, letterSpacing: -0.4 }}>Session summary</div>
      {stats}
      <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1.2, color: "var(--f-faint)" }}>STANDINGS</div>
      {standings}
      <div style={{ marginTop: "auto" }}>
        <PrimaryBtn label="Settle up →" onClick={onSettle} />
      </div>
    </div>
  );
}

// ---------------- host controls ----------------

/** iOS-style pill switch used by the host's auto-deal control. */
function Toggle({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  return (
    <motion.button
      whileTap={tap}
      onClick={onToggle}
      aria-pressed={on}
      style={{ width: 44, height: 26, borderRadius: 999, background: on ? "var(--f-accent)" : "var(--f-surface-border)", position: "relative", flexShrink: 0, border: "none", cursor: "pointer", padding: 0, transition: "background .18s ease" }}
    >
      <motion.div animate={{ x: on ? 18 : 0 }} transition={snappy} style={{ position: "absolute", top: 3, left: 3, width: 20, height: 20, borderRadius: 999, background: "#fff" }} />
    </motion.button>
  );
}

/** The host's roster: every seat with its stack, a BOT tag, remove (bots only),
 *  and an "＋ Add bot" style picker that drops one into the lowest free seat. */
function HostPlayers({ view }: { view: TableView }) {
  const [adding, setAdding] = useState(false);
  const occupied = new Set(view.seats.map((s) => s.seatNo));
  const freeSeats = Array.from({ length: view.maxSeats }, (_, i) => i).filter((n) => !occupied.has(n));
  const freeSeat = freeSeats[0];
  const canAdd = freeSeat !== undefined && !view.sessionEnded;
  const buyIn = Math.min(view.maxBuyIn, Math.max(view.minBuyIn, view.bigBlind * 100));
  const seats = [...view.seats].sort((a, b) => a.seatNo - b.seatNo);
  // One tap seats a bot in every empty chair (assorted styles) — a whole table of
  // opponents to play, or a bot-only game to watch (hands auto-deal on their own).
  const fillTable = () => {
    const styles = botAssortment(freeSeats.length);
    freeSeats.forEach((seat, i) => addBot(seat, styles[i]!, buyIn));
    setAdding(false);
  };
  return (
    <>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1.2, color: "var(--f-faint)" }}>PLAYERS · {view.seats.length}</span>
        {canAdd && (
          <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
            {freeSeats.length >= 2 && (
              <motion.button whileTap={tap} onClick={fillTable} style={{ border: "none", background: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 12.5, fontWeight: 600, color: "var(--f-accent)" }}>
                ✨ Fill with bots
              </motion.button>
            )}
            <motion.button whileTap={tap} onClick={() => setAdding((o) => !o)} style={{ border: "none", background: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 12.5, fontWeight: 600, color: "var(--f-accent)" }}>
              {adding ? "Done" : "＋ Add bot"}
            </motion.button>
          </div>
        )}
      </div>
      <AnimatePresence>
        {adding && canAdd && (
          <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} style={{ overflow: "hidden" }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 7, paddingTop: 2 }}>
              {BOT_STYLE_META.map((m) => (
                // The free-seat number is a per-render closure, so close on add to
                // force a fresh roster (and free seat) before the next add.
                <motion.button key={m.id} whileTap={tap} title={m.blurb} onClick={() => { addBot(freeSeat!, m.id, buyIn); setAdding(false); }} style={{ padding: "8px 11px", borderRadius: 10, background: "transparent", border: "1px solid var(--f-surface-border)", color: "var(--f-ink)", fontSize: 12, fontWeight: 600, cursor: "pointer" }}>
                  + {m.label}
                </motion.button>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {seats.map((s) => (
          <motion.div key={s.seatNo} layout style={{ display: "flex", alignItems: "center", gap: 11, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 13, padding: "11px 13px" }}>
            <Avatar name={s.name} url={s.avatarUrl} size={32} isBot={s.isBot} />
            <div style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 6 }}>
              <span style={{ fontSize: 14, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.name}</span>
              {s.isYou && <span style={{ fontSize: 10.5, fontWeight: 700, color: "var(--f-accent)", flexShrink: 0 }}>YOU</span>}
              {s.isBot && <span style={{ fontSize: 9, fontWeight: 800, letterSpacing: 0.5, color: "var(--f-accent-ink)", background: "var(--f-accent)", borderRadius: 4, padding: "1px 4px", flexShrink: 0 }}>BOT</span>}
            </div>
            <div style={{ fontFamily: "var(--f-num-font)", fontSize: 13, color: "var(--f-muted)", flexShrink: 0 }}>{usd(s.stack)}</div>
            {s.isBot && (
              <motion.button whileTap={tap} onClick={() => removeBot(s.seatNo)} title="Remove bot" style={{ width: 26, height: 26, borderRadius: 999, border: "1px solid var(--f-surface-border)", background: "transparent", color: "var(--f-faint)", cursor: "pointer", fontSize: 14, lineHeight: 1, flexShrink: 0 }}>
                ×
              </motion.button>
            )}
          </motion.div>
        ))}
      </div>
    </>
  );
}

/** The host's control panel: deal / pause, auto-deal, the roster, and the
 *  close-&-settle exit — shared by the mobile screen and the desktop drawer. */
function HostControlsBody({ view, onSettle }: { view: TableView; onSettle: () => void }) {
  const dealable = view.seats.filter((s) => s.stack > 0).length >= 2 && view.phase !== "playing" && !view.sessionEnded;
  return (
    <>
      <div style={{ display: "flex", gap: 10 }}>
        <motion.button
          whileTap={dealable ? tap : undefined}
          disabled={!dealable}
          onClick={() => startHand()}
          style={{ flex: 1, padding: "16px 0", borderRadius: 14, border: "none", cursor: dealable ? "pointer" : "default", fontFamily: "inherit", fontSize: 14, fontWeight: 700, background: "var(--f-primary)", color: "var(--f-primary-ink)", boxShadow: "var(--f-primary-shadow)", opacity: dealable ? 1 : 0.5 }}
        >
          {view.lastCall ? "Deal last hand" : "Deal next hand"}
        </motion.button>
        <motion.button
          whileTap={tap}
          onClick={() => setPaused(!view.paused)}
          style={{ flex: 1, padding: "16px 0", borderRadius: 14, cursor: "pointer", fontFamily: "inherit", fontSize: 14, fontWeight: view.paused ? 700 : 600, border: view.paused ? "var(--f-acting-border)" : "1px solid var(--f-surface-border)", background: view.paused ? "var(--f-acting-bg)" : "var(--f-surface)", color: view.paused ? "var(--f-accent)" : "var(--f-ink)" }}
        >
          {view.paused ? "Resume" : "Pause hand"}
        </motion.button>
      </div>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 14, padding: "13px 15px" }}>
        <div>
          <div style={{ fontSize: 14, fontWeight: 600 }}>Auto-deal</div>
          <div style={{ fontSize: 11.5, color: "var(--f-faint)", marginTop: 2 }}>Start each hand automatically</div>
        </div>
        <Toggle on={view.autoDeal} onToggle={() => setAutoDeal(!view.autoDeal)} />
      </div>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 14, padding: "13px 15px" }}>
        <div>
          <div style={{ fontSize: 14, fontWeight: 600 }}>Straddles</div>
          <div style={{ fontSize: 11.5, color: "var(--f-faint)", marginTop: 2 }}>Allow a UTG straddle</div>
        </div>
        <Toggle on={view.straddleAllowed} onToggle={() => setStraddle(!view.straddleAllowed)} />
      </div>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 14, padding: "13px 15px" }}>
        <div>
          <div style={{ fontSize: 14, fontWeight: 600 }}>Run it twice</div>
          <div style={{ fontSize: 11.5, color: "var(--f-faint)", marginTop: 2 }}>Offer on all-in run-outs</div>
        </div>
        <Toggle on={view.runItTwice} onToggle={() => setRunItTwice(!view.runItTwice)} />
      </div>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 14, padding: "13px 15px", gap: 10 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 600 }}>💣 Bomb pot</div>
          <div style={{ fontSize: 11.5, color: "var(--f-faint)", marginTop: 2 }}>{view.bombArmed ? `Armed: next hand runs to the ${view.bombArmed === "river" ? "river" : "flop"}` : "Deal one next hand"}</div>
        </div>
        <div style={{ display: "flex", gap: 6, flex: "none" }}>
          {(["flop", "river"] as const).map((m) => (
            <motion.button
              key={m}
              whileTap={tap}
              onClick={() => bombNext(m)}
              style={{ padding: "8px 12px", borderRadius: 10, cursor: "pointer", fontFamily: "inherit", fontSize: 12.5, fontWeight: 700, border: view.bombArmed === m ? "none" : "1px solid var(--f-surface-border)", background: view.bombArmed === m ? "var(--f-accent)" : "transparent", color: view.bombArmed === m ? "var(--f-accent-ink)" : "var(--f-ink)", textTransform: "capitalize" }}
            >
              {m}
            </motion.button>
          ))}
        </div>
      </div>

      <HostPlayers view={view} />

      <motion.button
        whileTap={tap}
        onClick={onSettle}
        style={{ marginTop: "auto", width: "100%", padding: "15px 0", borderRadius: 14, border: "1px solid var(--f-danger)", cursor: "pointer", fontFamily: "inherit", fontSize: 14, fontWeight: 700, background: "transparent", color: "var(--f-danger)" }}
      >
        Close table &amp; settle up
      </motion.button>
    </>
  );
}

/** Host controls: a full screen on mobile, a drawer beside the live table on desktop. */
export function HostControls({ view, desktop = false, onSettle }: { view: TableView; desktop?: boolean; onSettle: () => void }) {
  if (desktop) {
    return (
      <div style={{ flex: 1, position: "relative", zIndex: 2, display: "flex", minHeight: 0 }}>
        <div style={{ flex: 1, position: "relative", display: "flex", flexDirection: "column", minHeight: 0 }}>
          <OvalTable view={view} desktop />
        </div>
        <div style={{ width: 320, flexShrink: 0, background: "var(--f-elevated)", borderLeft: "1px solid var(--f-surface-border)", padding: 19, display: "flex", flexDirection: "column", gap: 12, overflowY: "auto" }}>
          <div style={{ fontSize: 16, fontWeight: 800, letterSpacing: -0.3 }}>Host controls</div>
          <HostControlsBody view={view} onSettle={onSettle} />
        </div>
      </div>
    );
  }
  return (
    <div style={{ flex: 1, position: "relative", zIndex: 2, padding: "8px 20px calc(24px + env(safe-area-inset-bottom))", overflowY: "auto", display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ fontSize: 19, fontWeight: 800, letterSpacing: -0.3 }}>Host controls</div>
      <HostControlsBody view={view} onSettle={onSettle} />
    </div>
  );
}

// ---------------- table chat composer ----------------

/** Quick one-tap reactions. Kept to a tidy 2×4 grid. */
const REACTIONS = ["👍", "❤️", "😂", "😮", "🔥", "😭", "🙌", "🤡"];

/**
 * The chat/emoji composer — a floating trigger at the BOTTOM-right (above the action
 * bar) opening a compact popover that unfurls upward: a grid of one-tap emoji reactions
 * plus a short text field. There's no message list — every post pops as a transient
 * bubble from the sender's own pod (see useSeatBubbles / SeatBubble). Posts ride the
 * normal view broadcast (view.chat). Hidden while the bet-sizing tray is open so it
 * never sits over it.
 */
export function TableChat({ desktop = false }: { desktop?: boolean }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const betTray = useStore((s) => s.betTray);

  const sendText = () => {
    const t = text.trim();
    if (!t) return;
    sendChat(t, "text");
    setText("");
    setOpen(false);
  };
  const react = (emoji: string) => {
    sendChat(emoji, "emoji");
    setOpen(false);
  };

  const right = desktop ? 24 : 14;
  const btnBottom = desktop ? 124 : "calc(94px + env(safe-area-inset-bottom))";
  const popBottom = desktop ? 176 : "calc(146px + env(safe-area-inset-bottom))";

  return (
    <motion.div animate={{ opacity: betTray ? 0 : 1 }} transition={quick} style={{ pointerEvents: betTray ? "none" : "auto" }}>
      <motion.button
        whileTap={tap}
        onClick={() => setOpen((o) => !o)}
        aria-label="Chat and reactions"
        style={{ position: "absolute", bottom: btnBottom, right, zIndex: 7, width: 44, height: 44, borderRadius: 99, background: open ? "var(--f-accent)" : "var(--f-surface)", border: open ? "none" : "1px solid var(--f-surface-border)", color: open ? "var(--f-accent-ink)" : "var(--f-ink)", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 18, boxShadow: "0 4px 14px rgba(0,0,0,.35)" }}
      >
        💬
      </motion.button>

      <AnimatePresence>
        {open && (
          <>
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setOpen(false)} style={{ position: "absolute", inset: 0, zIndex: 8 }} />
            <motion.div
              initial={{ opacity: 0, scale: 0.9, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.9, y: 8 }}
              transition={snappy}
              style={{ position: "absolute", bottom: popBottom, right, zIndex: 9, transformOrigin: "bottom right", width: 264, background: "var(--f-elevated)", border: "1px solid var(--f-surface-border)", borderRadius: 16, boxShadow: "0 18px 46px rgba(0,0,0,.5)", padding: 12, display: "flex", flexDirection: "column", gap: 10 }}
            >
              <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 6 }}>
                {REACTIONS.map((e) => (
                  <motion.button key={e} whileTap={tap} onClick={() => react(e)} aria-label={`React ${e}`} style={{ fontSize: 24, lineHeight: 1, padding: "8px 0", borderRadius: 12, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", cursor: "pointer" }}>
                    {e}
                  </motion.button>
                ))}
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && sendText()}
                  placeholder="Say something…"
                  maxLength={280}
                  autoFocus
                  style={{ flex: 1, minWidth: 0, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 12, color: "var(--f-ink)", padding: "10px 12px", fontSize: 14, outline: "none" }}
                />
                <motion.button whileTap={text.trim() ? tap : undefined} onClick={sendText} disabled={!text.trim()} aria-label="Send message" style={{ flex: "none", padding: "0 14px", borderRadius: 12, border: "none", background: "var(--f-primary)", color: "var(--f-primary-ink)", fontWeight: 700, fontSize: 14, cursor: text.trim() ? "pointer" : "default", opacity: text.trim() ? 1 : 0.5, boxShadow: "var(--f-primary-shadow)" }}>
                  Send
                </motion.button>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

// ---------------- primitives ----------------

function DockWrap({ children, desktop = false }: { children: React.ReactNode; desktop?: boolean }) {
  return (
    <motion.div
      className="felt-dock"
      variants={dockV}
      initial="initial"
      animate="animate"
      style={{
        position: "relative",
        zIndex: 3,
        boxSizing: "border-box",
        // Safe-area: in the installed PWA the action row must clear the iPhone
        // home-indicator swipe zone (mis-taps on Fold/Call are unforgivable).
        padding: desktop ? undefined : "11px 16px calc(20px + env(safe-area-inset-bottom))",
        // Desktop: a FIXED-height bar (content vertically centred) so the %-positioned
        // felt above never reflows between rounds — every state is one row of the same
        // height, and the bar blends into the table (no dark fade band). Mobile keeps a
        // min-height floor for the common in-hand states.
        ...(desktop
          ? { height: "calc(112px + env(safe-area-inset-bottom))", display: "flex", flexDirection: "column", justifyContent: "center", background: "transparent" }
          : { minHeight: "calc(73px + env(safe-area-inset-bottom))", background: "var(--f-dock-fade)" }),
      }}
    >
      {children}
    </motion.div>
  );
}

export function PrimaryBtn({ label, onClick, grow, disabled, pill }: { label: string; onClick: () => void; grow?: boolean; disabled?: boolean; pill?: boolean }) {
  // `pill` = a centered, auto-width capsule that stands apart from the app's
  // rounded-rectangle buttons — used for the marquee "Deal next hand" action.
  return (
    <motion.button
      whileTap={disabled ? undefined : tap}
      onClick={onClick}
      disabled={disabled}
      style={
        pill
          ? { display: "block", width: "fit-content", margin: "0 auto", padding: "12px 44px", borderRadius: 999, background: "var(--f-primary)", color: "var(--f-primary-ink)", border: "none", fontSize: 15, fontWeight: 700, letterSpacing: 0.2, cursor: disabled ? "default" : "pointer", boxShadow: "var(--f-primary-shadow)", opacity: disabled ? 0.5 : 1, transition: "opacity .18s ease" }
          : { width: grow ? undefined : "100%", flex: grow ? 1.2 : undefined, padding: "11px 0", borderRadius: 14, background: "var(--f-primary)", color: "var(--f-primary-ink)", border: "none", fontSize: 15, fontWeight: 700, cursor: disabled ? "default" : "pointer", boxShadow: "var(--f-primary-shadow)", opacity: disabled ? 0.5 : 1, transition: "opacity .18s ease" }
      }
    >
      {label}
    </motion.button>
  );
}

// ---------------- previous hands (history viewer) ----------------

/** A static (non-dealt) row of small cards — the board on a history row. */
function MiniBoard({ cards }: { cards: string[] }) {
  if (!cards.length) return <span style={{ fontSize: 12, color: "var(--f-faint)" }}>preflop</span>;
  return (
    <div style={{ display: "flex", gap: 3 }}>
      {cards.map((c, i) => (
        <PlayingCard key={i} card={c} size="sm" still />
      ))}
    </div>
  );
}

/** A signed money delta, coloured up (green) / down (red) / flat (muted). */
function NetTag({ net }: { net: number }) {
  const color = net > 0 ? "var(--f-up)" : net < 0 ? "var(--f-danger)" : "var(--f-faint)";
  return <span style={{ fontFamily: "var(--f-num-font)", fontWeight: 700, fontSize: 13, color }}>{signedUsd(net)}</span>;
}

/** One collapsed/expandable hand in the history list. Collapsed shows the hand
 *  number, board and the winner line; tapping reveals the shown cards + nets. */
function HandRow({ h, open, onToggle }: { h: HandLogEntry; open: boolean; onToggle: () => void }) {
  const winners = h.players.filter((p) => p.won > 0);
  const winLabel = winners.length
    ? winners.map((w) => `${w.isYou ? "You" : w.name} +${usd(w.won)}`).join("   ·   ")
    : "No winner";
  // Contested showdown: everyone who showed, winners first. Uncontested: nobody
  // showed — we just name the winner (cards were never exposed, same as live).
  const shown = h.players.filter((p) => p.holeCards).sort((a, b) => b.won - a.won || a.seatNo - b.seatNo);

  return (
    <motion.div layout="position" style={{ background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 14, overflow: "hidden" }}>
      <motion.button
        layout="position"
        whileTap={tap}
        onClick={onToggle}
        style={{ display: "flex", flexDirection: "column", gap: 8, width: "100%", background: "transparent", border: "none", color: "var(--f-ink)", cursor: "pointer", padding: "12px 14px", textAlign: "left" }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span style={{ fontFamily: "var(--f-num-font)", fontSize: 13, fontWeight: 700, color: "var(--f-faint)", flex: "none" }}>#{h.handNo}</span>
          {h.bombPot && <BombBadge mode={h.bombPot} />}
          <div style={{ flex: 1, minWidth: 0, overflowX: "auto" }}>
            <MiniBoard cards={h.boards[0] ?? []} />
          </div>
          <span style={{ fontFamily: "var(--f-num-font)", fontSize: 14, fontWeight: 700, color: "var(--f-accent)", flex: "none" }}>{usd(h.pot)}</span>
          <motion.span animate={{ rotate: open ? 90 : 0 }} transition={quick} style={{ fontSize: 16, color: "var(--f-faint)", flex: "none", lineHeight: 1 }}>
            ›
          </motion.span>
        </div>
        <div style={{ fontSize: 12.5, color: "var(--f-muted)", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {winLabel}
          {!h.wentToShowdown && <span style={{ color: "var(--f-faint)", fontWeight: 500 }}> · no showdown</span>}
        </div>
      </motion.button>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={smooth}
            style={{ overflow: "hidden" }}
          >
            <div style={{ padding: "2px 14px 14px", display: "flex", flexDirection: "column", gap: 12, borderTop: "1px solid var(--f-surface-border)" }}>
              {/* Run-it-twice: label each board; otherwise the single board sits above. */}
              {h.boards.length > 1 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8, paddingTop: 12 }}>
                  {h.boards.map((b, i) => (
                    <div key={i} style={{ display: "flex", alignItems: "center", gap: 10 }}>
                      <span style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 0.6, color: "var(--f-faint)", width: 44, flex: "none" }}>RUN {i + 1}</span>
                      <MiniBoard cards={b} />
                    </div>
                  ))}
                </div>
              )}
              {shown.length ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 10, paddingTop: h.boards.length > 1 ? 0 : 12 }}>
                  {shown.map((p) => (
                    <div key={p.seatNo} style={{ display: "flex", alignItems: "center", gap: 10 }}>
                      <Avatar name={p.name} url={p.avatarUrl} size={26} />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontSize: 13, fontWeight: 700, color: p.isYou ? "var(--f-accent)" : "var(--f-ink)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {p.isYou ? "You" : p.name}
                          {p.won > 0 && <span style={{ fontSize: 11, color: "var(--f-faint)", fontWeight: 600 }}> · winner</span>}
                        </div>
                        {p.handRank && <div style={{ fontSize: 11, color: "var(--f-faint)" }}>{p.handRank}</div>}
                      </div>
                      <div style={{ display: "flex", gap: 3, flex: "none" }}>
                        {p.holeCards!.map((c, i) => (
                          <PlayingCard key={i} card={c ?? "back"} size="sm" still />
                        ))}
                      </div>
                      <div style={{ width: 58, textAlign: "right", flex: "none" }}>
                        <NetTag net={p.net} />
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div style={{ fontSize: 12.5, color: "var(--f-faint)", paddingTop: 12 }}>
                  Won without a showdown — no cards shown.
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

/** The "previous hands" viewer — a scrollable list of completed hands pulled from
 *  the server on open (and refreshed as each new hand finishes). Each row expands
 *  to reveal the cards that were SHOWN (folded/mucked hands stay hidden, same as
 *  live play), the board(s), best hand, and each player's net for the hand. */
export function HandHistory({ view, desktop = false }: { view: TableView; desktop?: boolean }) {
  const hands = useStore((s) => s.handLog);
  const [open, setOpen] = useState<number | null>(null);
  // Pull on open, and refresh whenever a new hand completes while we're looking.
  useEffect(() => {
    requestHandHistory();
  }, [view.handNo]);

  const empty = (msg: string) => <div style={{ color: "var(--f-faint)", fontSize: 14, textAlign: "center", padding: "48px 0" }}>{msg}</div>;
  const list =
    hands === null
      ? empty("Loading…")
      : hands.length === 0
        ? empty("No hands yet — they'll show up here as you play.")
        : (
          <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
            {hands.map((h) => (
              <HandRow key={h.handNo} h={h} open={open === h.handNo} onToggle={() => setOpen((o) => (o === h.handNo ? null : h.handNo))} />
            ))}
          </div>
        );

  const heading = <div style={{ fontSize: desktop ? 26 : 22, fontWeight: 800, letterSpacing: -0.5 }}>Previous hands</div>;

  if (desktop) {
    return (
      <div style={{ flex: 1, position: "relative", zIndex: 2, display: "flex", flexDirection: "column", alignItems: "center", padding: "8px 44px calc(24px + env(safe-area-inset-bottom))", overflow: "auto" }}>
        <div style={{ width: "100%", maxWidth: 720, display: "flex", flexDirection: "column", gap: 18 }}>
          {heading}
          {list}
        </div>
      </div>
    );
  }
  return (
    <div style={{ flex: 1, position: "relative", zIndex: 2, padding: "8px 20px calc(24px + env(safe-area-inset-bottom))", overflowY: "auto", display: "flex", flexDirection: "column", gap: 16 }}>
      {heading}
      {list}
    </div>
  );
}

// ---------------- chat sidebar (full history drawer) ----------------

/** A small stacked-lines-in-a-bubble glyph for the chat-history toggle — distinct
 *  from the reactions 💬 so the two buttons read as different tools. */
function ChatLogIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9A1.5 1.5 0 0 1 18.5 16H9l-4 3.5V16H5.5A1.5 1.5 0 0 1 4 14.5v-9Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
      <path d="M7.5 8h9M7.5 11h6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}

/** One message line in the chat drawer. Own messages hug the right in an accent
 *  bubble; others sit left with the sender's avatar. Emoji reactions render as a
 *  big glyph with no bubble (matching how they float on the felt). */
function ChatRow({ m }: { m: TableView["chat"][number] }) {
  const mine = m.isYou;
  if (m.kind === "emoji") {
    return (
      <div style={{ display: "flex", flexDirection: "column", alignItems: mine ? "flex-end" : "flex-start", gap: 2 }}>
        <span style={{ fontSize: 11, color: "var(--f-faint)", padding: "0 4px" }}>{mine ? "You" : m.name}</span>
        <span style={{ fontSize: 30, lineHeight: 1 }}>{m.text}</span>
      </div>
    );
  }
  return (
    <div style={{ display: "flex", gap: 8, flexDirection: mine ? "row-reverse" : "row", alignItems: "flex-end" }}>
      {!mine && <Avatar name={m.name} url={m.avatarUrl} size={26} />}
      <div style={{ maxWidth: "78%", display: "flex", flexDirection: "column", alignItems: mine ? "flex-end" : "flex-start", gap: 2 }}>
        {!mine && <span style={{ fontSize: 11, color: "var(--f-faint)", padding: "0 2px" }}>{m.name}</span>}
        <div style={{ padding: "7px 11px", borderRadius: 14, fontSize: 13.5, lineHeight: 1.35, wordBreak: "break-word", background: mine ? "var(--f-accent)" : "var(--f-surface)", color: mine ? "var(--f-accent-ink)" : "var(--f-ink)", border: mine ? "none" : "1px solid var(--f-surface-border)", borderBottomRightRadius: mine ? 4 : 14, borderBottomLeftRadius: mine ? 14 : 4 }}>
          {m.text}
        </div>
      </div>
    </div>
  );
}

/** The chat sidebar: a slide-in right drawer with the FULL recent message log
 *  (view.chat) plus a compose box — the persistent counterpart to the ephemeral
 *  seat bubbles + the floating reactions button (TableChat). Its toggle sits to
 *  the left of the reactions button; both hide while the bet tray is open. */
export function ChatSidebar({ view, desktop = false }: { view: TableView; desktop?: boolean }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const betTray = useStore((s) => s.betTray);
  const scrollRef = useRef<HTMLDivElement>(null);
  const chat = view.chat ?? [];

  // Keep the log pinned to the newest message when opening or on a new arrival.
  useEffect(() => {
    if (open && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [open, chat.length]);

  const send = () => {
    const t = text.trim();
    if (!t) return;
    sendChat(t, "text");
    setText("");
  };

  const right = desktop ? 24 : 14;
  const btnBottom = desktop ? 124 : "calc(94px + env(safe-area-inset-bottom))";

  return (
    <>
      <motion.button
        animate={{ opacity: betTray ? 0 : 1 }}
        transition={quick}
        whileTap={tap}
        onClick={() => setOpen((o) => !o)}
        aria-label="Chat history"
        style={{ position: "absolute", bottom: btnBottom, right: right + 52, zIndex: 7, width: 44, height: 44, borderRadius: 99, background: open ? "var(--f-accent)" : "var(--f-surface)", border: open ? "none" : "1px solid var(--f-surface-border)", color: open ? "var(--f-accent-ink)" : "var(--f-ink)", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", boxShadow: "0 4px 14px rgba(0,0,0,.35)", pointerEvents: betTray ? "none" : "auto" }}
      >
        <ChatLogIcon />
      </motion.button>

      <AnimatePresence>
        {open && (
          <>
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setOpen(false)} style={{ position: "absolute", inset: 0, zIndex: 8, background: "rgba(0,0,0,.34)" }} />
            <motion.div
              initial={{ x: "100%" }}
              animate={{ x: 0 }}
              exit={{ x: "100%" }}
              transition={smooth}
              style={{ position: "absolute", top: 0, right: 0, bottom: 0, zIndex: 9, width: desktop ? 340 : "86%", maxWidth: 380, background: "var(--f-elevated)", borderLeft: "1px solid var(--f-surface-border)", display: "flex", flexDirection: "column", boxShadow: "-18px 0 46px rgba(0,0,0,.5)" }}
            >
              <div style={{ padding: "calc(16px + env(safe-area-inset-top)) 16px 12px", borderBottom: "1px solid var(--f-surface-border)", display: "flex", alignItems: "center", justifyContent: "space-between", flex: "none" }}>
                <span style={{ fontSize: 16, fontWeight: 800, letterSpacing: -0.3 }}>Chat</span>
                <motion.button whileTap={tap} onClick={() => setOpen(false)} aria-label="Close chat" style={{ width: 30, height: 30, borderRadius: 99, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", color: "var(--f-ink)", cursor: "pointer", fontSize: 14 }}>
                  ✕
                </motion.button>
              </div>
              <div ref={scrollRef} style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "14px", display: "flex", flexDirection: "column", gap: 12 }}>
                {chat.length === 0 ? (
                  <div style={{ margin: "auto", color: "var(--f-faint)", fontSize: 13.5, textAlign: "center" }}>No messages yet — say hi 👋</div>
                ) : (
                  chat.map((m) => <ChatRow key={m.id} m={m} />)
                )}
              </div>
              <div style={{ padding: "10px 12px calc(12px + env(safe-area-inset-bottom))", borderTop: "1px solid var(--f-surface-border)", display: "flex", gap: 8, flex: "none" }}>
                <input
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && send()}
                  placeholder="Message the table…"
                  maxLength={280}
                  style={{ flex: 1, minWidth: 0, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 12, color: "var(--f-ink)", padding: "10px 12px", fontSize: 14, outline: "none" }}
                />
                <motion.button whileTap={text.trim() ? tap : undefined} onClick={send} disabled={!text.trim()} aria-label="Send message" style={{ flex: "none", padding: "0 16px", borderRadius: 12, border: "none", background: "var(--f-primary)", color: "var(--f-primary-ink)", fontWeight: 700, fontSize: 14, cursor: text.trim() ? "pointer" : "default", opacity: text.trim() ? 1 : 0.5, boxShadow: "var(--f-primary-shadow)" }}>
                  Send
                </motion.button>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </>
  );
}

// ---------------- Marin (anime) theme decor ----------------

/** Deterministic petal field (no RNG so it's stable across renders): each petal
 *  gets a spread-out column, a size, a fall duration, and a NEGATIVE delay so the
 *  sky is already full of petals on the first frame instead of starting empty. */
const MARIN_PETALS = Array.from({ length: 18 }, (_, i) => ({
  left: (i * 61 + 7) % 100,
  size: 8 + ((i * 7) % 11),
  dur: 8 + ((i * 5) % 7),
  delay: -((i * 1.7) % 12),
  hue: ["var(--f-petal,#ff9ec9)", "#ffd76a", "#ffffff", "#ff5fa2"][i % 4]!,
}));

/** Every bundled Marin photo (the downloaded SFW gallery + the original four),
 *  as public URLs — the source pool for the collage wallpaper. */
const MARIN_PHOTOS = [
  ...Array.from({ length: 23 }, (_, i) => `/marin/gallery/g${i + 1}.jpg`),
  "/marin/field.jpeg", "/marin/beach.jpeg", "/marin/face.jpeg", "/marin/figure.jpeg",
];
// Enough tiles to blanket a large screen; cycled through the photo pool with a
// per-tile stagger so the breathing doesn't pulse in unison. Deterministic (no RNG).
const MARIN_TILES = Array.from({ length: 48 }, (_, i) => ({
  img: MARIN_PHOTOS[(i * 5 + (i % 3)) % MARIN_PHOTOS.length]!,
  delay: -((i * 1.3) % 9),
}));

/** Decorative layer for the anime theme: a full-background Marin photo collage
 *  around the table (veiled in the centre for legibility) plus drifting sakura
 *  petals. Fixed + pointer-events:none, below the table content, so it never
 *  interferes with play. Rendered by AppShell only when theme==="marin". */
export function MarinDecor() {
  return (
    <>
      <div className="marin-gallery" aria-hidden="true">
        <div className="marin-grid">
          {MARIN_TILES.map((t, i) => (
            <i key={i} style={{ backgroundImage: `url('${t.img}')`, animationDelay: `${t.delay}s` }} />
          ))}
        </div>
        <div className="marin-veil" />
      </div>
      <div className="marin-decor" aria-hidden="true">
        {MARIN_PETALS.map((p, i) => (
          <span
            key={i}
            className="marin-petal"
            style={{ left: `${p.left}%`, width: p.size, height: p.size, background: p.hue, animationDuration: `${p.dur}s`, animationDelay: `${p.delay}s` }}
          />
        ))}
      </div>
    </>
  );
}

/** Action-dock button. `tone` colour-codes the choice so a free Check is never
 *  confused with a costly Call: safe=green (Check), warn=amber (Call), danger=muted
 *  red (Fold), neutral=plain surface. */
function SecondaryBtn({ label, onClick, tone = "neutral" }: { label: string; onClick: () => void; tone?: "neutral" | "safe" | "warn" | "danger" }) {
  const c = tone === "safe" ? "var(--f-up)" : tone === "warn" ? "var(--f-warn)" : tone === "danger" ? "var(--f-danger)" : null;
  // Text mixes the tone toward the theme's ink (30%) so the label stays legible on
  // BOTH a dark dock (ink is light → text brightens) and the light theme's near-white
  // tint (ink is dark → text darkens), while 70% keeps the hue for the colour cue.
  const style: React.CSSProperties = c
    ? { flex: 1, padding: "11px 0", borderRadius: 13, background: `color-mix(in srgb, ${c} 16%, transparent)`, border: `1px solid color-mix(in srgb, ${c} 52%, transparent)`, color: `color-mix(in srgb, ${c} 70%, var(--f-ink))`, fontSize: 14, fontWeight: 700, cursor: "pointer" }
    : { flex: 1, padding: "11px 0", borderRadius: 13, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", color: "var(--f-ink)", fontSize: 14, fontWeight: 600, cursor: "pointer" };
  return (
    <motion.button whileTap={tap} onClick={onClick} style={style}>
      {label}
    </motion.button>
  );
}
