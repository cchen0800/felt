import { writeFileSync } from "node:fs";
import {
  applyAction,
  buildPots,
  chips,
  createHand,
  FULL_DECK,
  legalActions,
  potsTotal,
  runOut,
  shuffle,
  type Action,
  type Card,
  type Contribution,
  type CreateHandOptions,
  type HandState,
} from "@kig/engine";
import { Table, type TableConfig } from "@kig/server/game/table";
import { assignBots, type Bot } from "./bots";
import {
  formatConsole,
  renderReport,
  summarize,
  writeReport,
  type HandRecord,
  type RecordedViolation,
  type SerAction,
  type SessionResult,
} from "./critique";
import { checkActionLegal, checkState, type HandContext, type Violation } from "./invariants";
import { Rng } from "./rng";

const SB = 1n;
const BB = 2n;
const CONFIG = { smallBlind: 1, bigBlind: 2 };

export interface SessionOptions {
  seed: number;
  /** Max players; each hand seats 2..players (seeded) to cover heads-up → full-ring. */
  players: number;
  hands: number;
  actionLimit: number;
  stopOnViolation: boolean;
  timeoutProb: number;
  generatedAt: string;
}

const ser = (a: Action): SerAction => ({
  kind: a.kind,
  to: a.kind === "raise" ? BigInt(a.to).toString() : undefined,
});

const contribsOf = (s: HandState): Contribution[] =>
  s.players.map((p) => ({ seat: p.seat, committed: chips(p.committedTotal), folded: p.status === "folded" }));

/**
 * Randomized starting stack (in chips). Deliberately skewed toward short and
 * uneven stacks so all-ins, blind all-ins, and nested side pots happen often —
 * these are the fragile paths the critique prioritizes.
 */
function drawStack(rng: Rng): bigint {
  const roll = rng.float();
  if (roll < 0.12) return rng.bigintBetween(1n, BB * 2n); // 1..4 — blind / short all-ins
  if (roll < 0.45) return rng.bigintBetween(BB * 3n, BB * 15n); // 6..30 — frequent all-ins
  return rng.bigintBetween(BB * 20n, BB * 150n); // 40..300 — normal
}

/** Flags describing which scenarios a completed hand exercised (for coverage). */
function coverageFlags(
  s: HandState,
  playerCount: number,
  steps: number,
  sidePotCount: number,
  shortAllInNoReopen: boolean,
  blindAllIn: boolean,
  timeoutForced: boolean,
): string[] {
  const flags: string[] = [];
  if (playerCount === 2) flags.push("headsup");
  if (blindAllIn) flags.push("blind-allin");
  if (steps === 0 && s.street === "complete") flags.push("immediate-settle");
  if (shortAllInNoReopen) flags.push("short-allin-no-reopen");
  if (timeoutForced) flags.push("timeout-forced");

  const nonFolded = s.players.filter((p) => p.status !== "folded");
  if (s.street === "complete") flags.push(nonFolded.length <= 1 ? "uncontested" : "showdown");
  if (s.players.filter((p) => p.status === "allin").length >= 3) flags.push("allin-3plus");
  if (sidePotCount >= 2) flags.push("sidepot");

  const winners = Object.keys(s.payouts);
  if (winners.length > 1) {
    flags.push("multi-winner");
    const pot = s.players.reduce((a, p) => a + p.committedTotal, 0n);
    if (pot % BigInt(winners.length) !== 0n) flags.push("odd-chip");
  }

  // Phase-2 feature coverage (read straight off the completed state).
  if (s.bombPot) flags.push(s.bombPot.mode === "river" ? "bomb-river" : "bomb-flop");
  if (s.straddleSeat !== null) flags.push("straddle");
  if (s.runs >= 2) flags.push("run-it-twice");
  return flags;
}

// ---------------------------------------------------------------------------
// Pure-engine self-play (the primary loop)
// ---------------------------------------------------------------------------

function playHandEngine(rng: Rng, handNo: number, playersMax: number, actionLimit: number, stopOnViolation: boolean): HandRecord {
  const k = rng.intBetween(2, playersMax);
  const stacks = Array.from({ length: k }, () => drawStack(rng));
  const seatsInput = stacks.map((stack, seat) => ({ seat, stack }));
  const button = handNo % k;
  const bots: Bot[] = assignBots(rng, k);
  const deck = shuffle(FULL_DECK, rng.randomInt);
  const startingTotal = stacks.reduce((a, b) => a + b, 0n);
  const ctx: HandContext = { startingTotal, actionLimit };

  // Seeded feature selection so a full session exercises every new path.
  // A bomb pot (~22%, flop/river split) and a UTG straddle (~25%, 3+ handed) are
  // mutually exclusive; run-it-twice is offered on most hands so all-in runouts
  // pause for a 1-or-2 choice (both the once and twice paths get hit).
  const opts: CreateHandOptions = {};
  const roll = rng.float();
  if (roll < 0.12) opts.bombPot = { ante: Number(BB), mode: "flop" };
  else if (roll < 0.22) opts.bombPot = { ante: Number(BB), mode: "river" };
  else if (k >= 3 && rng.chance(0.25)) opts.straddleSeat = (button + 3) % k; // UTG
  opts.offerRunout = rng.chance(0.8);

  const violations: RecordedViolation[] = [];
  const actions: HandRecord["actions"] = [];
  const push = (step: number, vs: Violation[]) => vs.forEach((v) => violations.push({ step, ...v }));

  let state = createHand(CONFIG, seatsInput, button, deck, opts);
  const blindAllIn = state.players.some((p) => p.status === "allin");
  push(0, checkState(state, ctx, 0));

  let steps = 0;
  let shortAllInNoReopen = false;
  while (state.street !== "complete" && steps < actionLimit) {
    // An all-in runout paused for a run-it-twice choice: pick 1 or 2 and deal it
    // out. This isn't a player action (no step), so resolve and re-loop.
    if (state.pendingRunout) {
      state = runOut(state, rng.chance(0.5) ? 2 : 1);
      push(steps, checkState(state, ctx, steps));
      if (violations.length && stopOnViolation) break;
      continue;
    }
    const la = legalActions(state);
    if (!la) {
      violations.push({ step: steps, code: "NO_LEGAL_ACTIONS", message: `toAct ${state.toAct} but legalActions null` });
      break;
    }
    const seat = state.toAct!;
    const bot = bots[seat]!;
    const action = bot.act(la, rng);

    if (action.kind === "raise") {
      const to = BigInt(action.to);
      if (to === la.maxRaiseTo && to - state.currentBet < state.minRaise && state.players.some((p) => p.hasActed))
        shortAllInNoReopen = true;
    }

    push(steps, checkActionLegal(state, action));
    actions.push({ step: steps, seat, bot: bot.name, action: ser(action) });

    let threw = false;
    try {
      state = applyAction(state, action);
    } catch (e) {
      violations.push({ step: steps, code: "ENGINE_THREW", message: e instanceof Error ? e.message : String(e) });
      threw = true;
    }
    steps += 1;
    if (threw) break;
    push(steps, checkState(state, ctx, steps));
    if (violations.length && stopOnViolation) break;
  }

  const sidePotCount = buildPots(contribsOf(state)).length;
  return {
    handNo,
    playerCount: k,
    buttonSeat: button,
    seats: seatsInput.map((s) => ({ seat: s.seat, startStack: s.stack.toString(), bot: bots[s.seat]!.name })),
    deck: [...deck],
    actions,
    finalStacks: state.players.map((p) => ({ seat: p.seat, stack: p.stack.toString(), status: p.status })),
    board: [...state.board],
    payouts: Object.fromEntries(Object.entries(state.payouts).map(([s, a]) => [s, a.toString()])),
    events: state.events,
    steps,
    sidePotCount,
    flags: coverageFlags(state, k, steps, sidePotCount, shortAllInNoReopen, blindAllIn, false),
    violations,
  };
}

export function runSession(opts: SessionOptions): SessionResult {
  const rng = new Rng(opts.seed);
  const records: HandRecord[] = [];
  for (let h = 0; h < opts.hands; h++) {
    const rec = playHandEngine(rng, h, opts.players, opts.actionLimit, opts.stopOnViolation);
    records.push(rec);
    if (rec.violations.length && opts.stopOnViolation) break;
  }
  return summarize(
    { seed: opts.seed, playersMax: opts.players, hands: opts.hands, mode: "engine", generatedAt: opts.generatedAt },
    records,
  );
}

// ---------------------------------------------------------------------------
// Table-level smoke loop (exercises timers, reveal + lastPayouts reset)
// ---------------------------------------------------------------------------

/** Deterministic clock: time only moves when the harness advances it. */
class ManualClock {
  private t = 0;
  private seq = 0;
  private timers = new Map<number, { fireAt: number; cb: () => void }>();
  now(): number {
    return this.t;
  }
  schedule(ms: number, cb: () => void): number {
    const h = this.seq++;
    this.timers.set(h, { fireAt: this.t + ms, cb });
    return h;
  }
  cancel(h: unknown): void {
    this.timers.delete(h as number);
  }
  advanceTo(t: number): void {
    this.t = t;
    for (const [h, timer] of [...this.timers]) if (timer.fireAt <= this.t) {
      this.timers.delete(h);
      timer.cb();
    }
  }
}

export function runTableSmoke(opts: SessionOptions): SessionResult {
  const rng = new Rng(opts.seed);
  const cfg: TableConfig = {
    smallBlind: 1,
    bigBlind: 2,
    maxSeats: 9,
    actionMs: 20_000,
    timeBankMs: 30_000,
    // Exercise the Phase-2 server paths (bomb pots armed per-hand below).
    straddleAllowed: true,
    runItTwice: true,
    bombPotAnte: 2,
  };

  const k = rng.intBetween(2, opts.players);
  const users = Array.from({ length: k }, (_, i) => `u${i}`);
  const userBySeat = new Map<number, string>();
  for (let i = 0; i < k; i++) userBySeat.set(i, users[i]!);
  const bots = assignBots(rng, k);

  // One persistent table for the whole run: busted players re-buy between hands
  // via Table.topUp (the just-fixed rebuy path), so the smoke keeps exercising
  // the same table's timers + reveal/lastPayouts reset across many hands.
  const clock = new ManualClock();
  const table = new Table("smoke", cfg, clock);
  const buyIn = () => Math.max(Number(drawStack(rng)), 40);
  for (let i = 0; i < k; i++) table.sit(users[i]!, `P${i}`, i, buyIn());
  // Some players auto-straddle when under the gun (persistent preference).
  for (const u of users) if (rng.chance(0.3)) table.toggleStraddle(u, true);
  const stackOfUser = (u: string): number => {
    const me = table.viewFor(u).seats.find((s) => s.isYou);
    return me ? me.stack : 0;
  };

  const records: HandRecord[] = [];
  for (let h = 0; h < opts.hands; h++) {
    for (const u of users) if (stackOfUser(u) <= 0) table.topUp(u, buyIn());
    const host = users.find((u) => table.isHost(u))!;

    // Occasionally the host calls a bomb pot for this hand (flop or river).
    if (rng.chance(0.15)) table.armBombPot(host, rng.chance(0.5) ? "flop" : "river");

    // The conserved total is the seat stacks BEFORE any chips move into the pot.
    const startingTotal = BigInt(table.viewFor(host).seats.reduce((a, s) => a + s.stack, 0));

    const deck = shuffle(FULL_DECK, rng.randomInt);
    table.startHand(host, deck);
    const hand = table.hand!;
    // A bomb-pot "river" hand runs out and COMPLETES at deal time (no betting), so
    // it legitimately already carries payouts + revealed cards — the "fresh hand"
    // reset checks only apply to a hand that is actually still in progress.
    const inProgress = hand.street !== "complete";

    const violations: RecordedViolation[] = [];
    const actions: HandRecord["actions"] = [];
    const push = (step: number, vs: Violation[]) => vs.forEach((v) => violations.push({ step, ...v }));

    // Reset checks at the start of a fresh hand: no stale payouts, no leaked cards.
    if (inProgress) {
      const fresh = table.viewFor(host);
      if (fresh.payouts !== undefined)
        violations.push({ step: 0, code: "PAYOUTS_NOT_RESET", message: "viewFor.payouts present at hand start" });
      for (const other of users) {
        const leaked = table.viewFor(other).seats.filter((s) => !s.isYou && s.holeCards !== null);
        if (leaked.length) violations.push({ step: 0, code: "REVEAL_NOT_RESET", message: `hole cards leaked to ${other} at hand start` });
      }
    }

    const ctx: HandContext = { startingTotal, actionLimit: opts.actionLimit };
    const startStacks = hand.players.map((p) => ({ seat: p.seat, startStack: p.stack.toString(), bot: bots[p.seat]!.name }));
    push(0, checkState(hand, ctx, 0));

    let steps = 0;
    let shortAllInNoReopen = false;
    let timeoutForced = false;
    const blindAllIn = hand.players.some((p) => p.status === "allin");

    while (table.hand && table.hand.street !== "complete" && steps < opts.actionLimit) {
      const cur = table.hand;

      // An all-in runout paused for a run-it-twice offer: every contesting player
      // responds (a single "once" resolves it; all "twice" runs it twice).
      if (cur.pendingRunout) {
        const contesting = cur.players.filter((p) => p.status !== "folded").map((p) => p.seat);
        for (const cseat of contesting) {
          if (!table.hand?.pendingRunout) break;
          const u = userBySeat.get(cseat);
          if (u) table.chooseRunout(u, rng.chance(0.5) ? "twice" : "once");
        }
        actions.push({ step: steps, seat: -1, bot: "runout", action: { kind: "runout" } });
        steps += 1;
        if (table.hand) push(steps, checkState(table.hand, ctx, steps));
        if (violations.length && opts.stopOnViolation) break;
        continue;
      }

      const seat = cur.toAct!;
      const userId = userBySeat.get(seat)!;

      // Timeout-like forced action: advance the clock past the deadline so the
      // Table's own timer fires (auto-check if free, else auto-fold).
      const view = table.viewFor(userId);
      if (view.deadlineTs !== null && rng.chance(opts.timeoutProb)) {
        actions.push({ step: steps, seat, bot: "timeout", action: { kind: "timeout" } });
        clock.advanceTo(view.deadlineTs + 1);
        timeoutForced = true;
        steps += 1;
        if (table.hand) push(steps, checkState(table.hand, ctx, steps));
        if (violations.length && opts.stopOnViolation) break;
        continue;
      }

      const la = table.legalFor(userId)!;
      const action = bots[seat]!.act(la, rng);
      if (action.kind === "raise") {
        const to = BigInt(action.to);
        if (to === la.maxRaiseTo && to - cur.currentBet < cur.minRaise && cur.players.some((p) => p.hasActed)) shortAllInNoReopen = true;
      }
      push(steps, checkActionLegal(cur, action));
      actions.push({ step: steps, seat, bot: bots[seat]!.name, action: ser(action) });

      let threw = false;
      try {
        table.act(userId, action);
      } catch (e) {
        violations.push({ step: steps, code: "ENGINE_THREW", message: e instanceof Error ? e.message : String(e) });
        threw = true;
      }
      steps += 1;
      if (threw) break;
      push(steps, checkState(table.hand!, ctx, steps));
      if (violations.length && opts.stopOnViolation) break;
    }

    const done = table.hand!;
    const sidePotCount = buildPots(contribsOf(done)).length;
    records.push({
      handNo: h,
      playerCount: k,
      buttonSeat: done.buttonSeat,
      seats: startStacks,
      deck: [...deck],
      actions,
      finalStacks: done.players.map((p) => ({ seat: p.seat, stack: p.stack.toString(), status: p.status })),
      board: [...done.board],
      payouts: Object.fromEntries(Object.entries(done.payouts).map(([s, a]) => [s, a.toString()])),
      events: done.events,
      steps,
      sidePotCount,
      flags: coverageFlags(done, k, steps, sidePotCount, shortAllInNoReopen, blindAllIn, timeoutForced),
      violations,
    });
    if (violations.length && opts.stopOnViolation) break;
  }

  return summarize(
    { seed: opts.seed, playersMax: opts.players, hands: opts.hands, mode: "table", generatedAt: opts.generatedAt },
    records,
  );
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): { table: boolean; out: string; opts: SessionOptions } {
  const get = (name: string, def: string): string => {
    const i = argv.indexOf(`--${name}`);
    return i !== -1 && argv[i + 1] ? argv[i + 1]! : def;
  };
  const has = (name: string): boolean => argv.includes(`--${name}`);
  const players = Math.max(2, Math.min(6, Number(get("players", "6"))));
  return {
    table: has("table-smoke"),
    out: get("out", "GAMEPLAY_LOOP_REPORT.md"),
    opts: {
      seed: Number(get("seed", "1")),
      players,
      hands: Number(get("hands", "100")),
      actionLimit: Number(get("action-limit", "400")),
      stopOnViolation: !has("no-stop"),
      timeoutProb: Number(get("timeout-prob", "0.12")),
      generatedAt: new Date().toISOString(),
    },
  };
}

function main(): void {
  const { table, out, opts } = parseArgs(process.argv.slice(2));
  const result = table ? runTableSmoke(opts) : runSession(opts);
  writeReport(result, out);
  process.stdout.write(formatConsole(result) + `\nreport: ${out}\n`);

  if (!result.ok && result.firstFailure) {
    // On failure, drop a paste-ready failing test next to the report and stop.
    const stub = "regression.generated.test.ts";
    const block = renderReport(result);
    const codeStart = block.indexOf("```ts");
    const codeEnd = block.indexOf("```", codeStart + 5);
    if (codeStart !== -1 && codeEnd !== -1) {
      writeFileSync(stub, block.slice(codeStart + 5, codeEnd).trim() + "\n", "utf8");
      process.stdout.write(`wrote failing-test stub: ${stub}\n`);
    }
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && /run-session\.(ts|js)$/.test(process.argv[1])) main();
