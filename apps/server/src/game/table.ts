import {
  applyAction,
  createHand,
  FULL_DECK,
  legalActions,
  shuffle,
  type Action,
  type Card,
  type HandState,
  type LegalActions,
} from "@felt/engine";
import type { LegalView, SeatView, TableView } from "@felt/protocol";
import { realClock, type Clock, type TimerHandle } from "./clock";
import { SessionLedger, type Settlement } from "./ledger";
import { cryptoRandomInt } from "./rng";

interface Seat {
  userId: string;
  name: string;
  seatNo: number;
  stack: bigint;
}

export interface TableConfig {
  smallBlind: number;
  bigBlind: number;
  maxSeats: number;
  /** Base seconds a player has to act before the time bank kicks in. */
  actionMs: number;
  /** Per-player reserve time (ms), consumed when they exceed the base grant. */
  timeBankMs: number;
}

const n = (b: bigint): number => Number(b);

/**
 * A single cash-game table: owns the seats, the money, the button, and the
 * current hand (a pure @felt/engine HandState). The server is authoritative —
 * clients submit intents, this decides everything. `viewFor` is the ONE place a
 * per-seat state leaves the server, and it strips every other player's hole
 * cards (docs/PLAN.md §7.3).
 *
 * Phase 1 simplification: seating/leaving happen between hands only.
 */
export class Table {
  readonly id: string;
  readonly config: TableConfig;
  hostUserId: string | null = null;
  buttonSeat: number | null = null;
  hand: HandState | null = null;
  handNo = 0;

  private seats = new Map<number, Seat>();
  private byUser = new Map<string, number>();
  private lastPayouts: Record<number, bigint> | null = null;
  private reveal = new Set<number>();
  private ledger = new SessionLedger();

  // --- action timer / time bank ---
  private clock: Clock;
  private timer: TimerHandle | null = null;
  private turnStartedAt = 0;
  private deadlineTs: number | null = null;
  private bankMs = new Map<string, number>(); // userId -> remaining time bank
  private onChange: () => void = () => {};

  constructor(id: string, config: TableConfig, clock: Clock = realClock) {
    this.id = id;
    this.config = config;
    this.clock = clock;
  }

  /** The connection layer registers this so timer-driven changes get broadcast. */
  setOnChange(cb: () => void): void {
    this.onChange = cb;
  }
  timeBankOf(userId: string): number {
    return this.bankMs.get(userId) ?? this.config.timeBankMs;
  }
  private userIdAt(seatNo: number): string | undefined {
    for (const s of this.seats.values()) if (s.seatNo === seatNo) return s.userId;
    return undefined;
  }

  seatOf(userId: string): number | undefined {
    return this.byUser.get(userId);
  }
  isHost(userId: string): boolean {
    return this.hostUserId === userId;
  }
  seatedCount(): number {
    return this.seats.size;
  }

  sit(userId: string, name: string, seatNo: number, buyIn: number): void {
    if (this.hand) throw new Error("wait for the hand to finish before sitting");
    if (seatNo < 0 || seatNo >= this.config.maxSeats) throw new Error("invalid seat");
    if (this.seats.has(seatNo)) throw new Error("seat taken");
    if (this.byUser.has(userId)) throw new Error("already seated");
    if (buyIn <= 0) throw new Error("invalid buy-in");
    this.seats.set(seatNo, { userId, name, seatNo, stack: BigInt(buyIn) });
    this.byUser.set(userId, seatNo);
    this.ledger.buyIn(userId, BigInt(buyIn));
    if (!this.bankMs.has(userId)) this.bankMs.set(userId, this.config.timeBankMs);
    if (!this.hostUserId) this.hostUserId = userId; // first to sit hosts (Phase 1)
  }

  leave(userId: string): void {
    const seatNo = this.byUser.get(userId);
    if (seatNo === undefined) return;
    if (this.hand && this.hand.street !== "complete") throw new Error("cannot leave mid-hand");
    const seat = this.seats.get(seatNo)!;
    if (seat.stack > 0n) this.ledger.cashOut(userId, seat.stack); // chips leaving the table
    this.seats.delete(seatNo);
    this.byUser.delete(userId);
    if (this.hostUserId === userId) {
      const next = [...this.seats.values()][0];
      this.hostUserId = next ? next.userId : null;
    }
  }

  private eligible(): Seat[] {
    return [...this.seats.values()].filter((s) => s.stack > 0n).sort((a, b) => a.seatNo - b.seatNo);
  }

  private nextButton(seatNos: number[]): number {
    if (this.buttonSeat === null) return seatNos[0]!;
    const higher = seatNos.filter((x) => x > this.buttonSeat!);
    return higher.length ? higher[0]! : seatNos[0]!;
  }

  /** Start the next hand. `deckOverride` is for tests only. */
  startHand(byUserId: string, deckOverride?: Card[]): void {
    if (!this.isHost(byUserId)) throw new Error("only the host can start the hand");
    if (this.hand && this.hand.street !== "complete") throw new Error("hand already in progress");
    const players = this.eligible();
    if (players.length < 2) throw new Error("need at least 2 players with chips");

    this.buttonSeat = this.nextButton(players.map((s) => s.seatNo));
    const deck = deckOverride ?? shuffle(FULL_DECK, cryptoRandomInt);
    this.handNo += 1;
    this.lastPayouts = null;
    this.reveal.clear();
    this.hand = createHand(
      { smallBlind: this.config.smallBlind, bigBlind: this.config.bigBlind },
      players.map((s) => ({ seat: s.seatNo, stack: s.stack })),
      this.buttonSeat,
      deck,
    );
    this.afterEngineStep();
    this.arm();
  }

  act(userId: string, action: Action): void {
    if (!this.hand || this.hand.street === "complete") throw new Error("no active hand");
    const seatNo = this.byUser.get(userId);
    if (seatNo === undefined) throw new Error("not seated");
    if (this.hand.toAct !== seatNo) throw new Error("not your turn");
    this.disarm();
    this.chargeTimeBank(userId);
    this.hand = applyAction(this.hand, action);
    this.afterEngineStep();
    this.arm();
  }

  // ---- action timer / time bank ----

  private arm(): void {
    this.disarm();
    if (!this.hand || this.hand.street === "complete" || this.hand.toAct === null) {
      this.deadlineTs = null;
      return;
    }
    const userId = this.userIdAt(this.hand.toAct);
    const bank = userId ? this.timeBankOf(userId) : 0;
    const total = this.config.actionMs + bank;
    this.turnStartedAt = this.clock.now();
    this.deadlineTs = this.turnStartedAt + total;
    this.timer = this.clock.schedule(total, () => this.onTimeout());
  }

  private disarm(): void {
    if (this.timer !== null) {
      this.clock.cancel(this.timer);
      this.timer = null;
    }
  }

  /** Deduct any time used beyond the base grant from the player's bank. */
  private chargeTimeBank(userId: string): void {
    const over = this.clock.now() - this.turnStartedAt - this.config.actionMs;
    if (over > 0) this.bankMs.set(userId, Math.max(0, this.timeBankOf(userId) - over));
  }

  /** The acting player ran out of time: bank is spent; auto-check if free, else fold. */
  private onTimeout(): void {
    this.timer = null;
    if (!this.hand || this.hand.street === "complete" || this.hand.toAct === null) return;
    const userId = this.userIdAt(this.hand.toAct);
    if (userId) this.bankMs.set(userId, 0);
    const la = legalActions(this.hand);
    const action: Action = la && la.canCheck ? { kind: "check" } : { kind: "fold" };
    this.hand = applyAction(this.hand, action);
    this.afterEngineStep();
    this.arm();
    this.onChange(); // wake the connection layer to broadcast the auto-action
  }

  private afterEngineStep(): void {
    const h = this.hand;
    if (!h || h.street !== "complete") return;
    // Settle chips from the finished hand back into the seat balances.
    for (const p of h.players) {
      const seat = this.seats.get(p.seat);
      if (seat) seat.stack = p.stack;
    }
    this.lastPayouts = h.payouts;
    const contesting = h.players.filter((p) => p.status !== "folded");
    if (contesting.length > 1) for (const p of contesting) this.reveal.add(p.seat);
  }

  legalFor(userId: string): LegalActions | null {
    if (!this.hand || this.hand.street === "complete") return null;
    const seatNo = this.byUser.get(userId);
    if (seatNo === undefined || this.hand.toAct !== seatNo) return null;
    return legalActions(this.hand);
  }

  /** End-of-session (or on-demand) settle-up: the minimized "who owes whom". */
  settlement(): Settlement {
    const remaining: Record<string, bigint> = {};
    for (const seat of this.seats.values()) remaining[seat.userId] = seat.stack;
    return this.ledger.settlement(remaining);
  }

  /** The ONE redaction gate — never send raw HandState to a client. */
  viewFor(userId: string): TableView {
    const h = this.hand;
    const youSeat = this.byUser.get(userId) ?? null;

    const seats: SeatView[] = [...this.seats.values()]
      .sort((a, b) => a.seatNo - b.seatNo)
      .map((seat) => {
        const isYou = seat.userId === userId;
        let stack = n(seat.stack);
        let committed = 0;
        let status: SeatView["status"] = "idle";
        let hasCards = false;
        let holeCards: [string, string] | null = null;

        if (h) {
          const p = h.players.find((pp) => pp.seat === seat.seatNo);
          if (p) {
            stack = n(p.stack);
            committed = n(p.committedThisRound);
            status = p.status;
            hasCards = p.holeCards !== null && p.status !== "folded";
            const canReveal = isYou || (h.street === "complete" && this.reveal.has(seat.seatNo));
            if (hasCards && canReveal && p.holeCards) holeCards = [p.holeCards[0], p.holeCards[1]];
          }
        }

        return {
          seatNo: seat.seatNo,
          name: seat.name,
          stack,
          committedThisRound: committed,
          status,
          hasCards,
          holeCards,
          isYou,
          isButton: this.buttonSeat === seat.seatNo,
          isToAct: h ? h.toAct === seat.seatNo : false,
        };
      });

    const la = this.legalFor(userId);
    const legal: LegalView = la
      ? {
          canFold: la.canFold,
          canCheck: la.canCheck,
          canCall: la.canCall,
          callAmount: n(la.callAmount),
          canRaise: la.canRaise,
          minRaiseTo: n(la.minRaiseTo),
          maxRaiseTo: n(la.maxRaiseTo),
        }
      : null;

    const phase: TableView["phase"] = !h ? "waiting" : h.street === "complete" ? "complete" : "playing";

    return {
      tableId: this.id,
      phase,
      handNo: this.handNo,
      street: h ? h.street : "waiting",
      board: h ? [...h.board] : [],
      pot: h ? n(h.players.reduce((a, p) => a + p.committedTotal, 0n)) : 0,
      currentBet: h ? n(h.currentBet) : 0,
      buttonSeat: this.buttonSeat,
      toActSeat: h ? h.toAct : null,
      deadlineTs: this.deadlineTs,
      serverNow: this.clock.now(),
      youSeat,
      isHost: this.isHost(userId),
      seats,
      legal,
      payouts: this.lastPayouts
        ? Object.fromEntries(Object.entries(this.lastPayouts).map(([k, v]) => [k, n(v)]))
        : undefined,
    };
  }
}

export class TableRegistry {
  private tables = new Map<string, Table>();

  getOrCreate(id: string): Table {
    let t = this.tables.get(id);
    if (!t) {
      t = new Table(id, {
        smallBlind: 1,
        bigBlind: 2,
        maxSeats: 9,
        actionMs: 20_000,
        timeBankMs: 30_000,
      });
      this.tables.set(id, t);
    }
    return t;
  }
  get(id: string): Table | undefined {
    return this.tables.get(id);
  }
}
