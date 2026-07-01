/**
 * The settle-up ledger (docs/PLAN.md §5.4–5.7). Money is tracked, never moved:
 * chips map to dollars, and at session end we compute the minimized set of
 * "who owes whom" transfers that players settle off-app.
 *
 * Pure + integer-only (bigint) — the money core. Balances are never stored;
 * they are always derived from the immutable entry log.
 */

export type LedgerKind = "buyin" | "topup" | "cashout";

export interface LedgerEntry {
  seq: number;
  userId: string;
  kind: LedgerKind;
  chips: bigint;
}

export interface Transfer {
  from: string;
  to: string;
  amount: bigint;
}

export interface Settlement {
  /** Signed net per player (creditors +, debtors −); sums to 0 when balanced. */
  net: Record<string, bigint>;
  transfers: Transfer[];
  balanced: boolean;
}

/**
 * Minimized "who owes whom" (greedy min-cash-flow, docs/PLAN.md §5.7). Repeatedly
 * settles the largest debtor against the largest creditor. Produces ≤ n−1
 * transfers — the practical minimum. Requires a zero-sum `net`.
 */
export function settleUp(net: Record<string, bigint>): Transfer[] {
  const creditors: [string, bigint][] = [];
  const debtors: [string, bigint][] = [];
  for (const [id, v] of Object.entries(net)) {
    if (v > 0n) creditors.push([id, v]);
    else if (v < 0n) debtors.push([id, -v]);
  }
  const byAmountDesc = (a: [string, bigint], b: [string, bigint]) =>
    a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0;

  const transfers: Transfer[] = [];
  while (creditors.length && debtors.length) {
    creditors.sort(byAmountDesc);
    debtors.sort(byAmountDesc);
    const c = creditors[0]!;
    const d = debtors[0]!;
    const x = c[1] < d[1] ? c[1] : d[1];
    transfers.push({ from: d[0], to: c[0], amount: x });
    c[1] -= x;
    d[1] -= x;
    if (c[1] === 0n) creditors.shift();
    if (d[1] === 0n) debtors.shift();
  }
  return transfers;
}

export class SessionLedger {
  private entries: LedgerEntry[] = [];
  private seq = 0;

  /** Rebuild a ledger from persisted entries (boot recovery). */
  static fromEntries(entries: readonly LedgerEntry[]): SessionLedger {
    const l = new SessionLedger();
    l.entries = entries.map((e) => ({ ...e }));
    l.seq = l.entries.reduce((m, e) => Math.max(m, e.seq + 1), 0);
    return l;
  }

  private record(userId: string, kind: LedgerKind, chips: bigint): void {
    if (chips <= 0n) throw new Error("ledger amount must be positive");
    this.entries.push({ seq: this.seq++, userId, kind, chips });
  }

  buyIn(userId: string, chips: bigint): void {
    this.record(userId, "buyin", chips);
  }
  topUp(userId: string, chips: bigint): void {
    this.record(userId, "topup", chips);
  }
  cashOut(userId: string, chips: bigint): void {
    this.record(userId, "cashout", chips);
  }

  all(): readonly LedgerEntry[] {
    return this.entries;
  }
  private users(): string[] {
    return [...new Set(this.entries.map((e) => e.userId))];
  }
  boughtIn(userId: string): bigint {
    return this.entries
      .filter((e) => e.userId === userId && (e.kind === "buyin" || e.kind === "topup"))
      .reduce((a, e) => a + e.chips, 0n);
  }
  cashedOut(userId: string): bigint {
    return this.entries
      .filter((e) => e.userId === userId && e.kind === "cashout")
      .reduce((a, e) => a + e.chips, 0n);
  }

  /**
   * Compute the settlement. `remainingStacks` is what each still-seated player
   * has in front of them (chips not yet cashed out). By chip conservation the
   * net always sums to zero; if it doesn't, we refuse to produce transfers and
   * flag it (a bug to surface, never silently round).
   */
  settlement(remainingStacks: Record<string, bigint>): Settlement {
    const net: Record<string, bigint> = {};
    for (const u of this.users()) {
      net[u] = this.cashedOut(u) + (remainingStacks[u] ?? 0n) - this.boughtIn(u);
    }
    const total = Object.values(net).reduce((a, b) => a + b, 0n);
    const balanced = total === 0n;
    return { net, transfers: balanced ? settleUp(net) : [], balanced };
  }
}
