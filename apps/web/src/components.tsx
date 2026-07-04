import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AnimatePresence, motion, useAnimationControls, useSpring, useTransform } from "framer-motion";
import { BOT_STYLE_META, type BotStyle, type LobbyTableView, type SeatView, type TableView } from "@kig/protocol";
import { act, addBot, createTable, deleteTable, joinTable, lastHand, leave, removeBot, sendChat, setAutoDeal, setPaused, sit, startHand, topUp } from "./socket";
import { claimUsername, logout, uploadAvatar } from "./api";
import { useStore } from "./store";
import { betTrayRowV, betTrayV, dockV, ease, itemV, quick, smooth, snappy, soft, staggerV, tap } from "./motion";
import { THEMES, type ThemeId } from "./themes";

const SUIT: Record<string, string> = { c: "♣", d: "♦", h: "♥", s: "♠" };
type CardSize = "sm" | "md" | "lg";
const DIMS: Record<CardSize, { w: number; h: number; r: number; rank: number; suit: number; pad: number }> = {
  sm: { w: 30, h: 42, r: 6, rank: 9, suit: 14, pad: 4 },
  md: { w: 46, h: 64, r: 7, rank: 12, suit: 23, pad: 6 },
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

// ---------------- primitives: numeric input ----------------

/**
 * A number field you can actually edit. It holds the raw text while focused, so
 * you can clear it completely or delete the leading digit to retype (e.g. turn
 * "40" into "25") — clamping to [min,max] only happens on blur, never mid-keystroke.
 * Spread the result onto an <input>; `commit` gets the live number as you type
 * (capped at max so it never exceeds, but never floored to min) and the fully
 * clamped number when you leave the field.
 */
function useNumericInput(value: number, commit: (n: number) => void, min: number, max?: number) {
  const [text, setText] = useState(String(value));
  const editing = useRef(false);
  // Reflect an external change (e.g. a clamp elsewhere) in only when not mid-edit,
  // so typing is never yanked out from under the cursor.
  useEffect(() => {
    if (!editing.current) setText(String(value));
  }, [value]);
  return {
    value: text,
    inputMode: "numeric" as const,
    onFocus: () => {
      editing.current = true;
    },
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
      const digits = e.target.value.replace(/[^0-9]/g, "");
      setText(digits);
      if (digits === "") return; // allow an empty field while typing
      const n = Number(digits);
      commit(max !== undefined ? Math.min(max, n) : n);
    },
    onBlur: () => {
      editing.current = false;
      let n = text === "" ? min : Number(text);
      n = Math.max(min, max !== undefined ? Math.min(max, n) : n);
      commit(n);
      setText(String(n));
    },
  };
}

// ---------------- money ----------------
// Every chip amount is stored as an integer number of CENTS (so $0.25/$0.50
// blinds are exact and the engine still works in whole units). The UI shows them
// as dollars via `usd`, and money is entered in dollars via `useMoneyInput`.

/** Cents → dollar string: 4000→"$40", 25→"$0.25", 150→"$1.50", 4025→"$40.25". */
function usd(cents: number): string {
  const v = cents / 100;
  return "$" + (Number.isInteger(v) ? v.toLocaleString() : v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
}

/** Canonical editable text for a cent amount (drops trailing .00). */
function centsToStr(cents: number): string {
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
}

/**
 * Like useNumericInput, but the value is a DOLLAR amount stored as integer cents.
 * Accepts a decimal point + up to two places, holds the raw text while focused
 * (clearable), and clamps to [minCents,maxCents] on blur. `commit` receives cents.
 */
function useMoneyInput(cents: number, commit: (c: number) => void, minCents: number, maxCents?: number) {
  const [text, setText] = useState(() => centsToStr(cents));
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) setText(centsToStr(cents));
  }, [cents]);
  const toCents = (s: string) => Math.round(parseFloat(s) * 100);
  return {
    value: text,
    inputMode: "decimal" as const,
    onFocus: () => {
      editing.current = true;
    },
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
      // Keep digits and a single dot, capped at two decimal places.
      let v = e.target.value.replace(/[^0-9.]/g, "");
      const dot = v.indexOf(".");
      if (dot !== -1) v = v.slice(0, dot + 1) + v.slice(dot + 1).replace(/\./g, "").slice(0, 2);
      setText(v);
      if (v === "" || v === ".") return; // allow a partial/empty field while typing
      const c = toCents(v);
      if (!Number.isNaN(c)) commit(maxCents !== undefined ? Math.min(maxCents, c) : c);
    },
    onBlur: () => {
      editing.current = false;
      const parsed = text === "" || text === "." ? minCents : toCents(text);
      const base = Number.isNaN(parsed) ? minCents : parsed;
      const c = Math.max(minCents, maxCents !== undefined ? Math.min(maxCents, base) : base);
      commit(c);
      setText(centsToStr(c));
    },
  };
}

// ---------------- cards ----------------

export function PlayingCard({
  card,
  size = "md",
  tilt = 0,
  delay = 0,
  reveal = false,
}: {
  card?: string | null | "back";
  size?: CardSize;
  tilt?: number;
  /** Stagger offset (s) so a row of cards deals one-by-one. */
  delay?: number;
  /** Community cards: land face-DOWN then flip face-up (a reveal), instead of
   *  just fading in already showing their face. */
  reveal?: boolean;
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
  if (card === "back")
    return <motion.div {...deal} style={{ ...base, background: "var(--f-back)", border: "1px solid var(--f-back-border)" }} />;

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
function ActionBadge({ action, desktop = false }: { action: SeatView["lastAction"]; desktop?: boolean }) {
  if (!action) return null;
  const aggressive = action.kind === "bet" || action.kind === "raise" || action.kind === "allin";
  return (
    <motion.span
      initial={{ opacity: 0, y: -4, scale: aggressive ? 0.85 : 0.94 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      // Aggressive moves pop (snappy); quiet moves (check/call/fold) fade in smoothly.
      transition={aggressive ? snappy : smooth}
      style={{
        fontSize: desktop ? 10 : 8.5,
        fontWeight: 800,
        letterSpacing: 0.6,
        textTransform: "uppercase",
        borderRadius: 99,
        padding: desktop ? "3px 10px" : "2px 8px",
        whiteSpace: "nowrap",
        background: aggressive ? "var(--f-accent)" : "var(--f-elevated)",
        color: aggressive ? "var(--f-accent-ink)" : action.kind === "fold" ? "var(--f-muted)" : "var(--f-ink)",
        border: aggressive ? "none" : "1px solid var(--f-surface-border)",
        boxShadow: "0 4px 12px rgba(0,0,0,.4)",
      }}
    >
      {/* Aggressive moves carry their size — "RAISE" alone makes everyone re-scan
          the felt for the chip pill to price the call. */}
      {ACTION_LABEL[action.kind]}
      {aggressive && action.amount > 0 ? ` ${usd(action.amount)}` : ""}
    </motion.span>
  );
}

/** One committed bet as a chip pill on the felt — a chip disc + the amount. The
 *  redesign's core metaphor: every live bet is a physical chip between the player
 *  and the pot, and the gap to the opponent's chip *is* the amount to call. An
 *  all-in bet gets an accent ring so the do-or-die state still reads at a glance. */
function BetChip({ amount, desktop = false, allin = false }: { amount: number; desktop?: boolean; allin?: boolean }) {
  const disc = desktop ? 14 : 11;
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: desktop ? 7 : 5,
        padding: desktop ? "5px 13px 5px 7px" : "3px 11px 3px 6px",
        borderRadius: 99,
        background: "var(--f-chip)",
        boxShadow: `0 4px 12px rgba(0,0,0,.45), inset 0 0 0 1px rgba(255,255,255,.35)${allin ? ", 0 0 0 1.6px var(--f-accent)" : ""}`,
        whiteSpace: "nowrap",
      }}
    >
      <span style={{ width: disc, height: disc, borderRadius: 99, background: "radial-gradient(circle at 38% 34%,rgba(255,255,255,.95),rgba(255,255,255,.25))", boxShadow: "inset 0 0 0 2px rgba(255,255,255,.4)", flex: "none" }} />
      <span style={{ fontFamily: "var(--f-num-font)", fontSize: desktop ? 15 : 13, fontWeight: 700, color: "var(--f-chip-ink)" }}>{usd(amount)}</span>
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
function FeltCenter({ view, desktop, anchors, potFy, betT, size }: { view: TableView; desktop: boolean; anchors: SeatAnchor[]; potFy: number; betT: number; size: { w: number; h: number } }) {
  const { w, h } = size;
  const anchorMap = new Map(anchors.map((a) => [a.seatNo, a] as const));
  // Resting fraction of a seat's chip: betT of the way from the seat to the pot.
  const restFrac = (seatNo: number) => {
    const a = anchorMap.get(seatNo);
    if (!a) return { fx: 0.5, fy: potFy };
    return { fx: a.fx + (0.5 - a.fx) * betT, fy: a.fy + (potFy - a.fy) * betT };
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
            <div style={{ position: "absolute", left: "50%", top: topPct(potFy), width: 92, height: 92, borderRadius: 99, border: "2px solid var(--f-accent)", transform: "translate(-50%,-50%)", animation: "fRipple .6s ease-out forwards", zIndex: 4, opacity: 0.85 }} />
            <div style={{ position: "absolute", left: "50%", top: `calc(${topPct(potFy)} - 32px)`, transform: "translate(-50%,0)", fontFamily: "var(--f-num-font)", fontSize: desktop ? 17 : 15, fontWeight: 700, color: "var(--f-accent)", animation: "fFloatUp .9s ease-out forwards", zIndex: 6, whiteSpace: "nowrap" }}>
              +{usd(burst.amount)}
            </div>
          </div>
        )}
      </AnimatePresence>

      {/* the pot pill — count-up number, thumps when chips land */}
      <motion.div animate={thump} style={{ position: "absolute", left: "50%", top: topPct(potFy), transform: "translate(-50%,-50%)", zIndex: 3 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: desktop ? "7px 17px" : "6px 15px", borderRadius: 99, background: "var(--f-elevated)", border: "1px solid var(--f-surface-border)", boxShadow: "0 8px 24px rgba(0,0,0,.5)" }}>
          <span style={{ fontSize: 9, fontWeight: 800, letterSpacing: 1.6, color: "var(--f-muted)" }}>POT</span>
          <AnimatedNumber value={potShown} format={usd} style={{ fontFamily: "var(--f-num-font)", fontSize: desktop ? 19 : 20, fontWeight: 700, color: "var(--f-pot-num)" }} />
        </div>
      </motion.div>
    </>
  );
}

export function SeatPod({ s, deadlineTs, serverNow, won, dealIndex = 0, desktop = false }: { s: SeatView; deadlineTs?: number | null; serverNow?: number; won?: number; dealIndex?: number; desktop?: boolean }) {
  const acting = s.isToAct;
  const winner = (won ?? 0) > 0;
  // Hold the stack at its pre-award value until the pot slide lands, then count up.
  const shownStack = useAwardedStack(s.stack, won ?? 0);
  const base = dealIndex * DEAL_STAGGER;
  // Bigger opponent cards where there's room (desktop); the narrow mobile arc
  // keeps the compact size so side seats don't collide with the board.
  const cardSize: CardSize = desktop ? "md" : "sm";
  const cd = DIMS[cardSize];
  const pairW = cd.w * 2 + 3;
  return (
    <motion.div layout initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: s.status === "folded" ? 0.36 : 1, scale: winner ? 1.06 : 1 }} transition={soft} style={{ position: "relative", display: "flex", flexDirection: "column", alignItems: "center", gap: 5, width: Math.max(66, pairW), filter: winner ? "drop-shadow(0 0 9px var(--f-accent))" : undefined }}>
      {s.lastAction && !winner && (
        <div style={{ position: "absolute", top: -14, left: "50%", transform: "translateX(-50%)", zIndex: 6 }}>
          <ActionBadge action={s.lastAction} desktop={desktop} />
        </div>
      )}
      <div style={{ position: "relative", display: "flex", gap: 3 }}>
        {acting && deadlineTs != null && serverNow != null && (
          <div style={{ position: "absolute", right: -13, top: -13, zIndex: 3 }}>
            <TurnTimer deadlineTs={deadlineTs} serverNow={serverNow} size={28} />
          </div>
        )}
        {/* Fixed-size slot so the pod never reflows; on a fold the cards MUCK —
            slide down into the felt, shrink and fade — via the exit animation. */}
        <div style={{ position: "relative", width: pairW, height: cd.h }}>
          <AnimatePresence>
            {s.hasCards && (
              <motion.div key="cards" exit={{ opacity: 0, y: 26, scale: 0.55, rotateZ: 7, transition: { duration: 0.55, ease } }} style={{ position: "absolute", inset: 0, display: "flex", gap: 3 }}>
                {s.holeCards ? (
                  <>
                    <PlayingCard card={s.holeCards[0]} size={cardSize} delay={base} />
                    <PlayingCard card={s.holeCards[1]} size={cardSize} delay={base + CARD_GAP} />
                  </>
                ) : (
                  <>
                    <PlayingCard card="back" size={cardSize} delay={base} />
                    <PlayingCard card="back" size={cardSize} delay={base + CARD_GAP} />
                  </>
                )}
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
        <div style={{ fontSize: 8.5, fontWeight: 800, letterSpacing: 0.4, textTransform: "uppercase", color: winner ? "var(--f-accent)" : "var(--f-muted)", marginTop: 1, maxWidth: 72, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {s.handRank}
        </div>
      )}
      <div style={{ display: "flex", alignItems: "center", gap: 4, maxWidth: 72 }}>
        {s.isHost && <HostBadge />}
        {s.isBot ? (
          <span style={{ fontSize: 7.5, fontWeight: 800, letterSpacing: 0.5, color: "var(--f-accent-ink)", background: "var(--f-accent)", borderRadius: 4, padding: "1px 3px", flex: "none" }}>BOT</span>
        ) : (
          <Avatar name={s.name} url={s.avatarUrl} size={16} />
        )}
        <span style={{ fontSize: 11, fontWeight: 600, color: winner || acting ? "var(--f-accent)" : "var(--f-robby-name)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {s.name}
        </span>
      </div>
      {/* Stack — captioned so the seat's main number is unmistakably "chips they have",
          not the pot / their bet / their winnings (all bare $-figures otherwise). A
          busted seat says so — "$0" alone looks like a glitch, and the host needs
          the cue to top the player up or clear the seat. */}
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 1 }}>
        {s.status === "idle" && shownStack <= 0 ? (
          // "idle" = seated but not dealt in — never a live all-in (that's "allin").
          <div style={{ fontSize: 9, fontWeight: 800, letterSpacing: 0.6, color: "#e2726b", border: "1px solid #e2726b", borderRadius: 99, padding: "2px 9px" }}>BUSTED</div>
        ) : (
          <div
            style={{
              fontSize: 11,
              fontFamily: "var(--f-num-font)",
              color: acting ? "var(--f-accent)" : "var(--f-ink)",
              border: acting ? "1px solid var(--f-accent)" : "1px solid var(--f-surface-border)",
              borderRadius: 99,
              padding: "1px 9px",
              animation: acting ? "fPulse 1.6s ease-in-out infinite" : undefined,
            }}
          >
            <AnimatedNumber value={shownStack} format={usd} />
          </div>
        )}
        <span style={{ fontSize: 8, fontWeight: 800, letterSpacing: 0.8, color: "var(--f-muted)", textTransform: "uppercase" }}>Stack</span>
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
export function Board({ view, desktop = false }: { view: TableView; desktop?: boolean }) {
  const slots = [0, 1, 2, 3, 4].map((i) => view.board[i] ?? null);
  return (
    <div style={{ display: "flex", gap: desktop ? 9 : 7 }}>
      {slots.map((c, i) => (
        // Flop cards cascade (0/0.28/0.56s); the turn & river get their own beat
        // (they arrive one at a time behind the street hold) and a face-up flip.
        <PlayingCard key={i} card={c} size={desktop ? "lg" : "md"} delay={i < 3 ? i * 0.28 : 0.12} reveal />
      ))}
    </div>
  );
}

// ---------------- oval table ----------------

/** A seat's position as 0..1 fractions of the table layer — k opponents spread
 *  across the arc (the hero owns the bottom). Shared by the pod placement and its
 *  committed-bet chip (which is lerped from here toward the pot). */
function arcFrac(i: number, k: number, desktop: boolean): { fx: number; fy: number } {
  const cx = 0.5;
  const cy = desktop ? 0.5 : 0.45;
  // Mobile: keep the arc narrow enough that the far-left/right seats (and their
  // cards + stack pills) stay fully on a ~380–500px viewport.
  const rx = desktop ? 0.378 : 0.36;
  const ry = desktop ? 0.396 : 0.351;
  const a = ((130 + ((i + 1) / (k + 1)) * 280) * Math.PI) / 180;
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

  // Measure the table layer in pixels so the chip-sweep can animate from each
  // seat's felt position into the pot (the resting chips are placed with %, but
  // the fly-to-pot delta needs real px).
  const layerRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = layerRef.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Where the pot, board, and hero sit vertically (0..1 of the layer). The pot
  // pill floats above the board; committed chips rest `BET_T` of the way from
  // their seat toward the pot.
  const POT_FY = desktop ? 0.3 : 0.32;
  const BOARD_FY = desktop ? 0.45 : 0.47;
  const HERO_FY = desktop ? 0.9 : 0.88;
  const BET_T = 0.42;
  const anchors: SeatAnchor[] = [
    ...opponents.map((s, i) => ({ seatNo: s.seatNo, ...arcFrac(i, opponents.length, desktop) })),
    ...(hero ? [{ seatNo: hero.seatNo, fx: 0.5, fy: HERO_FY }] : []),
  ];

  return (
    <div style={{ flex: 1, position: "relative", zIndex: 2 }}>
      <Felt desktop={desktop} />
      <div ref={layerRef} style={{ position: "absolute", inset: 0, zIndex: 1 }}>
        {/* pot pill + halo + committed-bet chips + chip-sweep — drawn first so the
            seat pods and cards paint on top of the felt chips. */}
        <FeltCenter view={view} desktop={desktop} anchors={anchors} potFy={POT_FY} betT={BET_T} size={size} />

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

        <div style={{ position: "absolute", top: `${BOARD_FY * 100}%`, left: "50%", transform: "translate(-50%,-50%)", zIndex: 4 }}>
          <Board view={view} desktop={desktop} />
        </div>

        {hero && (
          <motion.div animate={{ opacity: betTray ? 0 : 1 }} transition={quick} style={{ position: "absolute", bottom: desktop ? "3%" : 4, left: "50%", transform: "translateX(-50%)", display: "flex", flexDirection: "column", alignItems: "center", gap: 10, pointerEvents: betTray ? "none" : "auto", zIndex: 4 }}>
            <AnimatePresence>
              {hero.hasCards && (
                <motion.div key="hc" exit={{ opacity: 0, y: 30, scale: 0.6, rotateZ: 6, transition: { duration: 0.55, ease } }} style={{ display: "flex", gap: 10 }}>
                  <PlayingCard card={hero.holeCards?.[0] ?? "back"} size="lg" tilt={-4} delay={0} />
                  <PlayingCard card={hero.holeCards?.[1] ?? "back"} size="lg" tilt={4} delay={CARD_GAP} />
                </motion.div>
              )}
            </AnimatePresence>
            {hero.handRank && (
              <div style={{ fontSize: 10, fontWeight: 800, letterSpacing: 0.5, textTransform: "uppercase", color: heroWon > 0 ? "var(--f-accent)" : "var(--f-muted)" }}>
                {hero.handRank}
              </div>
            )}
            {hero.lastAction && heroWon <= 0 && <ActionBadge action={hero.lastAction} desktop={desktop} />}
            {/* Avatar broken out into its own bigger, ringed circle that sits on the
                pill's left edge — the player's face is the anchor of their seat. */}
            <div style={{ display: "flex", alignItems: "center" }}>
              {!hero.isBot && (
                <div style={{ position: "relative", zIndex: 1, marginRight: -18, borderRadius: 99, padding: 3, background: "var(--f-elevated)", boxShadow: "0 6px 18px rgba(0,0,0,.5), 0 0 0 2px var(--f-accent)" }}>
                  <Avatar name={hero.name} url={hero.avatarUrl} size={56} />
                </div>
              )}
              <motion.div
                layout
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 12,
                  background: hero.isToAct ? "var(--f-acting-bg)" : "var(--f-surface)",
                  border: hero.isToAct ? "2px solid var(--f-accent)" : "2px solid var(--f-surface-border)",
                  borderRadius: 99,
                  padding: hero.isBot ? "10px 22px" : "10px 22px 10px 30px",
                  animation: hero.isToAct ? "fPulse 2s ease-in-out infinite" : undefined,
                  boxShadow: heroWon > 0 ? "0 0 22px -2px var(--f-accent)" : "var(--f-glow-soft)",
                }}
              >
                {hero.isToAct && view.deadlineTs != null && (
                  <TurnTimer deadlineTs={view.deadlineTs} serverNow={view.serverNow} size={40} />
                )}
                {hero.isHost && <HostBadge big />}
                <span style={{ fontSize: 17, fontWeight: 700 }}>{hero.name}</span>
                {/* Stack, captioned to match the opponent pods — so "$196" reads as chips-in-hand. */}
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", lineHeight: 1.05 }}>
                  <AnimatedNumber value={heroShownStack} format={usd} style={{ fontSize: 19, fontWeight: 800, color: hero.isToAct ? "var(--f-accent)" : "var(--f-ink)", fontFamily: "var(--f-num-font)" }} />
                  <span style={{ fontSize: 10, fontWeight: 800, letterSpacing: 1, color: "var(--f-muted)", textTransform: "uppercase" }}>Stack</span>
                </div>
                {heroWon > 0 && <span style={{ fontSize: 14, fontWeight: 800, letterSpacing: 0.3, textTransform: "uppercase", color: "var(--f-accent)", fontFamily: "var(--f-num-font)" }}>Won {usd(heroWon)}</span>}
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
function SeatControls({ view, desktop = false }: { view: TableView; desktop?: boolean }) {
  const you = view.seats.find((s) => s.isYou);
  const [rebuy, setRebuy] = useState(false);
  if (view.youSeat === null || !you) return null;
  const busted = you.stack <= 0;
  const box: React.CSSProperties = { background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 12, color: "var(--f-ink)", padding: "10px 18px", fontSize: 13, fontWeight: 600, cursor: "pointer" };
  return (
    <>
      <div style={{ display: "flex", gap: 8, marginTop: 12, justifyContent: "center", alignItems: "center" }}>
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

/**
 * Between-hands link from the dock into the full Host controls screen (deal /
 * pause / auto-deal, the roster + add/remove bots, and close-&-settle all live
 * there now). Host-only.
 */
function HostControlsLink({ onClick }: { onClick: () => void }) {
  return (
    <motion.button
      whileTap={tap}
      onClick={onClick}
      style={{ marginTop: 12, width: "100%", padding: "11px 0", borderRadius: 12, background: "transparent", border: "1px solid var(--f-surface-border)", color: "var(--f-muted)", fontSize: 13, fontWeight: 600, cursor: "pointer" }}
    >
      Host controls →
    </motion.button>
  );
}

export function Dock({ view, onSettle, onSummary, onHost, desktop = false }: { view: TableView; onSettle?: () => void; onSummary?: () => void; onHost?: () => void; desktop?: boolean }) {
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
    const hostName = view.seats.find((s) => s.isHost)?.name;
    return (
      <DockWrap>
        <motion.div initial={{ opacity: 0, scale: 0.9, y: 6 }} animate={{ opacity: 1, scale: 1, y: 0 }} transition={snappy} style={{ textAlign: "center", fontSize: 14, color: "var(--f-muted)", marginBottom: 12 }}>
          {winLabel}
        </motion.div>
        {awardSettled && (
          <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={smooth}>
            {view.sessionEnded ? (
              <>
                <div style={{ textAlign: "center", fontSize: 12, color: "var(--f-accent)", fontWeight: 700, letterSpacing: 0.5, marginBottom: 10 }}>THAT WAS THE LAST HAND</div>
                <PrimaryBtn label="See results →" onClick={() => onSummary?.()} />
              </>
            ) : view.isHost ? (
              dealable ? (
                <PrimaryBtn pill label={view.lastCall ? "Deal last hand" : "Deal next hand"} onClick={() => startHand()} />
              ) : (
                <div style={{ textAlign: "center", fontSize: 13, color: "var(--f-faint)", padding: "4px 0" }}>Need 2 players with chips to deal.</div>
              )
            ) : (
              // Guests get told what the wait is — the game's cadence shouldn't
              // hinge on an invisible host action (audit finding 11).
              <div style={{ textAlign: "center", fontSize: 13, color: "var(--f-faint)", padding: "4px 0" }}>
                {view.autoDeal ? "Next hand starting…" : `Waiting for ${hostName ?? "the host"} to deal…`}
              </div>
            )}
            <SeatControls view={view} desktop={desktop} />
            {view.isHost && !view.sessionEnded && <HostControlsLink onClick={() => onHost?.()} />}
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
    return (
      <DockWrap>
        {view.lastCall && (
          <div style={{ textAlign: "center", fontSize: 11, fontWeight: 700, letterSpacing: 0.8, color: "var(--f-accent)", marginBottom: 8 }}>· LAST HAND ·</div>
        )}
        {/* One row, same height as the action row — the waiting ↔ my-turn dock swap
            must not change the dock's height (the felt above reflows if it does). */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: canPreselect ? "space-between" : "center", gap: 10, minHeight: 48, padding: "0 2px" }}>
          <span style={{ fontSize: 13, color: "var(--f-faint)" }}>
            {view.phase === "playing" ? "Waiting for other players…" : "Waiting to start…"}
          </span>
          {canPreselect && (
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
          )}
        </div>
        {view.phase === "waiting" && view.isHost && view.seats.length >= 2 && !view.sessionEnded && (
          <div style={{ marginTop: 8 }}>
            <PrimaryBtn pill label={view.lastCall ? "Deal last hand" : "Deal"} onClick={() => startHand()} />
          </div>
        )}
        {/* Rebuy / leave are only safe between hands (server blocks them mid-hand). */}
        {view.phase === "waiting" && <SeatControls view={view} desktop={desktop} />}
        {view.phase === "waiting" && view.isHost && !view.sessionEnded && <HostControlsLink onClick={() => onHost?.()} />}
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
    <DockWrap>
      {/* The bet display pops up ABOVE the action row (anchored popover) rather than
          swapping the whole dock to a separate screen — the Fold/Call row never moves. */}
      <AnimatePresence>
        {raising && legal.canRaise && (
          <RaiseTray view={view} amt={amt} setAmt={setAmt} min={min} max={max} onClose={() => setRaising(false)} onInteract={() => setArmed(true)} />
        )}
      </AnimatePresence>
      {view.lastCall && (
        <div style={{ textAlign: "center", fontSize: 11, fontWeight: 700, letterSpacing: 0.8, color: "var(--f-accent)", marginBottom: 8 }}>· LAST HAND ·</div>
      )}
      <div style={{ display: "flex", gap: 10 }}>
        <SecondaryBtn label="Fold" onClick={() => act({ kind: "fold" })} />
        <SecondaryBtn label={legal.canCheck ? "Check" : `Call ${usd(legal.callAmount)}`} onClick={() => act(legal.canCheck ? { kind: "check" } : { kind: "call" })} />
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
 * The bet-sizing display — an anchored popover that pops up ABOVE the action row
 * (see `Dock`). It's a controlled component: the amount + confirm live in `Dock`
 * (the row's Raise button relabels to "Raise to X"), so this only renders the
 * readout, slider, and preset chips. No screen switch — the Fold/Call row stays put.
 */
function RaiseTray({
  view,
  amt,
  setAmt,
  min,
  max,
  onClose,
  onInteract,
}: {
  view: TableView;
  amt: number;
  setAmt: (n: number) => void;
  min: number;
  max: number;
  onClose: () => void;
  onInteract?: () => void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const clamp = (v: number) => Math.max(min, Math.min(max, v));
  // Presets land on big-blind multiples like the slider (a pot of $12.37 must
  // not produce a $6.19 bet), still clamped to the legal [min, max].
  const snap = (v: number) => {
    const step = Math.max(1, view.bigBlind);
    return clamp(Math.round(v / step) * step);
  };
  // A pot-size raise is raise-TO = currentBet + (pot as it stands after you call).
  // `view.pot` already contains every live bet including yours, so only the call
  // is missing from it. (The old `currentBet + pot` undershot preflop and
  // overshot postflop.)
  const toCall = Math.max(0, view.currentBet - (view.seats.find((s) => s.isYou)?.committedThisRound ?? 0));
  const fillPct = max > min ? ((amt - min) / (max - min)) * 100 : 0;

  const fromEvent = (clientX: number) => {
    const el = trackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pct = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    // Snap to big-blind increments (was a hard-coded 20 — brutally coarse at low stakes,
    // e.g. a 1/2 table couldn't size a 5/6/8 raise). Scales with the table's blinds.
    const step = Math.max(1, view.bigBlind);
    setAmt(clamp(Math.round((min + pct * (max - min)) / step) * step));
  };
  const dragging = useRef(false);

  return (
    <motion.div
      variants={betTrayV}
      initial="initial"
      animate="animate"
      exit="exit"
      // Any interaction with the tray (slider drag, preset tap) proves the raise
      // is deliberate — the Dock uses this to arm the confirm immediately.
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
        padding: "12px 16px 18px",
        boxShadow: "0 -12px 40px rgba(0,0,0,.6)",
        zIndex: 5,
      }}
    >
      <motion.div variants={betTrayRowV} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
        <div style={{ fontSize: 26, fontWeight: 800, color: "var(--f-accent)", fontFamily: "var(--f-num-font)" }}>{usd(amt)}</div>
        <motion.button whileTap={tap} onClick={onClose} aria-label="Cancel raise" style={{ background: "none", border: "none", color: "var(--f-muted)", fontSize: 22, lineHeight: 1, cursor: "pointer", padding: "2px 6px" }}>
          ×
        </motion.button>
      </motion.div>
      <motion.div variants={betTrayRowV} style={{ position: "relative", height: 60 }}>
        <div style={{ position: "absolute", top: 0, left: 3, fontSize: 11, color: "var(--f-faint)", fontWeight: 600 }}>Min</div>
        <div style={{ position: "absolute", top: 0, right: 3, fontSize: 11, color: "var(--f-faint)", fontWeight: 600 }}>All-in</div>
        <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 34, borderRadius: 13, background: "var(--f-slider-track)", border: "1px solid var(--f-surface-border)" }} />
        <div style={{ position: "absolute", left: 4, right: 4, bottom: 0, height: 34, borderRadius: 11, overflow: "hidden" }}>
          <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: `${fillPct}%`, background: "var(--f-slider-fill)", opacity: 0.5 }} />
        </div>
        <div
          ref={trackRef}
          style={{ position: "absolute", left: 16, right: 16, bottom: 0, height: 34, cursor: "pointer", touchAction: "none" }}
          onPointerDown={(e) => { dragging.current = true; e.currentTarget.setPointerCapture(e.pointerId); fromEvent(e.clientX); }}
          onPointerMove={(e) => dragging.current && fromEvent(e.clientX)}
          onPointerUp={(e) => { dragging.current = false; e.currentTarget.releasePointerCapture(e.pointerId); }}
        >
          <div style={{ position: "absolute", bottom: 42, left: `${fillPct}%`, transform: "translateX(-50%)", background: "var(--f-bubble-bg)", color: "var(--f-bubble-ink)", fontSize: 13, fontWeight: 700, fontFamily: "var(--f-num-font)", padding: "6px 11px", borderRadius: 10, whiteSpace: "nowrap", pointerEvents: "none" }}>
            {usd(amt)}
          </div>
          <div style={{ position: "absolute", bottom: 4, left: `${fillPct}%`, transform: "translateX(-50%)", width: 28, height: 26, borderRadius: 9, background: "var(--f-thumb)", boxShadow: "0 2px 8px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.4)", pointerEvents: "none" }} />
        </div>
      </motion.div>
      <motion.div variants={betTrayRowV} style={{ display: "flex", gap: 7, marginTop: 12 }}>
        <Chip label="Min" onClick={() => setAmt(min)} />
        <Chip label="½ Pot" onClick={() => setAmt(snap(view.currentBet + (view.pot + toCall) / 2))} />
        <Chip label="Pot" onClick={() => setAmt(snap(view.currentBet + view.pot + toCall))} />
        <Chip label="All-in" onClick={() => setAmt(max)} />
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
          <div style={{ fontFamily: "var(--f-num-font)", fontSize: 42, fontWeight: 700, color: "var(--f-accent)", lineHeight: 1 }}>{usd(amt)}</div>
          <div style={{ fontSize: 11.5, color: "var(--f-faint)", marginTop: 4 }}>{deep} BB deep</div>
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
        <motion.div
          initial={{ opacity: 0, y: 12, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={snappy}
          style={{ position: "absolute", top: "50%", left: "50%", transform: "translate(-50%,-50%)", width: 430, maxWidth: "calc(100% - 32px)", zIndex: 4, background: "var(--f-elevated)", border: "1px solid var(--f-surface-border)", borderRadius: 22, padding: "28px 30px", display: "flex", flexDirection: "column", gap: 17, boxShadow: "0 30px 70px rgba(0,0,0,.5)" }}
        >
          <BuyInPanel view={view} mode="sit" />
        </motion.div>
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
            ? { width: 430, maxWidth: "calc(100% - 32px)", margin: "0 auto", borderRadius: 22, border: "1px solid var(--f-surface-border)" }
            : { borderRadius: "26px 26px 0 0", borderTop: "1px solid var(--f-surface-border)", maxWidth: 460, width: "100%", marginInline: "auto" }),
          background: "var(--f-elevated)",
          padding: desktop ? "28px 30px" : "20px 22px calc(30px + env(safe-area-inset-bottom))",
          display: "flex",
          flexDirection: "column",
          gap: 16,
          boxShadow: "0 -18px 40px rgba(0,0,0,.35)",
        }}
      >
        <BuyInPanel view={view} mode="rebuy" onDone={onClose} grabber={!desktop} />
      </motion.div>
    </div>
  );
}

// ---------------- lobby / home ----------------

/** First initial for an avatar chip. */
const initial = (name: string): string => (name.trim()[0] ?? "?").toUpperCase();

/** A player's profile picture — the image when set, else an initials chip. Falls
 *  back to initials if the image fails to load. Used at the table, lobby, and chat. */
export function Avatar({ name, url, size = 34, ring }: { name: string; url?: string | null; size?: number; ring?: boolean }) {
  const [failed, setFailed] = useState(false);
  const common: React.CSSProperties = {
    width: size,
    height: size,
    borderRadius: 99,
    flex: "none",
    border: ring ? "2px solid var(--f-elevated)" : undefined,
  };
  if (url && !failed) {
    return <img src={url} alt="" onError={() => setFailed(true)} style={{ ...common, objectFit: "cover", background: "var(--f-avatar-bg)" }} />;
  }
  return (
    <div style={{ ...common, background: "var(--f-avatar-bg)", color: "var(--f-avatar-ink)", display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 700, fontSize: Math.round(size * 0.4) }}>
      {initial(name)}
    </div>
  );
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

/** The lobby footer: your last finished session's result (kept locally). */
function LastSessionCard() {
  const last = loadLastSession();
  return (
    <div style={{ marginTop: 4, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 16, padding: "14px 16px", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
      <div>
        <div style={{ fontSize: 11, color: "var(--f-faint)", fontWeight: 700, letterSpacing: 0.6 }}>LAST SESSION</div>
        <div style={{ fontSize: 13, color: "var(--f-muted)", marginTop: 3 }}>{last ? `${last.when} · settled up` : "No sessions yet"}</div>
      </div>
      <div style={{ textAlign: "right" }}>
        <div style={{ fontFamily: "var(--f-num-font)", fontSize: 18, fontWeight: 700, color: last ? (last.net >= 0 ? "var(--f-up)" : "var(--f-down)") : "var(--f-faint)" }}>{last ? signedUsd(last.net) : "—"}</div>
        <div style={{ fontSize: 11, color: "var(--f-faint)" }}>{last ? "view →" : "play a hand"}</div>
      </div>
    </div>
  );
}

/**
 * The lobby: every live table on the server as a "LIVE NOW" card, plus starting
 * a new one and your last-session result. Each card is the join surface — take a
 * seat (→ buy-in) or watch instead — with the ⋮ menu for invite links / delete.
 */
export function Home({ desktop = false }: { desktop?: boolean }) {
  const lobby = useStore((s) => s.lobby);
  const [creating, setCreating] = useState(false);
  return (
    <div style={{ flex: 1, position: "relative", zIndex: 2, overflowY: "auto", padding: desktop ? "10px 24px 34px" : "10px 20px 28px" }}>
      <div style={{ maxWidth: desktop ? 760 : 620, margin: "0 auto", display: "flex", flexDirection: "column", gap: 18 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1.4, color: "var(--f-faint)" }}>LIVE NOW</div>
          <div style={{ fontSize: 12, color: "var(--f-muted)" }}>{lobby === null ? "Loading…" : `${lobby.length} ${lobby.length === 1 ? "table" : "tables"}`}</div>
        </div>

        <motion.div variants={staggerV} initial="initial" animate="animate" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <AnimatePresence mode="popLayout">
            {lobby !== null && lobby.length === 0 && !creating && (
              <motion.div key="empty" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} style={{ textAlign: "center", color: "var(--f-faint)", fontSize: 14, padding: "36px 0 20px" }}>
                No live tables yet — start one below.
              </motion.div>
            )}
            {(lobby ?? []).map((t) => (
              <TableCard key={t.id} t={t} />
            ))}
          </AnimatePresence>
        </motion.div>

        <div style={{ height: 1, background: "var(--f-surface-border)" }} />

        <AnimatePresence mode="wait">
          {creating ? (
            <CreateForm key="create" onClose={() => setCreating(false)} />
          ) : (
            <motion.button
              key="new"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              whileTap={tap}
              onClick={() => setCreating(true)}
              style={{ width: "100%", padding: "15px 0", borderRadius: 14, border: "1px dashed var(--f-surface-border)", cursor: "pointer", fontFamily: "inherit", fontSize: 14, fontWeight: 600, background: "transparent", color: "var(--f-ink)" }}
            >
              ＋&nbsp;&nbsp;Start a new table
            </motion.button>
          )}
        </AnimatePresence>

        <LastSessionCard />
      </div>
    </div>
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

function CreateForm({ onClose }: { onClose: () => void }) {
  // Money is in CENTS ($1 = 100). Defaults: $1/$2 blinds, $40–$200 buy-in.
  const [name, setName] = useState("");
  const [sb, setSb] = useState(100);
  const [bb, setBb] = useState(200);
  const [seats, setSeats] = useState(6);
  const [minBuy, setMinBuy] = useState(4000);
  const [maxBuy, setMaxBuy] = useState(20000);
  const [bots, setBots] = useState<BotStyle[]>([]);
  const maxBots = Math.max(0, seats - 1); // always leave a seat for the creator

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
    createTable({ name: name.trim(), smallBlind: sb, bigBlind: bb, maxSeats: seats, minBuyIn: minBuy, maxBuyIn: maxBuy, bots: seated.length ? seated : undefined });
    onClose();
  };

  return (
    <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={soft} style={{ overflow: "hidden" }}>
      <div style={{ background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 16, padding: 16 }}>
      <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 12, color: "var(--f-ink)" }}>New table</div>
      <input
        autoFocus
        value={name}
        maxLength={40}
        placeholder="Table name (e.g. Friday Night)"
        onChange={(e) => setName(e.target.value)}
        style={{ width: "100%", background: "var(--f-bg)", border: "1px solid var(--f-surface-border)", borderRadius: 11, color: "var(--f-ink)", padding: "11px 12px", fontSize: 15, outline: "none", marginBottom: 12 }}
      />
      <div style={{ display: "flex", gap: 10, marginBottom: 10 }}>
        <MoneyField label="Small blind" cents={sb} min={1} onChange={setSb} />
        <MoneyField label="Big blind" cents={bb} min={1} onChange={setBb} />
        <NumberField label="Max seats" value={seats} min={2} max={9} onChange={setSeats} />
      </div>
      <div style={{ display: "flex", gap: 10 }}>
        <MoneyField label="Min buy-in" cents={minBuy} min={1} onChange={setMinBuy} />
        <MoneyField label="Max buy-in" cents={maxBuy} min={1} onChange={setMaxBuy} />
      </div>

      {/* Optional: seat computer opponents the moment the table is created. */}
      <div style={{ marginTop: 16 }}>
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: 8 }}>
          <span style={{ fontSize: 11, color: "var(--f-faint)", fontWeight: 600 }}>Bots (optional)</span>
          <span style={{ fontSize: 11, color: "var(--f-muted)", fontFamily: "var(--f-num-font)" }}>{Math.min(bots.length, maxBots)}/{maxBots}</span>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 7 }}>
          {BOT_STYLE_META.map((m) => {
            const full = bots.length >= maxBots;
            return (
              <motion.button
                key={m.id}
                type="button"
                whileTap={full ? undefined : tap}
                disabled={full}
                onClick={() => setBots((b) => [...b, m.id])}
                title={m.blurb}
                style={{ padding: "8px 11px", borderRadius: 10, background: "transparent", border: "1px solid var(--f-surface-border)", color: "var(--f-ink)", fontSize: 12, fontWeight: 600, cursor: full ? "default" : "pointer", opacity: full ? 0.4 : 1 }}
              >
                + {m.label}
              </motion.button>
            );
          })}
        </div>
        <AnimatePresence>
          {bots.length > 0 && (
            <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10, overflow: "hidden" }}>
              {bots.map((id, i) => {
                const meta = BOT_STYLE_META.find((m) => m.id === id)!;
                return (
                  <motion.button key={i} layout type="button" whileTap={tap} onClick={() => setBots((b) => b.filter((_, j) => j !== i))} style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 9px", borderRadius: 99, background: "var(--f-acting-bg)", border: "var(--f-acting-border)", color: "var(--f-ink)", fontSize: 12, fontWeight: 600, cursor: "pointer" }}>
                    {meta.label} <span style={{ color: "var(--f-muted)", fontSize: 15, lineHeight: 1 }}>×</span>
                  </motion.button>
                );
              })}
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <AnimatePresence mode="wait">
        {err && <motion.div key={err} initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} style={{ color: "#e2726b", fontSize: 12, marginTop: 12 }}>{err}</motion.div>}
      </AnimatePresence>
      <div style={{ display: "flex", gap: 10, marginTop: 16 }}>
        <motion.button whileTap={tap} onClick={onClose} style={{ flex: 1, padding: "13px 0", borderRadius: 13, background: "transparent", border: "1px solid var(--f-surface-border)", color: "var(--f-muted)", fontSize: 14, fontWeight: 600, cursor: "pointer" }}>
          Cancel
        </motion.button>
        <div style={{ flex: 2 }}>
          <PrimaryBtn disabled={!!err} label="Create table" onClick={submit} />
        </div>
      </div>
      </div>
    </motion.div>
  );
}

function NumberField({ label, value, onChange, min = 1, max }: { label: string; value: number; onChange: (v: number) => void; min?: number; max?: number }) {
  const num = useNumericInput(value, onChange, min, max);
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 5, flex: 1, minWidth: 88 }}>
      <span style={{ fontSize: 11, color: "var(--f-faint)", fontWeight: 600 }}>{label}</span>
      <input
        {...num}
        style={{ width: "100%", background: "var(--f-bg)", border: "1px solid var(--f-surface-border)", borderRadius: 10, color: "var(--f-ink)", padding: "10px 11px", fontSize: 14, fontFamily: "var(--f-num-font)", outline: "none" }}
      />
    </label>
  );
}

/** A labeled DOLLAR field (stored as cents) with a leading $ — for blinds + buy-ins. */
function MoneyField({ label, cents, onChange, min = 1, max }: { label: string; cents: number; onChange: (c: number) => void; min?: number; max?: number }) {
  const m = useMoneyInput(cents, onChange, min, max);
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 5, flex: 1, minWidth: 88 }}>
      <span style={{ fontSize: 11, color: "var(--f-faint)", fontWeight: 600 }}>{label}</span>
      <div style={{ display: "flex", alignItems: "center", background: "var(--f-bg)", border: "1px solid var(--f-surface-border)", borderRadius: 10 }}>
        <span style={{ paddingLeft: 11, color: "var(--f-faint)", fontSize: 14, fontFamily: "var(--f-num-font)" }}>$</span>
        <input
          {...m}
          style={{ width: "100%", minWidth: 0, background: "transparent", border: "none", color: "var(--f-ink)", padding: "10px 11px 10px 3px", fontSize: 14, fontFamily: "var(--f-num-font)", outline: "none" }}
        />
      </div>
    </label>
  );
}

// ---------------- settings / theme picker ----------------

/** Your profile: avatar (tap to replace), unique username, and sign-out. */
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

  const doLogout = async () => {
    await logout();
    location.href = "/";
  };

  const input: React.CSSProperties = { flex: 1, minWidth: 0, background: "var(--f-bg)", border: "1px solid var(--f-surface-border)", borderRadius: 10, color: "var(--f-ink)", padding: "10px 12px", fontSize: 14, outline: "none" };

  return (
    <>
      <div style={{ fontSize: 12, color: "var(--f-muted)", margin: "16px 0 12px" }}>Profile</div>
      <div style={{ display: "flex", alignItems: "center", gap: 14, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 16, padding: 14 }}>
        <button onClick={() => fileRef.current?.click()} title="Change photo" style={{ padding: 0, border: "none", background: "none", cursor: "pointer", position: "relative", lineHeight: 0 }}>
          <Avatar name={me.username ?? me.email} url={me.avatarUrl} size={56} ring />
          <span style={{ position: "absolute", right: -2, bottom: -2, width: 20, height: 20, borderRadius: 99, background: "var(--f-accent)", color: "var(--f-accent-ink)", fontSize: 11, display: "flex", alignItems: "center", justifyContent: "center", border: "2px solid var(--f-elevated)" }}>✎</span>
        </button>
        <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" onChange={onPickFile} style={{ display: "none" }} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: "var(--f-ink)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{me.email}</div>
          <div style={{ fontSize: 11, color: "var(--f-faint)", marginTop: 2 }}>Tap your photo to change it</div>
        </div>
      </div>
      <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
        <input value={username} maxLength={20} placeholder="username" onChange={(e) => setUsername(e.target.value)} style={input} />
        <motion.button whileTap={dirty ? tap : undefined} disabled={!dirty || busy} onClick={saveUsername} style={{ padding: "0 16px", borderRadius: 10, border: "none", background: dirty ? "var(--f-primary)" : "var(--f-surface)", color: dirty ? "var(--f-primary-ink)" : "var(--f-faint)", fontSize: 13, fontWeight: 700, cursor: dirty ? "pointer" : "default" }}>
          Save
        </motion.button>
      </div>
      {msg && <div style={{ fontSize: 12, marginTop: 8, color: msg.ok ? "var(--f-status)" : "#e2726b" }}>{msg.text}</div>}
      <button onClick={doLogout} style={{ marginTop: 12, width: "100%", padding: 12, borderRadius: 12, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", color: "var(--f-muted)", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
        Sign out
      </button>
    </>
  );
}

export function Settings({ current, onPick, onClose, view }: { current: ThemeId; onPick: (id: ThemeId) => void; onClose: () => void; view?: TableView | null }) {
  const swatch = (id: ThemeId): React.CSSProperties => {
    if (id === "neon") return { background: "radial-gradient(120% 90% at 50% 0%,#0d1a22,#05060a)", border: "1px solid rgba(34,211,238,.3)" };
    if (id === "luxe") return { background: "radial-gradient(120% 90% at 50% 20%,#15543f,#061a12)", border: "1px solid rgba(212,175,55,.35)" };
    return { background: "#f3f3f0", border: "1px solid #e3e3de" };
  };
  const isHost = !!view?.isHost;
  return (
    <div style={{ flex: 1, position: "relative", zIndex: 2, padding: "8px 20px 24px", overflowY: "auto" }}>
      <div style={{ fontSize: 26, fontWeight: 700, letterSpacing: -0.5, margin: "6px 0 4px", fontFamily: "var(--f-brand-font)", fontStyle: "var(--f-brand-style)", color: "var(--f-brand-color)" }}>
        Settings
      </div>

      <ProfileSection />

      {/* Host-only table controls (only shown while seated at a table you own). */}
      {isHost && view && (
        <>
          <div style={{ fontSize: 12, color: "var(--f-muted)", margin: "16px 0 12px" }}>Table</div>
          {/* "Ending" covers both the announced-last-hand and already-ended states;
              tapping in either clears it (resumes play), so the session end is never
              a dead-end — the host can always change their mind. */}
          {(() => {
            const ending = view.lastCall || view.sessionEnded;
            return (
              <motion.button
                whileTap={tap}
                onClick={() => lastHand(!ending)}
                style={{ display: "flex", alignItems: "center", gap: 14, width: "100%", padding: 14, borderRadius: 16, textAlign: "left", cursor: "pointer", background: ending ? "var(--f-acting-bg)" : "var(--f-surface)", border: ending ? "var(--f-acting-border)" : "1px solid var(--f-surface-border)" }}
              >
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: ending ? "var(--f-accent)" : "var(--f-ink)" }}>
                    {view.sessionEnded ? "Session ended" : view.lastCall ? "Last hand called" : "Call last hand"}
                  </div>
                  <div style={{ fontSize: 11, color: "var(--f-muted)", marginTop: 2 }}>
                    {view.sessionEnded
                      ? "That was the final hand. Tap to resume playing."
                      : view.lastCall
                        ? "The final hand is set. Tap to cancel and keep playing."
                        : "End the session after the current (or next) hand."}
                  </div>
                </div>
                <div style={{ width: 22, height: 22, borderRadius: 99, flex: "none", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 13, fontWeight: 800, background: ending ? "var(--f-accent)" : "transparent", color: "var(--f-accent-ink)", border: ending ? "none" : "1px solid var(--f-surface-border)" }}>
                  {ending ? "✓" : ""}
                </div>
              </motion.button>
            );
          })()}
        </>
      )}

      <div style={{ fontSize: 12, color: "var(--f-muted)", margin: "20px 0 20px" }}>Table theme</div>
      <motion.div variants={staggerV} initial="initial" animate="animate" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {(Object.keys(THEMES) as ThemeId[]).map((id) => (
          <motion.button key={id} variants={itemV} whileTap={tap} whileHover={{ scale: 1.01 }} onClick={() => onPick(id)} style={{ display: "flex", alignItems: "center", gap: 14, padding: 12, borderRadius: 16, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", cursor: "pointer", textAlign: "left" }}>
            <div style={{ width: 64, height: 48, borderRadius: 10, flex: "none", ...swatch(id) }} />
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: "var(--f-ink)" }}>{THEMES[id].label}</div>
              <div style={{ fontSize: 11, color: "var(--f-muted)" }}>{THEMES[id].sub}</div>
            </div>
            <AnimatePresence>
              {current === id && (
                <motion.div key="check" initial={{ scale: 0, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0, opacity: 0 }} transition={snappy} style={{ width: 22, height: 22, borderRadius: 99, background: "var(--f-accent)", color: "var(--f-accent-ink)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 13, fontWeight: 800 }}>✓</motion.div>
              )}
            </AnimatePresence>
          </motion.button>
        ))}
      </motion.div>
      <div style={{ marginTop: 26 }}>
        <PrimaryBtn label="Back to table" onClick={onClose} />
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
      <div style={{ width: 30, height: 30, borderRadius: 999, background: "var(--f-avatar-bg)", color: "var(--f-avatar-ink)", display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 700, fontSize: 12, flexShrink: 0 }}>{initial(t.from)}</div>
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
      <div style={{ width: 34, height: 34, borderRadius: 999, background: "var(--f-avatar-bg)", color: "var(--f-avatar-ink)", display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 700, fontSize: 13, flexShrink: 0 }}>{initial(name)}</div>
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

  // Remember your result locally for the lobby's "last session" footer.
  useEffect(() => {
    if (!view.sessionEnded) return;
    const you = s.players.find((p) => p.isYou);
    if (you) saveLastSession(you.net);
  }, [view.sessionEnded, s.players]);

  const settledCount = s.transfers.filter((_, i) => paid.has(i)).length;
  const remaining = s.transfers.reduce((a, t, i) => (paid.has(i) ? a : a + t.amount), 0);
  const footerLeft = `${settledCount} of ${s.transfers.length} settled`;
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
        {s.transfers.map((t, i) => (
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
              {s.players.map((p, i) => (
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
    <div style={{ flex: 1, position: "relative", zIndex: 2, padding: "8px 20px 24px", overflowY: "auto", display: "flex", flexDirection: "column", gap: 16 }}>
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
    <div style={{ flex: 1, position: "relative", zIndex: 2, padding: "8px 20px 24px", overflowY: "auto", display: "flex", flexDirection: "column", gap: 16 }}>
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
  const freeSeat = Array.from({ length: view.maxSeats }, (_, i) => i).find((n) => !occupied.has(n));
  const canAdd = freeSeat !== undefined && !view.sessionEnded;
  const buyIn = Math.min(view.maxBuyIn, Math.max(view.minBuyIn, view.bigBlind * 100));
  const seats = [...view.seats].sort((a, b) => a.seatNo - b.seatNo);
  return (
    <>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1.2, color: "var(--f-faint)" }}>PLAYERS · {view.seats.length}</span>
        {canAdd && (
          <motion.button whileTap={tap} onClick={() => setAdding((o) => !o)} style={{ border: "none", background: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 12.5, fontWeight: 600, color: "var(--f-accent)" }}>
            {adding ? "Done" : "＋ Add bot"}
          </motion.button>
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
            <Avatar name={s.name} url={s.avatarUrl} size={32} />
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
        <div style={{ flex: 1, position: "relative" }}>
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
    <div style={{ flex: 1, position: "relative", zIndex: 2, padding: "8px 20px 24px", overflowY: "auto", display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ fontSize: 19, fontWeight: 800, letterSpacing: -0.3 }}>Host controls</div>
      <HostControlsBody view={view} onSettle={onSettle} />
    </div>
  );
}

// ---------------- table chat ----------------

/** One chat line — your own messages right-aligned in an accent bubble. */
function ChatBubble({ m }: { m: TableView["chat"][number] }) {
  const mine = m.isYou;
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: mine ? "flex-end" : "flex-start", gap: 2 }}>
      <span style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 10.5, fontWeight: 700, color: mine ? "var(--f-accent)" : "var(--f-muted)", padding: "0 6px" }}>
        {!mine && <Avatar name={m.name} url={m.avatarUrl} size={16} />}
        {mine ? "You" : m.name}
      </span>
      <div style={{ maxWidth: "82%", padding: "8px 12px", borderRadius: mine ? "14px 14px 4px 14px" : "14px 14px 14px 4px", background: mine ? "var(--f-accent)" : "var(--f-surface)", color: mine ? "var(--f-accent-ink)" : "var(--f-ink)", border: mine ? "none" : "1px solid var(--f-surface-border)", fontSize: 14, lineHeight: 1.35, wordBreak: "break-word", whiteSpace: "pre-wrap" }}>
        {m.text}
      </div>
    </div>
  );
}

/**
 * Table chat: a floating toggle (top-right, with an unread badge) opening a
 * message panel — a bottom sheet on mobile, a right drawer on desktop. Messages
 * ride the table view broadcast (view.chat), so there's no separate socket state.
 */
export function TableChat({ view, desktop = false }: { view: TableView; desktop?: boolean }) {
  const messages = view.chat ?? [];
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [seen, setSeen] = useState(messages.length);
  const listRef = useRef<HTMLDivElement>(null);
  const unread = open ? 0 : Math.max(0, messages.length - seen);

  // Catch "seen" up while open, and keep the list pinned to the newest message.
  useEffect(() => {
    if (open) setSeen(messages.length);
  }, [open, messages.length]);
  useEffect(() => {
    if (open && listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [open, messages.length]);

  const send = () => {
    const t = text.trim();
    if (!t) return;
    sendChat(t);
    setText("");
  };

  return (
    <>
      <motion.button
        whileTap={tap}
        onClick={() => setOpen((o) => !o)}
        aria-label="Table chat"
        style={{ position: "absolute", top: 58, right: 14, zIndex: 7, width: 40, height: 40, borderRadius: 99, background: open ? "var(--f-accent)" : "var(--f-surface)", border: open ? "none" : "1px solid var(--f-surface-border)", color: open ? "var(--f-accent-ink)" : "var(--f-ink)", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 17, boxShadow: "0 4px 14px rgba(0,0,0,.35)" }}
      >
        💬
        {unread > 0 && (
          <span style={{ position: "absolute", top: -4, right: -4, minWidth: 18, height: 18, padding: "0 4px", borderRadius: 99, background: "var(--f-down)", color: "#fff", fontSize: 10, fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center", border: "2px solid var(--f-elevated)" }}>
            {unread > 9 ? "9+" : unread}
          </span>
        )}
      </motion.button>

      <AnimatePresence>
        {open && (
          <>
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setOpen(false)} style={{ position: "absolute", inset: 0, zIndex: 8, background: "rgba(0,0,0,.4)" }} />
            <motion.div
              initial={desktop ? { opacity: 0, x: 24 } : { y: "100%" }}
              animate={desktop ? { opacity: 1, x: 0 } : { y: 0 }}
              exit={desktop ? { opacity: 0, x: 24 } : { y: "100%" }}
              transition={snappy}
              style={{
                position: "absolute",
                zIndex: 9,
                display: "flex",
                flexDirection: "column",
                background: "var(--f-elevated)",
                border: "1px solid var(--f-surface-border)",
                boxShadow: "0 -18px 46px rgba(0,0,0,.45)",
                ...(desktop
                  ? { top: 0, right: 0, bottom: 0, width: 340 }
                  : { left: 0, right: 0, bottom: 0, height: "62%", borderRadius: "20px 20px 0 0" }),
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 16px", borderBottom: "1px solid var(--f-surface-border)", flex: "none" }}>
                <span style={{ fontSize: 15, fontWeight: 800, letterSpacing: -0.2 }}>Table chat</span>
                <motion.button whileTap={tap} onClick={() => setOpen(false)} aria-label="Close chat" style={{ background: "none", border: "none", color: "var(--f-muted)", fontSize: 22, lineHeight: 1, cursor: "pointer", padding: "2px 6px" }}>
                  ×
                </motion.button>
              </div>
              <div ref={listRef} style={{ flex: 1, overflowY: "auto", padding: "12px 14px", display: "flex", flexDirection: "column", gap: 8 }}>
                {messages.length === 0 ? (
                  <div style={{ margin: "auto", color: "var(--f-faint)", fontSize: 13, textAlign: "center" }}>No messages yet — say hi 👋</div>
                ) : (
                  messages.map((m) => <ChatBubble key={m.id} m={m} />)
                )}
              </div>
              <div style={{ display: "flex", gap: 8, padding: "12px 14px calc(14px + env(safe-area-inset-bottom))", borderTop: "1px solid var(--f-surface-border)", flex: "none" }}>
                <input
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && send()}
                  placeholder="Message the table…"
                  maxLength={280}
                  style={{ flex: 1, minWidth: 0, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 12, color: "var(--f-ink)", padding: "11px 13px", fontSize: 14, outline: "none" }}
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

// ---------------- primitives ----------------

function DockWrap({ children }: { children: React.ReactNode }) {
  return (
    <motion.div
      className="felt-dock"
      variants={dockV}
      initial="initial"
      animate="animate"
      style={{
        position: "relative",
        zIndex: 3,
        // Safe-area: in the installed PWA the action row must clear the iPhone
        // home-indicator swipe zone (mis-taps on Fold/Call are unforgivable).
        padding: "14px 16px calc(24px + env(safe-area-inset-bottom))",
        // A stable floor: the common in-hand states (waiting row ↔ action row ↔
        // compact award line) must render at the SAME height — the felt above is
        // %-positioned, so any dock height change shifts every seat/pot/chip.
        // 90px = 14 top pad + 48 action row + 24 bottom pad + button borders.
        minHeight: "calc(90px + env(safe-area-inset-bottom))",
        background: "var(--f-dock-fade)",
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
          ? { display: "block", width: "fit-content", margin: "0 auto", padding: "15px 48px", borderRadius: 999, background: "var(--f-primary)", color: "var(--f-primary-ink)", border: "none", fontSize: 15, fontWeight: 700, letterSpacing: 0.2, cursor: disabled ? "default" : "pointer", boxShadow: "var(--f-primary-shadow)", opacity: disabled ? 0.5 : 1, transition: "opacity .18s ease" }
          : { width: grow ? undefined : "100%", flex: grow ? 1.2 : undefined, padding: "14px 0", borderRadius: 14, background: "var(--f-primary)", color: "var(--f-primary-ink)", border: "none", fontSize: 15, fontWeight: 700, cursor: disabled ? "default" : "pointer", boxShadow: "var(--f-primary-shadow)", opacity: disabled ? 0.5 : 1, transition: "opacity .18s ease" }
      }
    >
      {label}
    </motion.button>
  );
}

function SecondaryBtn({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <motion.button whileTap={tap} onClick={onClick} style={{ flex: 1, padding: "14px 0", borderRadius: 13, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", color: "var(--f-ink)", fontSize: 14, fontWeight: 600, cursor: "pointer" }}>
      {label}
    </motion.button>
  );
}

function Chip({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <motion.button whileTap={tap} onClick={onClick} style={{ flex: 1, padding: "9px 0", borderRadius: 9, background: "transparent", border: "1px solid var(--f-surface-border)", color: "var(--f-ink)", fontSize: 12, fontWeight: 600, cursor: "pointer" }}>
      {label}
    </motion.button>
  );
}
