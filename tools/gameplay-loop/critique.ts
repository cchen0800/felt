import { writeFileSync } from "node:fs";
import type { HandEvent } from "@kig/engine";

/**
 * Aggregation + the GAMEPLAY_LOOP_REPORT.md writer. This module turns a raw run
 * (a list of per-hand records) into a critique: scenario coverage, the invariant
 * verdict, and — on failure — a minimized, engine-only repro plus a paste-ready
 * failing test. It changes no game logic; it only reports.
 */

export interface SerAction {
  kind: string;
  to?: string;
}
export interface RecordedViolation {
  step: number; // action index at which it was observed (0 = after createHand)
  code: string;
  message: string;
  seat?: number;
}
export interface HandRecord {
  handNo: number;
  playerCount: number;
  buttonSeat: number;
  seats: { seat: number; startStack: string; bot: string }[];
  /** The exact shuffled deck used — makes every hand a standalone repro. */
  deck: string[];
  actions: { step: number; seat: number; bot: string; action: SerAction }[];
  finalStacks: { seat: number; stack: string; status: string }[];
  board: string[];
  payouts: Record<string, string>;
  events: HandEvent[];
  steps: number;
  sidePotCount: number;
  flags: string[];
  violations: RecordedViolation[];
}

export interface SessionMeta {
  seed: number;
  playersMax: number;
  hands: number;
  mode: "engine" | "table";
  generatedAt: string;
}

export interface FlatViolation extends RecordedViolation {
  handNo: number;
}
export interface SessionResult {
  meta: SessionMeta;
  ok: boolean;
  totalActions: number;
  coverage: Record<string, number>;
  violations: FlatViolation[];
  firstFailure?: { handNo: number; failingStep: number; record: HandRecord };
  records: HandRecord[];
}

/** Scenarios we explicitly want the run to have exercised (fragile-first). */
const COVERAGE_KEYS = [
  "hands",
  "showdown",
  "uncontested",
  "headsup",
  "blind-allin",
  "immediate-settle",
  "short-allin-no-reopen",
  "allin-3plus",
  "sidepot",
  "multi-winner",
  "odd-chip",
  "timeout-forced",
  "bomb-flop",
  "bomb-river",
  "straddle",
  "run-it-twice",
] as const;

export function summarize(meta: SessionMeta, records: HandRecord[]): SessionResult {
  const coverage: Record<string, number> = {};
  for (const k of COVERAGE_KEYS) coverage[k] = 0;
  coverage.hands = records.length;

  const violations: FlatViolation[] = [];
  let firstFailure: SessionResult["firstFailure"];
  let totalActions = 0;

  for (const r of records) {
    totalActions += r.steps;
    for (const f of r.flags) coverage[f] = (coverage[f] ?? 0) + 1;
    for (const v of r.violations) {
      violations.push({ handNo: r.handNo, ...v });
      if (!firstFailure) firstFailure = { handNo: r.handNo, failingStep: v.step, record: r };
    }
  }

  return { meta, ok: violations.length === 0, totalActions, coverage, violations, firstFailure, records };
}

const scenarioLabels: Record<string, string> = {
  hands: "Hands played",
  showdown: "Reached showdown",
  uncontested: "Won uncontested (no showdown)",
  headsup: "Heads-up (button/blind order)",
  "blind-allin": "Blind(s) all-in before action",
  "immediate-settle": "All-in from blinds → instant settle",
  "short-allin-no-reopen": "Short all-in that did NOT reopen",
  "allin-3plus": "3+ players all-in",
  sidepot: "Side pot(s) formed (≥2 layers)",
  "multi-winner": "Multiple winners (split/side)",
  "odd-chip": "Odd-chip split",
  "timeout-forced": "Timeout forced check/fold (Table)",
};

export function formatConsole(r: SessionResult): string {
  const c = r.coverage;
  const lines = [
    `seed=${r.meta.seed} mode=${r.meta.mode} hands=${c.hands} actions=${r.totalActions}`,
    `coverage: headsup=${c.headsup} sidepot=${c.sidepot} allin3+=${c["allin-3plus"]} short-allin-no-reopen=${c["short-allin-no-reopen"]} blind-allin=${c["blind-allin"]} multi-winner=${c["multi-winner"]}`,
    r.ok
      ? `VERDICT: PASS — 0 invariant violations across ${r.totalActions} actions`
      : `VERDICT: FAIL — ${r.violations.length} violation(s); first at hand ${r.firstFailure?.handNo} step ${r.firstFailure?.failingStep} [${r.firstFailure?.record.violations[0]?.code}]`,
  ];
  return lines.join("\n");
}

function reproBlock(record: HandRecord, failingStep: number): string {
  const seats = record.seats.map((s) => `{ seat: ${s.seat}, stack: ${s.startStack}n } /* ${s.bot} */`).join(",\n    ");
  // Replay only up to and including the failing action.
  const upto = record.actions.filter((a) => a.step <= failingStep);
  const acts = upto
    .map((a) => `  { kind: "${a.action.kind}"${a.action.to !== undefined ? `, to: ${a.action.to}n` : ""} }, // seat ${a.seat} (${a.bot})`)
    .join("\n");
  const deck = record.deck.map((c) => `"${c}"`).join(", ");
  return [
    "```ts",
    "// Minimized deterministic repro (engine-only, no RNG). Paste into a *.test.ts.",
    'import { describe, it, expect } from "vitest";',
    'import { createHand, applyAction, type Card, type Action } from "@kig/engine";',
    "",
    `describe("regression: hand ${record.handNo} (seed repro)", () => {`,
    `  it("keeps invariants through the failing action", () => {`,
    `    const deck = [${deck}] as Card[];`,
    "    const seats = [",
    `    ${seats}`,
    "    ];",
    `    const actions: Action[] = [`,
    acts,
    "    ];",
    `    let s = createHand({ smallBlind: 1, bigBlind: 2 }, seats, ${record.buttonSeat}, deck);`,
    "    for (const a of actions) s = applyAction(s, a);",
    "    // TODO: assert the specific invariant that failed (see report), e.g.:",
    "    const total = s.players.reduce((t, p) => t + p.stack + (s.street === \"complete\" ? 0n : p.committedTotal), 0n);",
    `    expect(total).toBe(${record.seats.reduce((t, x) => t + BigInt(x.startStack), 0n)}n);`,
    "  });",
    "});",
    "```",
  ].join("\n");
}

export function renderReport(r: SessionResult): string {
  const c = r.coverage;
  const out: string[] = [];
  out.push("# Felt — Gameplay Loop Report");
  out.push("");
  out.push(`_Generated ${r.meta.generatedAt} · mode \`${r.meta.mode}\` · seed \`${r.meta.seed}\` · ${c.hands} hands · ${r.totalActions} actions_`);
  out.push("");
  out.push(`## Verdict: ${r.ok ? "✅ PASS" : "❌ FAIL"}`);
  out.push("");
  if (r.ok) {
    out.push(`No invariant violations across **${r.totalActions} actions** in **${c.hands} hands**. Reproduce with:`);
  } else {
    out.push(`**${r.violations.length} invariant violation(s).** First: hand \`${r.firstFailure?.handNo}\`, step \`${r.firstFailure?.failingStep}\`, code \`${r.firstFailure?.record.violations[0]?.code}\`. Reproduce with:`);
  }
  out.push("");
  out.push("```bash");
  out.push(`pnpm felt:gameplay-loop --seed ${r.meta.seed} --players ${r.meta.playersMax} --hands ${r.meta.hands}${r.meta.mode === "table" ? " --table-smoke" : ""}`);
  out.push("```");
  out.push("");

  out.push("## Scenario coverage");
  out.push("");
  out.push("| Scenario | Hands |");
  out.push("| --- | ---: |");
  for (const k of COVERAGE_KEYS) {
    if (k === "hands") continue;
    out.push(`| ${scenarioLabels[k] ?? k} | ${c[k] ?? 0} |`);
  }
  out.push("");

  out.push("## Invariants asserted after every action");
  out.push("");
  for (const line of [
    "Total chips conserved (stacks + live pot == starting total; stacks == starting total once complete)",
    "No negative stack or commitment; committedThisRound ≤ committedTotal",
    "Side-pot layers sum to exactly the total committed (no chips created/lost)",
    "`toAct` is null or a live `active` seat (folded / all-in seats never act)",
    "`legalActions` self-consistent (raise bounds ordered, call ≥ 0, check ⇒ nothing owed)",
    "Only legal actions applied; raises within [minRaiseTo, maxRaiseTo] (short all-in excepted)",
    "Completed payouts sum to the pot; every payout positive; no folded seat paid",
    "Final stacks sum to starting stacks; hand terminates within the action limit",
  ]) out.push(`- ${line}`);
  out.push("");

  if (!r.ok && r.firstFailure) {
    const ff = r.firstFailure;
    out.push("## First failure — minimized repro");
    out.push("");
    out.push("| # | code | seat | message |");
    out.push("| ---: | --- | ---: | --- |");
    for (const v of ff.record.violations)
      out.push(`| ${v.step} | \`${v.code}\` | ${v.seat ?? ""} | ${v.message.replace(/\|/g, "\\|")} |`);
    out.push("");
    out.push(`Hand \`${ff.handNo}\`: ${ff.record.playerCount} players, button seat ${ff.record.buttonSeat}, board \`${ff.record.board.join(" ") || "—"}\`.`);
    out.push("");
    out.push(reproBlock(ff.record, ff.failingStep));
    out.push("");
  }

  // A few notable hands to eyeball even on a pass.
  const notable = [...r.records]
    .filter((h) => h.sidePotCount >= 2 || h.flags.includes("allin-3plus") || h.flags.includes("odd-chip"))
    .sort((a, b) => b.sidePotCount - a.sidePotCount)
    .slice(0, 8);
  if (notable.length) {
    out.push("## Notable hands (fragile scenarios exercised)");
    out.push("");
    out.push("| Hand | Players | Pots | Flags | Board | Payouts |");
    out.push("| ---: | ---: | ---: | --- | --- | --- |");
    for (const h of notable)
      out.push(
        `| ${h.handNo} | ${h.playerCount} | ${h.sidePotCount} | ${h.flags.join(", ")} | \`${h.board.join(" ") || "—"}\` | ${Object.entries(h.payouts).map(([s, a]) => `${s}:${a}`).join(", ") || "—"} |`,
      );
    out.push("");
  }

  out.push("---");
  out.push("");
  out.push("_Written by `tools/gameplay-loop`. This harness reads the engine; it does not modify game rules._");
  return out.join("\n") + "\n";
}

export function writeReport(r: SessionResult, path: string): void {
  writeFileSync(path, renderReport(r), "utf8");
}
