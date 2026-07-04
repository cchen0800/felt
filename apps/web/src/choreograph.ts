import type { SeatView, TableView } from "@kig/protocol";

/**
 * Choreography: turn a jump between two server snapshots into a *staircase* of
 * intermediate views played on a timeline, so the table reads move-by-move
 * instead of everything landing on one frame.
 *
 * The client is snapshot-only — the server sends whole `TableView`s and every
 * component animates declaratively toward whatever is in the store. Rather than
 * add a parallel animation queue, we exploit that: by feeding the store a short
 * sequence of *valid intermediate* views (with holds between them), the existing
 * card-deal / chip-sweep / count-up animations play in sequence for free.
 *
 * The headline case is the all-in run-out: the engine deals the whole remaining
 * board in one atomic step and the server sends a single `complete` snapshot, so
 * the client must reconstruct turn → river → reveal → award itself.
 */

export type Step = { view: TableView; delayBefore: number };

// Beats (ms). `street` matches the existing flop-deal pace so a run-out feels
// like a normal deal; `reveal` lets hands sit face-up before the pot is pushed.
// `fold`/`check` are longer than a normal `action` so the quiet moves (a muck
// sliding into the felt, a knock-and-check) get a moment before the turn passes.
// `award` is the hold AFTER a choreographed completion's final frame lands — the
// pot slide (550+950ms, components.tsx AWARD) plus the stack count-up need to
// play before a queued next-hand view is allowed to flush (socket.ts play()).
export const BEAT = { street: 1000, reveal: 1200, action: 360, check: 650, fold: 750, award: 2200 } as const;

/** Hide every non-hero player's hole cards (they fall back to card backs). */
function backsOnly(seats: SeatView[]): SeatView[] {
  return seats.map((s) => (s.isYou ? s : { ...s, holeCards: null, handRank: null }));
}

/** Drop every seat's "to act" highlight + clock — a quiet, nobody-on-the-clock frame. */
function unlit(seats: SeatView[]): SeatView[] {
  return seats.map((s) => ({ ...s, isToAct: false }));
}

/**
 * Show each winning seat's PRE-award stack on an intermediate (payouts-stripped)
 * frame. The engine credits `winner.stack` on the same atomic `complete` snapshot
 * it sets `payouts`, so `next.seats[*].stack` is ALREADY the post-award total. The
 * reveal/run-out frames below strip `payouts` but reuse `next.seats`, so without
 * this a winner's stack would flash its final (inflated) total during the run-out /
 * showdown reveal, then visibly snap back down when the real award frame lands and
 * the count-up begins. Deflating by the pending payout keeps the pre-award value on
 * screen until the award frame, so the number only ever moves up, once.
 */
function preAward(seats: SeatView[], payouts: TableView["payouts"]): SeatView[] {
  if (!payouts) return seats;
  return seats.map((s) => {
    const won = payouts[String(s.seatNo)] ?? 0;
    return won > 0 ? { ...s, stack: s.stack - won } : s;
  });
}

/**
 * One frame of a run-out. `boardLen` truncates the community cards; `holdStreet`
 * pins `street` to the pre-run-out value so FeltCenter's sweep (keyed on a street
 * change) does NOT fire until the final award frame. `reveal` flips hands up;
 * `result` is only true for the terminal frame (payouts + winner glow + sweep).
 */
function runoutFrame(next: TableView, boardLen: number, holdStreet: string, reveal: boolean): TableView {
  return {
    ...next,
    board: next.board.slice(0, boardLen),
    phase: "playing",
    street: holdStreet,
    payouts: undefined,
    toActSeat: null,
    deadlineTs: null,
    seats: preAward(unlit(reveal ? next.seats : backsOnly(next.seats)), next.payouts),
  };
}

/**
 * Diff two consecutive server views into a play-script. `prev` is the last REAL
 * view committed to the store (never an intermediate). Returns a list of frames
 * with the delay to wait *before* showing each — the first entry's delay is the
 * opening beat. Anything not worth choreographing collapses to a single frame.
 */
export function deriveScript(prev: TableView | null, next: TableView): Step[] {
  const single: Step[] = [{ view: next, delayBefore: 0 }];
  // No history, a different table, or a brand-new hand → just show it. (A new
  // hand resets the board and re-runs the seat-by-seat deal animation on its own.)
  if (!prev || prev.tableId !== next.tableId || prev.handNo !== next.handNo) return single;

  const added = next.board.length - prev.board.length;
  const complete = next.phase === "complete";
  const contested = next.seats.filter((s) => s.status !== "folded").length > 1;

  // The reveal/award staircases below choreograph the TRANSITION into a completed
  // hand. A view arriving while the hand already sits complete (chat, a top-up,
  // a host toggle) must NOT replay them — the preAward frames would visibly dip
  // the winner's stack back down and re-run the award.
  const wasComplete = prev.phase === "complete";

  // All-in run-out: the hand completes contested with the board having jumped.
  // Reveal each remaining street on its own beat, flip hands up, then award.
  if (complete && !wasComplete && contested && added > 0) {
    const hold = prev.street;
    const steps: Step[] = [];
    for (const L of [3, 4]) {
      if (L > prev.board.length && L < 5) steps.push({ view: runoutFrame(next, L, hold, false), delayBefore: BEAT.street });
    }
    steps.push({ view: runoutFrame(next, 5, hold, true), delayBefore: BEAT.street }); // river card + hands
    steps.push({ view: next, delayBefore: BEAT.reveal }); // sweep pot + award
    return steps;
  }

  // Check-down showdown (board already full): show the hands, beat, then award.
  if (complete && !wasComplete && contested && added === 0) {
    return [
      { view: { ...next, payouts: undefined, seats: preAward(unlit(next.seats), next.payouts) }, delayBefore: 0 },
      { view: next, delayBefore: BEAT.reveal },
    ];
  }

  // Normal single street (flop/turn/river dealt, betting still to come): hold one
  // beat on the just-finished round, then reveal the card(s). (Existing behavior.)
  if (added > 0 && !complete) return [{ view: next, delayBefore: BEAT.street }];

  // A betting action mid-round: land the chip/stack/badge with nobody lit, then a
  // short beat later move the spotlight to the next player — so the move registers
  // before the clock jumps away.
  const turnMoved = prev.toActSeat !== next.toActSeat;
  if (!complete && added === 0 && turnMoved && prev.toActSeat !== null) {
    // Hold the "action landed" frame longer for a fold (cards muck) or a check.
    const kind = next.seats.find((s) => s.seatNo === prev.toActSeat)?.lastAction?.kind;
    const beat = kind === "fold" ? BEAT.fold : kind === "check" ? BEAT.check : BEAT.action;
    // Frame 1 deliberately keeps `next.legal`: if the turn passed to the hero,
    // the action buttons appear one beat before the spotlight. That's fine —
    // socket.act() validates taps against the latest REAL view (not this frame),
    // so a tap during the beat counts and fast-forwards the script.
    return [
      { view: { ...next, toActSeat: null, deadlineTs: null, seats: unlit(next.seats) }, delayBefore: 0 },
      { view: next, delayBefore: beat },
    ];
  }

  return single;
}
