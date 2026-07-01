import {
  buildPots,
  chips,
  legalActions,
  potsTotal,
  type Action,
  type Contribution,
  type HandState,
} from "@felt/engine";

/**
 * The invariant checker. These are the properties a correct NLH engine must
 * NEVER violate, asserted against the engine's own `HandState` after every
 * action (and once right after the hand is created). A violation is a real bug
 * — either in the engine or, if the checker itself is wrong, in this file, so
 * the checker is unit-tested against deliberately corrupted states.
 *
 * Rule assumptions cited where a check encodes a poker rule:
 *  - Chips are conserved: no hand creates or destroys chips (fundamental).
 *  - Committed chips move from stacks into the pot and are fully returned as
 *    payouts at completion; stacks only change at hand boundaries.
 *  - `toAct` may only reference a seat that can still act (status "active");
 *    folded and all-in seats never act (docs/PLAN.md §6.3).
 *  - Raise bounds: minRaiseTo = currentBet + lastFullRaise; a short all-in is
 *    the only legal raise below that (docs/PLAN.md §6.4, audit C1/C2/C3).
 */
export interface Violation {
  code: string;
  message: string;
  seat?: number;
}

export interface HandContext {
  /** Sum of all seats' stacks BEFORE blinds — the conserved total for the hand. */
  startingTotal: bigint;
  /** Max actions before we call the hand non-terminating. */
  actionLimit: number;
}

const sumStacks = (s: HandState): bigint => s.players.reduce((a, p) => a + p.stack, 0n);
const sumCommitted = (s: HandState): bigint => s.players.reduce((a, p) => a + p.committedTotal, 0n);

function contribsOf(s: HandState): Contribution[] {
  return s.players.map((p) => ({
    seat: p.seat,
    committed: chips(p.committedTotal),
    folded: p.status === "folded",
  }));
}

/**
 * Check the full state after an action (or after createHand). `actionsApplied`
 * is used only for the termination bound.
 */
export function checkState(s: HandState, ctx: HandContext, actionsApplied: number): Violation[] {
  const v: Violation[] = [];
  const complete = s.street === "complete";

  // 1. No negative stacks / commitments.
  for (const p of s.players) {
    if (p.stack < 0n) v.push({ code: "NEGATIVE_STACK", message: `seat ${p.seat} stack ${p.stack}`, seat: p.seat });
    if (p.committedThisRound < 0n || p.committedTotal < 0n)
      v.push({ code: "NEGATIVE_COMMIT", message: `seat ${p.seat} committed <0`, seat: p.seat });
    if (p.committedThisRound > p.committedTotal)
      v.push({ code: "COMMIT_ROUND_EXCEEDS_TOTAL", message: `seat ${p.seat}`, seat: p.seat });
  }

  // 2. Chips conserved. DURING a hand the money is split between stacks and the
  //    pot; AT completion payouts have returned it all to stacks (committedTotal
  //    is left as a stale record, so it must NOT be double-counted).
  const pot = sumCommitted(s);
  const accounted = sumStacks(s) + (complete ? 0n : pot);
  if (accounted !== ctx.startingTotal)
    v.push({
      code: "CHIPS_NOT_CONSERVED",
      message: `accounted ${accounted} != starting ${ctx.startingTotal} (street=${s.street})`,
    });

  // 3. Pot/side-pot accounting never creates or loses chips: the layered pots
  //    must sum to exactly the total committed.
  const built = potsTotal(buildPots(contribsOf(s))) as bigint;
  if (built !== pot)
    v.push({ code: "POT_LAYER_MISMATCH", message: `buildPots total ${built} != committed ${pot}` });

  // 4. toAct references a live, actable seat — or is null.
  if (s.toAct !== null) {
    if (complete) v.push({ code: "TOACT_ON_COMPLETE", message: `toAct ${s.toAct} but hand complete` });
    const actor = s.players.find((p) => p.seat === s.toAct);
    if (!actor) v.push({ code: "TOACT_UNKNOWN_SEAT", message: `toAct ${s.toAct} not seated` });
    else if (actor.status !== "active")
      v.push({ code: "TOACT_NOT_ACTIVE", message: `toAct seat ${s.toAct} is ${actor.status}`, seat: s.toAct });
  }

  // 5. legalActions must be internally consistent for whoever is to act.
  if (s.toAct !== null && !complete) {
    const la = legalActions(s);
    if (!la) v.push({ code: "NO_LEGAL_ACTIONS", message: `toAct ${s.toAct} but legalActions null` });
    else {
      if (la.minRaiseTo > la.maxRaiseTo)
        v.push({ code: "RAISE_BOUNDS_INVERTED", message: `min ${la.minRaiseTo} > max ${la.maxRaiseTo}`, seat: la.seat });
      if (la.callAmount < 0n) v.push({ code: "NEGATIVE_CALL", message: `call ${la.callAmount}`, seat: la.seat });
      if (la.canCheck && la.callAmount !== 0n)
        v.push({ code: "CHECK_WITH_CALL", message: `canCheck but callAmount ${la.callAmount}`, seat: la.seat });
    }
  }

  // 6. Completion: payouts fully and correctly distribute the pot.
  if (complete) {
    const payouts = Object.entries(s.payouts);
    const paid = payouts.reduce((a, [, amt]) => a + amt, 0n);
    if (paid !== pot)
      v.push({ code: "PAYOUT_SUM_MISMATCH", message: `payouts ${paid} != pot ${pot}` });
    if (sumStacks(s) !== ctx.startingTotal)
      v.push({ code: "FINAL_STACK_MISMATCH", message: `final stacks ${sumStacks(s)} != starting ${ctx.startingTotal}` });
    for (const [seatStr, amt] of payouts) {
      const seat = Number(seatStr);
      if (amt <= 0n) v.push({ code: "NONPOSITIVE_PAYOUT", message: `seat ${seat} paid ${amt}`, seat });
      const p = s.players.find((pp) => pp.seat === seat);
      if (p && p.status === "folded")
        v.push({ code: "FOLDED_SEAT_PAID", message: `folded seat ${seat} received ${amt}`, seat });
    }
  }

  // 7. Termination bound.
  if (!complete && actionsApplied >= ctx.actionLimit)
    v.push({ code: "HAND_NOT_TERMINATING", message: `${actionsApplied} actions, still ${s.street}` });

  return v;
}

/**
 * Check that a specific action about to be applied is legal for the seat to act
 * (folded/all-in seats must never act; raises must obey the reported bounds).
 * Run BEFORE applyAction so an engine that accepts an illegal action is caught.
 */
export function checkActionLegal(s: HandState, action: Action): Violation[] {
  const v: Violation[] = [];
  if (s.toAct === null) {
    v.push({ code: "ACTION_WITH_NO_TOACT", message: `applying ${action.kind} with toAct null` });
    return v;
  }
  const actor = s.players.find((p) => p.seat === s.toAct)!;
  if (actor.status !== "active")
    v.push({ code: "INACTIVE_ACTED", message: `${actor.status} seat ${actor.seat} acted`, seat: actor.seat });

  const la = legalActions(s);
  if (!la) {
    v.push({ code: "NO_LEGAL_ACTIONS", message: `no legalActions for seat ${s.toAct}` });
    return v;
  }
  switch (action.kind) {
    case "fold":
      if (!la.canFold) v.push({ code: "ILLEGAL_FOLD", message: `seat ${la.seat}`, seat: la.seat });
      break;
    case "check":
      if (!la.canCheck) v.push({ code: "ILLEGAL_CHECK", message: `seat ${la.seat} cannot check`, seat: la.seat });
      break;
    case "call":
      if (!la.canCall) v.push({ code: "ILLEGAL_CALL", message: `seat ${la.seat} nothing to call`, seat: la.seat });
      break;
    case "raise": {
      const to = BigInt(action.to);
      if (!la.canRaise) v.push({ code: "ILLEGAL_RAISE", message: `seat ${la.seat} cannot raise`, seat: la.seat });
      if (to > la.maxRaiseTo) v.push({ code: "RAISE_OVER_MAX", message: `to ${to} > max ${la.maxRaiseTo}`, seat: la.seat });
      if (to < la.minRaiseTo && to !== la.maxRaiseTo)
        v.push({ code: "RAISE_UNDER_MIN", message: `to ${to} < min ${la.minRaiseTo} (not a short all-in)`, seat: la.seat });
      break;
    }
  }
  return v;
}
