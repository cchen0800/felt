import {
  applyAction,
  createHand,
  evaluate7,
  FULL_DECK,
  legalActions,
  runOut,
  shuffle,
  type Action,
  type Card,
  type CreateHandOptions,
  type HandState,
  type LegalActions,
} from "@kig/engine";
import type { BombPotMode, BotStyle, HandLogEntry, LegalView, LobbyTableView as LobbyView, SeatView, SettledSessionView, SettleView, TableView } from "@kig/protocol";
import { realClock, type Clock, type TimerHandle } from "./clock";
import { botName, botUserId, decideBotAction, parseBot } from "./botPolicy";
import { InMemoryGameStore, type GameStore, type HandArchive, type SettledSession, type TableSnapshot } from "./gameStore";
import { SessionLedger, type Settlement } from "./ledger";
import { cryptoRandomInt } from "./rng";

/** How long a bot "thinks" before acting — a human-like, randomized beat. Kept
 *  deliberately unhurried so the table is watchable and doesn't feel robotic. */
const BOT_MIN_DELAY_MS = 1600;
const BOT_MAX_DELAY_MS = 3400;

/** How long the table waits after a hand completes before auto-dealing the next
 *  one (when the host has auto-deal on) — long enough to read the result. A
 *  contested showdown gets longer: clients choreograph the run-out street by
 *  street, reveal the hands, then slide the pot and count the winner's stack up
 *  (~6.5s end to end) — dealing at 4s would stomp the payoff moment. */
const AUTO_DEAL_DELAY_MS = 4000;
const AUTO_DEAL_SHOWDOWN_DELAY_MS = 7000;

/** How many recent chat lines a table keeps (and sends in each view). */
const CHAT_MAX = 60;

interface Seat {
  userId: string;
  name: string;
  avatarUrl: string | null;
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
  /** Display name shown in the lobby. Optional for legacy/test tables. */
  name?: string;
  /** Buy-in bounds enforced when a player sits. Optional (legacy = unbounded). */
  minBuyIn?: number;
  maxBuyIn?: number;
  // ---- Phase-2 action features (optional; default off for legacy tables) ----
  /** Allow players to post a UTG straddle. */
  straddleAllowed?: boolean;
  /** Offer run-it-twice when players are all-in with cards to come. */
  runItTwice?: boolean;
  /** Auto-deal a bomb pot every N hands (0 = only host-triggered). */
  bombPotEvery?: number;
  /** Chips each player antes into a bomb pot (defaults to the big blind). */
  bombPotAnte?: number;
  /** Board mode for auto/host-triggered bomb pots. */
  bombPotMode?: BombPotMode;
}

/** How long a run-it-twice offer stays open before auto-resolving to run once. */
const RUNOUT_OFFER_MS = 15_000;

const n = (b: bigint): number => Number(b);

/** How many recent hands the in-memory "previous hands" log keeps per table. */
const HAND_LOG_CAP = 60;

/** A completed hand's log seat, as held server-side. Mirrors the wire
 *  `HandLogSeat` plus the occupant's `userId` (never sent — used to flag "you"
 *  per viewer in `historyFor`). */
interface StoredHandSeat {
  seatNo: number;
  userId: string;
  name: string;
  avatarUrl: string | null;
  holeCards: [string | null, string | null] | null;
  handRank: string | null;
  won: number;
  net: number;
  folded: boolean;
}
type StoredHand = Omit<HandLogEntry, "players"> & { players: StoredHandSeat[] };

/** Config field fallbacks for tables created before these fields existed. */
const tableName = (c: TableConfig, id: string): string => c.name ?? (id === "main" ? "Main Table" : id);
const minBuyIn = (c: TableConfig): number => c.minBuyIn ?? 1;
const maxBuyIn = (c: TableConfig): number => c.maxBuyIn ?? 1_000_000;
const straddleAllowed = (c: TableConfig): boolean => c.straddleAllowed ?? false;
const runItTwiceOn = (c: TableConfig): boolean => c.runItTwice ?? false;
const bombEvery = (c: TableConfig): number => c.bombPotEvery ?? 0;
const bombAnte = (c: TableConfig): number => c.bombPotAnte ?? c.bigBlind;
const bombMode = (c: TableConfig): BombPotMode => c.bombPotMode ?? "flop";

/**
 * A single cash-game table: owns the seats, the money, the button, and the
 * current hand (a pure @kig/engine HandState). The server is authoritative —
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

  // --- session features (host-controlled) ---
  /** Auto-deal: the server starts each new hand automatically (host toggle). */
  autoDeal = false;
  /** Paused: freezes the action clock and suspends auto-deal until resumed. */
  paused = false;
  /** Epoch ms the session (table) began — for the end-of-session summary duration. */
  private startedTs: number;
  /** Epoch ms of the last durable state change (hand, seat change, host action).
   *  Drives idle-table auto-close; seeded from the persisted row on restore so a
   *  table's idle time survives a server restart. */
  private lastActivityTs: number;
  /** Largest pot (chips = cents) reached in any hand this session. */
  private biggestPot = 0n;
  /** Pending auto-deal timer, if one is scheduled between hands. */
  private autoDealTimer: TimerHandle | null = null;

  private seats = new Map<number, Seat>();
  private byUser = new Map<string, number>();
  private names = new Map<string, string>(); // userId -> display name; kept for departed players so settle-up can still label them
  private avatarUrls = new Map<string, string | null>(); // userId -> avatar URL; kept alongside names for departed players
  private lastPayouts: Record<number, bigint> | null = null;
  private reveal = new Set<number>();
  /** Per-current-hand voluntary card shows: seat → [card0 shown?, card1 shown?].
   *  Set by `showCards` after a fold / uncontested win (the player chose to flash
   *  their hand); cleared with `reveal` at the next deal. Separate from `reveal`
   *  (which is the all-or-nothing showdown reveal) because a show can be one card. */
  private voluntaryShow = new Map<number, [boolean, boolean]>();
  /** In-memory log of recent completed hands for the "previous hands" viewer.
   *  Newest is pushed last; capped to the most recent HAND_LOG_CAP. Each seat
   *  keeps the occupant's userId (server-only) so `historyFor` can flag "you"
   *  per viewer; only SHOWN cards are stored (same privacy rule as live play).
   *  Lives only in memory — a session's history, dropped on process restart. */
  private handLog: StoredHand[] = [];

  // --- Phase-2 action features ---
  /** A bomb pot the host has armed for the NEXT hand (board mode), or null. */
  private bombArmed: BombPotMode | null = null;
  /** userIds who auto-post a UTG straddle when they're under the gun. */
  private wantStraddle = new Set<string>();
  /** Live run-it-twice offer: the contesting seats, their choices, and the deadline. */
  private runoutSeats: number[] = [];
  private runoutChoices = new Map<string, "once" | "twice">();
  private runoutDeadlineTs: number | null = null;
  private runoutTimer: TimerHandle | null = null;
  // Who occupied each seat in the current/just-finished hand. Between hands a
  // completed hand's cards/commit linger for display, but the occupant of a seat
  // can change (a bot removed + another added, or a new player sits in a freed
  // seat) — so a seat only shows that lingering hand data while THIS map still
  // maps its seat to its current occupant. Otherwise the new occupant would
  // inherit the departed player's mucked cards.
  private handUsers = new Map<number, string>();
  // The hand number that is the session's LAST (host called "last hand"), or null.
  // Once handNo reaches it and the hand finishes, no more hands can be dealt.
  private lastHandNo: number | null = null;
  private ledger = new SessionLedger();

  // --- action timer / time bank ---
  private clock: Clock;
  private timer: TimerHandle | null = null;
  private turnStartedAt = 0;
  private deadlineTs: number | null = null;
  private bankMs = new Map<string, number>(); // userId -> remaining time bank
  private onChange: () => void = () => {};

  // --- table chat (ephemeral ring buffer; never persisted) ---
  private chat: { id: number; userId: string; name: string; avatarUrl: string | null; text: string; kind: "text" | "emoji"; seatNo: number | null; ts: number }[] = [];
  private chatSeq = 0;

  // --- durability hooks (wired by the registry to a GameStore) ---
  private onPersist: () => void = () => {};
  private onHandArchived: (a: HandArchive) => void = () => {};

  constructor(id: string, config: TableConfig, clock: Clock = realClock) {
    this.id = id;
    // Own a copy — the table mutates its config in place (e.g. setActionTime), so
    // it must never alias the caller's object (or a config shared across tables).
    this.config = { ...config };
    this.clock = clock;
    this.startedTs = clock.now();
    this.lastActivityTs = clock.now();
  }

  /** The connection layer registers this so timer-driven changes get broadcast. */
  setOnChange(cb: () => void): void {
    this.onChange = cb;
  }
  /** Persist the durable checkpoint (roster + stacks + ledger + hand number). */
  setOnPersist(cb: () => void): void {
    this.onPersist = cb;
  }
  /** Persist a completed hand to the history archive. */
  setOnHandArchived(cb: (a: HandArchive) => void): void {
    this.onHandArchived = cb;
  }
  /** Force a durable checkpoint now (e.g. right after a table is created). */
  persistNow(): void {
    this.touch();
  }
  /** Epoch ms of the last durable state change — read by the idle-table sweep. */
  lastActivity(): number {
    return this.lastActivityTs;
  }
  /**
   * Record activity and persist. Every durable state change (hand completion,
   * seat change, buy-in, host action) funnels through here, so `lastActivityTs`
   * is exactly "when the table last did something" — the signal idle auto-close
   * uses. A table only ages toward deletion when nothing routes through here.
   */
  private touch(): void {
    this.lastActivityTs = this.clock.now();
    this.onPersist();
  }
  /**
   * Cancel every pending timer. Called when the table is removed so an orphaned
   * action/bot timer or a queued auto-deal can't fire on the dead object — which
   * would run `onPersist` (still wired) and re-save the row AFTER its delete,
   * resurrecting the closed table on the next boot.
   */
  dispose(): void {
    this.disarm();
    this.cancelAutoDeal();
    this.cancelRunoutTimer();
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
  /** True if any seat is held by a human. A bot-only table earns no activity from
   *  its own auto-dealt hands, so it keeps aging toward idle auto-close. */
  private hasHumanSeated(): boolean {
    for (const s of this.seats.values()) if (!parseBot(s.userId)) return true;
    return false;
  }

  /**
   * True only while a hand is actually being played. A COMPLETED hand is not
   * "in progress" — its cards/payouts linger for display until the next hand,
   * but seating, re-buys, and top-ups are all safe. Seat changes are blocked
   * only mid-hand (docs/PLAN.md §7.4 — seating happens between hands).
   */
  private handInProgress(): boolean {
    return this.hand !== null && this.hand.street !== "complete";
  }

  /**
   * Drop any lingering completed-hand display tied to a seat whose occupant just
   * changed (left / sat / bot added / bot removed). The `dealtHere` gate in
   * viewFor keys on userId, which can't tell a fresh sit-down from the same
   * player who was dealt in — so a human leaving and re-sitting the SAME seat
   * between hands would otherwise re-reveal the previous hand's hole cards to the
   * table (docs/PLAN.md §7.3). Clearing the seat's hand identity here closes that.
   * Only ever called between hands; startHand rebuilds handUsers wholesale.
   */
  private clearSeatHandState(seatNo: number): void {
    this.handUsers.delete(seatNo);
    this.reveal.delete(seatNo);
    if (this.lastPayouts) delete this.lastPayouts[seatNo];
  }

  sit(userId: string, name: string, seatNo: number, buyIn: number, avatarUrl: string | null = null): void {
    // Sitting mid-hand is fine: an empty seat is never part of the in-progress
    // hand (seats only leave between hands), so the new player joins as an idle
    // seat, watches the current hand play out, and is dealt in on the next one
    // (`eligible()` picks them up). Top-up / leave stay blocked mid-hand — those
    // touch a seat that may be live in the current hand.
    if (seatNo < 0 || seatNo >= this.config.maxSeats) throw new Error("invalid seat");
    if (this.seats.has(seatNo)) throw new Error("seat taken");
    if (this.byUser.has(userId)) throw new Error("already seated");
    if (buyIn <= 0) throw new Error("invalid buy-in");
    if (buyIn < minBuyIn(this.config)) throw new Error(`buy-in below the ${minBuyIn(this.config)} minimum`);
    if (buyIn > maxBuyIn(this.config)) throw new Error(`buy-in above the ${maxBuyIn(this.config)} maximum`);
    this.seats.set(seatNo, { userId, name, avatarUrl, seatNo, stack: BigInt(buyIn) });
    this.byUser.set(userId, seatNo);
    this.names.set(userId, name);
    this.avatarUrls.set(userId, avatarUrl);
    this.ledger.buyIn(userId, BigInt(buyIn));
    if (!this.bankMs.has(userId)) this.bankMs.set(userId, this.config.timeBankMs);
    if (!this.hostUserId) this.hostUserId = userId; // first to sit hosts (Phase 1)
    this.clearSeatHandState(seatNo); // a fresh occupant inherits none of the seat's last hand
    this.touch();
  }

  /**
   * Add chips to an already-seated player between hands (a re-buy for a busted
   * stack or a top-up). Recorded to the ledger as a `topup` so settlement nets
   * it against the player. Blocked during an active hand.
   */
  topUp(userId: string, amount: number): void {
    if (this.handInProgress()) throw new Error("wait for the hand to finish before adding chips");
    const seatNo = this.byUser.get(userId);
    if (seatNo === undefined) throw new Error("not seated");
    if (amount <= 0) throw new Error("invalid amount");
    this.seats.get(seatNo)!.stack += BigInt(amount);
    this.ledger.topUp(userId, BigInt(amount));
    this.touch();
  }

  leave(userId: string): void {
    const seatNo = this.byUser.get(userId);
    if (seatNo === undefined) return;
    if (this.handInProgress()) throw new Error("cannot leave mid-hand");
    const seat = this.seats.get(seatNo)!;
    if (seat.stack > 0n) this.ledger.cashOut(userId, seat.stack); // chips leaving the table
    this.seats.delete(seatNo);
    this.byUser.delete(userId);
    this.clearSeatHandState(seatNo); // freed seat carries no cards/payout into its next occupant
    if (this.hostUserId === userId) {
      const next = [...this.seats.values()].find((s) => !parseBot(s.userId)); // hand off to a human, never a bot
      this.hostUserId = next ? next.userId : null;
    }
    this.touch();
  }

  // ---- bots -----------------------------------------------------------------
  // A bot is an ordinary seat whose userId encodes its style (bot_<style>_<rand>),
  // so it needs no extra persisted state and the engine treats it like any
  // player. Bots never host — only humans start hands (see `leave` hand-off).

  /** Seat a bot without the host/hand-progress checks (shared by addBot + create). */
  private seatBot(seatNo: number, style: BotStyle, buyIn: number): void {
    if (seatNo < 0 || seatNo >= this.config.maxSeats) throw new Error("invalid seat");
    if (this.seats.has(seatNo)) throw new Error("seat taken");
    const stake = Math.max(minBuyIn(this.config), Math.min(maxBuyIn(this.config), buyIn));
    const taken = new Set([...this.seats.values()].map((s) => s.name));
    const name = botName(taken, cryptoRandomInt);
    const userId = botUserId(style, cryptoRandomInt);
    this.seats.set(seatNo, { userId, name, avatarUrl: null, seatNo, stack: BigInt(stake) });
    this.byUser.set(userId, seatNo);
    this.names.set(userId, name);
    this.avatarUrls.set(userId, null);
    this.ledger.buyIn(userId, BigInt(stake));
    this.bankMs.set(userId, this.config.timeBankMs);
    this.clearSeatHandState(seatNo); // a fresh bot inherits none of the seat's last hand
  }

  /** Host adds a computer opponent to an empty seat, between hands. */
  addBot(byUserId: string, seatNo: number, style: BotStyle, buyIn: number): void {
    if (!this.isHost(byUserId)) throw new Error("only the host can add bots");
    if (this.handInProgress()) throw new Error("wait for the hand to finish before adding a bot");
    this.seatBot(seatNo, style, buyIn);
    // A bot-only table has no seated human to click "Deal", so once two bots can
    // play, let the auto-deal loop start the action itself — that's what makes a
    // "fill the table and watch" spectator game actually run. Human tables are
    // untouched (they still deal the first hand on a tap).
    if (!this.hasHumanSeated()) this.scheduleAutoDealIfEnabled();
    this.touch();
  }

  /** Host removes a bot from its seat, between hands (its chips cash out cleanly). */
  removeBot(byUserId: string, seatNo: number): void {
    if (!this.isHost(byUserId)) throw new Error("only the host can remove bots");
    if (this.handInProgress()) throw new Error("cannot remove a bot mid-hand");
    const userId = this.userIdAt(seatNo);
    if (!userId || !parseBot(userId)) throw new Error("that seat isn't a bot");
    const seat = this.seats.get(seatNo)!;
    if (seat.stack > 0n) this.ledger.cashOut(userId, seat.stack);
    this.seats.delete(seatNo);
    this.byUser.delete(userId);
    this.clearSeatHandState(seatNo);
    this.touch();
  }

  /** Fill the lowest free seats with bots at full stacks (create-time lobby setup). */
  preseatBots(styles: BotStyle[]): void {
    let seatNo = 0;
    for (const style of styles) {
      while (seatNo < this.config.maxSeats && this.seats.has(seatNo)) seatNo++;
      if (seatNo >= this.config.maxSeats) break;
      this.seatBot(seatNo, style, maxBuyIn(this.config));
      seatNo++;
    }
  }

  private botStyleAt(seatNo: number): BotStyle | null {
    const userId = this.userIdAt(seatNo);
    return userId ? parseBot(userId) : null;
  }

  // ---- last hand / end of session ------------------------------------------

  /**
   * Host announces (or cancels) the last hand. Turning it on marks the CURRENT
   * hand as final if one is in progress, otherwise the next one to be dealt.
   * Once that hand finishes, `startHand` is blocked and the table shows settle-up.
   * Turning it off reopens the table (lets the session continue).
   */
  callLastHand(byUserId: string, on: boolean): void {
    if (!this.isHost(byUserId)) throw new Error("only the host can call the last hand");
    this.lastHandNo = on ? (this.handInProgress() ? this.handNo : this.handNo + 1) : null;
    this.touch();
  }

  /** True once the announced final hand has been played out (no more hands). */
  private sessionEnded(): boolean {
    return this.lastHandNo !== null && this.handNo >= this.lastHandNo && !this.handInProgress();
  }

  // ---- auto-deal / pause (host controls) -----------------------------------

  /**
   * Host turns auto-deal on/off. When on, the server deals each new hand
   * automatically after a short beat (so results are readable) as long as ≥2
   * players have chips and the table isn't paused or ended. Toggling it on while
   * the table sits idle between hands queues the next deal immediately.
   */
  setAutoDeal(byUserId: string, on: boolean): void {
    if (!this.isHost(byUserId)) throw new Error("only the host can change auto-deal");
    this.autoDeal = on;
    if (on) this.scheduleAutoDealIfEnabled();
    else this.cancelAutoDeal();
    this.touch();
  }

  /**
   * Host sets the base turn clock — how many seconds each player gets to act
   * before their time bank kicks in. Deliberately does NOT re-arm the current
   * actor: config changes queue for the next turn, so we never shorten (or reset)
   * the clock of someone who's already deciding. Persisted with the config, so a
   * host's choice survives a reboot.
   */
  setActionTime(byUserId: string, seconds: number): void {
    if (!this.isHost(byUserId)) throw new Error("only the host can change the turn clock");
    const clamped = Math.max(10, Math.min(120, Math.round(seconds)));
    this.config.actionMs = clamped * 1000;
    this.touch();
  }

  /**
   * Host pauses/resumes the table. Pausing freezes the action clock (no
   * countdown, no auto-fold) and cancels any pending auto-deal; resuming re-arms
   * the current actor with a fresh grant and re-queues auto-deal if enabled.
   */
  setPaused(byUserId: string, on: boolean): void {
    if (!this.isHost(byUserId)) throw new Error("only the host can pause the table");
    if (this.paused === on) return;
    this.paused = on;
    if (on) {
      this.disarm(); // freeze the clock — no timeout fires while paused
      this.deadlineTs = null;
      this.cancelAutoDeal();
      this.cancelRunoutTimer(); // a run-it-twice offer freezes too (re-armed on resume)
    } else {
      this.arm(); // resume: re-arm the current actor (or the next bot)
      this.scheduleAutoDealIfEnabled();
    }
    this.touch();
  }

  // ---- Phase-2 action features (host + player controls) --------------------

  /** Host arms the NEXT hand as a bomb pot in the given board mode. If auto-deal
   *  is on, the queued next hand becomes the bomb pot; otherwise the next
   *  `startHand` does. */
  armBombPot(byUserId: string, mode: BombPotMode): void {
    if (!this.isHost(byUserId)) throw new Error("only the host can call a bomb pot");
    this.bombArmed = mode;
    this.touch();
  }

  /** Host allows/disallows UTG straddles for the table. */
  setStraddleAllowed(byUserId: string, on: boolean): void {
    if (!this.isHost(byUserId)) throw new Error("only the host can change straddles");
    this.config.straddleAllowed = on;
    if (!on) this.wantStraddle.clear();
    this.touch();
  }

  /** Host enables/disables the run-it-twice offer for the table. */
  setRunItTwice(byUserId: string, on: boolean): void {
    if (!this.isHost(byUserId)) throw new Error("only the host can change run-it-twice");
    this.config.runItTwice = on;
    this.touch();
  }

  /** A seated player toggles their own auto-straddle preference (only takes effect
   *  the hands they're under the gun, and only if the table allows straddles). */
  toggleStraddle(userId: string, on: boolean): void {
    if (this.byUser.get(userId) === undefined) throw new Error("not seated");
    if (on) this.wantStraddle.add(userId);
    else this.wantStraddle.delete(userId);
    this.onChange();
  }

  private cancelAutoDeal(): void {
    if (this.autoDealTimer !== null) {
      this.clock.cancel(this.autoDealTimer);
      this.autoDealTimer = null;
    }
  }

  /** Queue the next hand if auto-deal is on and the table is ready for one. */
  private scheduleAutoDealIfEnabled(): void {
    this.cancelAutoDeal();
    if (!this.autoDeal || this.paused) return;
    if (this.handInProgress() || this.sessionEnded()) return;
    if (this.eligible().length < 2) return;
    // A contested showdown needs the longer beat (see the constants above).
    const contested =
      this.hand !== null &&
      this.hand.street === "complete" &&
      this.hand.players.filter((p) => p.status !== "folded").length > 1;
    this.autoDealTimer = this.clock.schedule(contested ? AUTO_DEAL_SHOWDOWN_DELAY_MS : AUTO_DEAL_DELAY_MS, () => {
      this.autoDealTimer = null;
      // Re-check every guard at fire time — the table may have paused, emptied,
      // or already started a hand during the delay.
      if (!this.autoDeal || this.paused) return;
      if (this.handInProgress() || this.sessionEnded()) return;
      if (this.eligible().length < 2) return;
      this.dealNextHand();
      this.onChange(); // broadcast the freshly-dealt hand
    });
  }

  private botDelayMs(): number {
    return BOT_MIN_DELAY_MS + cryptoRandomInt(BOT_MAX_DELAY_MS - BOT_MIN_DELAY_MS + 1);
  }

  private eligible(): Seat[] {
    return [...this.seats.values()].filter((s) => s.stack > 0n).sort((a, b) => a.seatNo - b.seatNo);
  }

  private nextButton(seatNos: number[]): number {
    if (this.buttonSeat === null) return seatNos[0]!;
    const higher = seatNos.filter((x) => x > this.buttonSeat!);
    return higher.length ? higher[0]! : seatNos[0]!;
  }

  /**
   * Start the next hand. Any *seated* player can deal — not just the host — so a
   * friendly game never stalls waiting on one person to click (the host being AFK,
   * on another screen, or a guest with no way to start was the #1 "we can't play"
   * trap). Host still gatekeeps the destructive/config actions (bots, clock, end).
   * `deckOverride` is for tests only.
   */
  startHand(byUserId: string, deckOverride?: Card[]): void {
    if (this.byUser.get(byUserId) === undefined) throw new Error("only a seated player can start the hand");
    this.dealNextHand(deckOverride);
  }

  /**
   * Deal the next hand. The one place a hand begins — shared by the host's
   * `startHand` and the server-driven auto-deal timer, so both run the identical
   * guards + setup. `deckOverride` is for tests only.
   */
  private dealNextHand(deckOverride?: Card[]): void {
    if (this.handInProgress()) throw new Error("hand already in progress");
    if (this.lastHandNo !== null && this.handNo >= this.lastHandNo) throw new Error("the last hand has been played — settle up");
    const players = this.eligible();
    if (players.length < 2) throw new Error("need at least 2 players with chips");

    this.cancelAutoDeal(); // a hand is starting — drop any queued auto-deal
    this.buttonSeat = this.nextButton(players.map((s) => s.seatNo));
    const deck = deckOverride ?? shuffle(FULL_DECK, cryptoRandomInt);
    this.handNo += 1;
    this.lastPayouts = null;
    this.reveal.clear();
    this.voluntaryShow.clear();
    this.clearRunoutOffer();
    this.handUsers = new Map(players.map((s) => [s.seatNo, s.userId]));

    // Decide this hand's action features. A bomb pot (host-armed for this hand, or
    // the every-N cadence) and a UTG straddle are mutually exclusive; run-it-twice
    // rides on top of either as the all-in-runout behaviour.
    const opts: CreateHandOptions = { offerRunout: runItTwiceOn(this.config) };
    let bomb = this.bombArmed;
    if (!bomb && bombEvery(this.config) > 0 && this.handNo % bombEvery(this.config) === 0) bomb = bombMode(this.config);
    this.bombArmed = null;
    if (bomb) {
      opts.bombPot = { ante: bombAnte(this.config), mode: bomb };
    } else if (straddleAllowed(this.config)) {
      const utg = this.utgSeat(players.map((s) => s.seatNo));
      const utgUser = utg !== null ? this.userIdAt(utg) : undefined;
      if (utg !== null && utgUser && this.wantStraddle.has(utgUser)) opts.straddleSeat = utg;
    }

    this.hand = createHand(
      { smallBlind: this.config.smallBlind, bigBlind: this.config.bigBlind },
      players.map((s) => ({ seat: s.seatNo, stack: s.stack })),
      this.buttonSeat,
      deck,
      opts,
    );
    this.afterEngineStep();
    this.arm();
  }

  /** The under-the-gun seat (first to act preflop) among an eligible seat set —
   *  the only seat allowed to post a UTG straddle. Null heads-up (no UTG). */
  private utgSeat(seatNos: number[]): number | null {
    if (seatNos.length < 3 || this.buttonSeat === null) return null;
    const ring = [...seatNos].sort((a, b) => a - b);
    const after = ring.findIndex((x) => x > this.buttonSeat!); // small blind
    const sbIdx = after === -1 ? 0 : after;
    return ring[(sbIdx + 2) % ring.length]!; // SB, BB, UTG
  }

  act(userId: string, action: Action): void {
    if (!this.hand || this.hand.street === "complete") throw new Error("no active hand");
    // Paused means PAUSED: the clock is frozen, and so is the action. Without
    // this, acting mid-pause would also bill the whole pause against the actor's
    // time bank (chargeTimeBank measures wall-clock since turnStartedAt).
    if (this.paused) throw new Error("the table is paused");
    const seatNo = this.byUser.get(userId);
    if (seatNo === undefined) throw new Error("not seated");
    if (this.hand.toAct !== seatNo) throw new Error("not your turn");
    // Apply FIRST. An illegal (stale/duplicate) action — e.g. a double-click that
    // sends a second "call" after the first advanced the street — passes the
    // toAct check but throws inside applyAction. Doing it before we touch the
    // timer means a rejected action leaves the CURRENT turn's clock untouched,
    // instead of disarming it and hanging the hand (B2). `arm()` disarms the old
    // timer internally, so no explicit pre-disarm is needed.
    const next = applyAction(this.hand, action);
    this.chargeTimeBank(userId);
    this.hand = next;
    this.afterEngineStep();
    this.arm();
  }

  // ---- action timer / time bank ----

  private arm(): void {
    this.disarm();
    // Paused: the action clock is frozen — no countdown, no bot move, no timeout.
    if (this.paused) {
      this.deadlineTs = null;
      return;
    }
    // An all-in runout is waiting on a run-it-twice choice — run the offer, not the
    // turn clock (there is no seat to act during the offer).
    if (this.hand && this.hand.pendingRunout) {
      this.deadlineTs = null;
      this.armRunoutOffer();
      return;
    }
    if (!this.hand || this.hand.street === "complete" || this.hand.toAct === null) {
      this.deadlineTs = null;
      return;
    }
    const userId = this.userIdAt(this.hand.toAct);
    // A bot on the clock doesn't burn a countdown/time bank — it acts after a
    // short, human-like beat. No deadline is shown, so no ring ticks on its turn.
    if (userId && parseBot(userId)) {
      this.deadlineTs = null;
      this.timer = this.clock.schedule(this.botDelayMs(), () => this.botMove());
      return;
    }
    const bank = userId ? this.timeBankOf(userId) : 0;
    const total = this.config.actionMs + bank;
    this.turnStartedAt = this.clock.now();
    this.deadlineTs = this.turnStartedAt + total;
    this.timer = this.clock.schedule(total, () => this.onTimeout());
  }

  /**
   * A bot's turn fired: pick from its policy over the LEGAL actions only, apply
   * it, then re-arm — which chains straight into the next bot if the action
   * passed the turn to another one. Each move calls `onChange` so the play
   * unfolds on clients one action at a time, at a watchable pace.
   */
  private botMove(): void {
    this.timer = null;
    if (!this.hand || this.hand.street === "complete" || this.hand.toAct === null) return;
    const style = this.botStyleAt(this.hand.toAct);
    if (!style) return; // seat is no longer a bot — nothing to do
    const la = legalActions(this.hand);
    if (!la) return;
    this.hand = applyAction(this.hand, decideBotAction(style, this.hand, la, cryptoRandomInt));
    this.afterEngineStep();
    this.arm();
    this.onChange();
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

  // ---- run-it-twice offer ----
  // When the engine pauses an all-in runout (`hand.pendingRunout`), the table
  // offers the contesting players a run-it-once/twice choice. It runs twice only
  // if EVERY contesting human opts in (bots are neutral); any "once", a decline,
  // or the deadline resolves to a single run — never running twice on someone's
  // behalf. Then `runOut` deals the board(s) and the hand completes as normal.

  private cancelRunoutTimer(): void {
    if (this.runoutTimer !== null) {
      this.clock.cancel(this.runoutTimer);
      this.runoutTimer = null;
    }
  }

  private clearRunoutOffer(): void {
    this.cancelRunoutTimer();
    this.runoutSeats = [];
    this.runoutChoices.clear();
    this.runoutDeadlineTs = null;
  }

  /** Contesting seats held by a human who hasn't chosen yet. */
  private pendingHumanChoosers(): string[] {
    const out: string[] = [];
    for (const seat of this.runoutSeats) {
      const u = this.userIdAt(seat);
      if (u && !parseBot(u) && !this.runoutChoices.has(u)) out.push(u);
    }
    return out;
  }

  private armRunoutOffer(): void {
    const h = this.hand;
    if (!h || !h.pendingRunout) return;
    if (this.runoutSeats.length === 0) {
      // First entry: capture the contesting field (everyone still in the pot).
      this.runoutSeats = h.players.filter((p) => p.status !== "folded").map((p) => p.seat);
      this.runoutChoices.clear();
    }
    // (Re)start the countdown — a fresh grant on (re)arm, e.g. after a resume.
    this.cancelRunoutTimer();
    this.runoutDeadlineTs = this.clock.now() + RUNOUT_OFFER_MS;
    this.runoutTimer = this.clock.schedule(RUNOUT_OFFER_MS, () => {
      this.runoutTimer = null;
      this.resolveRunout();
      this.onChange();
    });
    // Nobody human needs to choose (all bots) → resolve to a single run at once.
    if (this.pendingHumanChoosers().length === 0) this.resolveRunout();
  }

  /** A contesting player picks once/twice. "once" resolves immediately (unanimity
   *  is required to run twice); "twice" waits until everyone else has chosen. */
  chooseRunout(userId: string, choice: "once" | "twice"): void {
    if (!this.hand || !this.hand.pendingRunout) throw new Error("no run-it-twice choice pending");
    // Paused means PAUSED: the run-it-twice offer is the one player-driven in-hand
    // action, so it must freeze too — otherwise a click could deal the board and
    // move chips while the host has the table frozen to settle up later.
    if (this.paused) throw new Error("the table is paused");
    const seat = this.byUser.get(userId);
    if (seat === undefined || !this.runoutSeats.includes(seat)) throw new Error("you're not in this hand");
    this.runoutChoices.set(userId, choice);
    if (choice === "once" || this.pendingHumanChoosers().length === 0) this.resolveRunout();
  }

  /** Deal the paused runout: twice iff every contesting human opted in, else once. */
  private resolveRunout(): void {
    const h = this.hand;
    if (!h || !h.pendingRunout) return;
    this.cancelRunoutTimer();
    const humans = this.runoutSeats
      .map((seat) => this.userIdAt(seat))
      .filter((u): u is string => !!u && !parseBot(u));
    const runTwice = humans.length > 0 && humans.every((u) => this.runoutChoices.get(u) === "twice");
    this.hand = runOut(h, runTwice ? 2 : 1);
    this.clearRunoutOffer();
    this.afterEngineStep();
    this.arm();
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

    // Track the session's biggest pot for the end-of-session summary.
    const handPot = h.players.reduce((a, p) => a + p.committedTotal, 0n);
    if (handPot > this.biggestPot) this.biggestPot = handPot;

    // Snapshot the finished hand into the in-memory "previous hands" log (the
    // reveal set is already populated above, so only shown cards are captured).
    this.recordHand(h, handPot);

    // Hand completion is the durable checkpoint: archive the finished hand, then
    // persist the new seat stacks + hand number. (Only completed hands are ever
    // written — a mid-hand crash resumes from the previous checkpoint.)
    this.onHandArchived({
      tableId: this.id,
      handNo: this.handNo,
      buttonSeat: this.buttonSeat!,
      board: [...h.board],
      events: h.events,
      payouts: Object.fromEntries(Object.entries(h.payouts).map(([s, a]) => [s, a.toString()])),
      finalStacks: h.players.map((p) => ({ seat: p.seat, stack: p.stack.toString() })),
    });
    // Always persist the checkpoint (durability), but a completed hand only counts
    // as *activity* when a human is at the table — a bot-only auto-deal table must
    // keep aging toward idle auto-close instead of refreshing its own clock forever.
    if (this.hasHumanSeated()) this.lastActivityTs = this.clock.now();
    this.onPersist();
    // If the host left auto-deal on, queue the next hand (unless paused/ended/short-handed).
    this.scheduleAutoDealIfEnabled();
  }

  /** Capture a just-completed hand into the in-memory log. Only cards that were
   *  SHOWN (in `this.reveal`) are stored — folded/mucked hands stay secret, the
   *  same as live play. Idempotent per hand number. */
  private recordHand(h: HandState, pot: bigint): void {
    if (this.handLog.length && this.handLog[this.handLog.length - 1]!.handNo === this.handNo) return;
    const wentToShowdown = h.players.filter((p) => p.status !== "folded").length > 1;
    const src = h.boards.length ? h.boards : h.board.length ? [h.board] : [];
    const boards = src.map((b) => b.map((c) => `${c}`));
    const rankBoard = boards[0] ?? [];
    const players: StoredHandSeat[] = h.players.map((p) => {
      const seat = this.seats.get(p.seat);
      const shown = this.reveal.has(p.seat) && p.status !== "folded" && p.holeCards !== null;
      const holeCards: [string | null, string | null] | null = shown && p.holeCards ? [p.holeCards[0], p.holeCards[1]] : null;
      const handRank = holeCards && rankBoard.length >= 3 ? evaluate7([...holeCards, ...rankBoard] as Card[]).name : null;
      const won = n(h.payouts[p.seat] ?? 0n);
      return {
        seatNo: p.seat,
        userId: this.handUsers.get(p.seat) ?? seat?.userId ?? "",
        name: seat?.name ?? `Seat ${p.seat + 1}`,
        avatarUrl: seat?.avatarUrl ?? null,
        holeCards,
        handRank,
        won,
        net: won - n(p.committedTotal),
        folded: p.status === "folded",
      };
    });
    this.handLog.push({ handNo: this.handNo, buttonSeat: this.buttonSeat!, boards, pot: n(pot), wentToShowdown, bombPot: h.bombPot ? h.bombPot.mode : null, players });
    if (this.handLog.length > HAND_LOG_CAP) this.handLog.splice(0, this.handLog.length - HAND_LOG_CAP);
  }

  /** The public reveal mask for a seat once a hand is complete: both cards at a
   *  contested showdown, plus any card the player voluntarily flashed afterward. */
  private shownMaskFor(seatNo: number): [boolean, boolean] {
    const m: [boolean, boolean] = this.reveal.has(seatNo) ? [true, true] : [false, false];
    const v = this.voluntaryShow.get(seatNo);
    if (v) return [m[0] || v[0], m[1] || v[1]];
    return m;
  }

  /**
   * Voluntarily reveal your hole card(s) after a hand you didn't show down — a
   * fold or an uncontested win (a bluff-flash or a slow-roll). Valid only while
   * THIS hand is complete and you were dealt into it with cards. Reveals to the
   * whole table (next broadcast) and patches this hand's history entry.
   */
  showCards(userId: string, which: "both" | "first" | "second"): void {
    const h = this.hand;
    if (!h || h.street !== "complete") throw new Error("you can only show between hands");
    const seatNo = this.byUser.get(userId);
    if (seatNo === undefined || this.handUsers.get(seatNo) !== userId) throw new Error("you weren't dealt into that hand");
    const p = h.players.find((pp) => pp.seat === seatNo);
    if (!p || !p.holeCards) throw new Error("no cards to show");
    const cur = this.voluntaryShow.get(seatNo) ?? [false, false];
    const next: [boolean, boolean] = [cur[0], cur[1]];
    if (which === "both" || which === "first") next[0] = true;
    if (which === "both" || which === "second") next[1] = true;
    this.voluntaryShow.set(seatNo, next);
    this.patchLogShow(seatNo);
  }

  /** Fold a just-shown card into this hand's log entry so the history reflects it. */
  private patchLogShow(seatNo: number): void {
    const entry = this.handLog.find((e) => e.handNo === this.handNo);
    const p = this.hand?.players.find((pp) => pp.seat === seatNo);
    const seat = entry?.players.find((s) => s.seatNo === seatNo);
    if (!entry || !p || !p.holeCards || !seat) return;
    const m = this.shownMaskFor(seatNo);
    seat.holeCards = m[0] || m[1] ? [m[0] ? p.holeCards[0] : null, m[1] ? p.holeCards[1] : null] : null;
    const board = entry.boards[0] ?? [];
    seat.handRank =
      seat.holeCards && seat.holeCards[0] && seat.holeCards[1] && board.length >= 3
        ? evaluate7([seat.holeCards[0], seat.holeCards[1], ...board] as Card[]).name
        : null;
  }

  /** Recent completed hands for the "previous hands" viewer, NEWEST FIRST, with
   *  `isYou` resolved for this viewer. Cards are already limited to what showed. */
  historyFor(userId: string): HandLogEntry[] {
    const out: HandLogEntry[] = [];
    for (let i = this.handLog.length - 1; i >= 0; i--) {
      const hnd = this.handLog[i]!;
      out.push({
        handNo: hnd.handNo,
        buttonSeat: hnd.buttonSeat,
        boards: hnd.boards,
        pot: hnd.pot,
        wentToShowdown: hnd.wentToShowdown,
        bombPot: hnd.bombPot,
        players: hnd.players.map(({ userId: uid, ...rest }) => ({ ...rest, isYou: !!userId && uid === userId })),
      });
    }
    return out;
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

  /** Snapshot this table's FINAL settle-up for the permanent lobby history, or
   *  null when there's nothing worth keeping (no hand was ever dealt). Called just
   *  before the table is removed (host close / idle sweep), while the roster +
   *  ledger are still intact. No viewer → every row's `isYou` is false; the client
   *  re-marks "you" by matching the username. */
  settlementArchive(): Omit<SettledSession, "id"> | null {
    if (this.handNo === 0) return null;
    const settlement = this.settleView("");
    if (settlement.players.length === 0) return null;
    return {
      tableId: this.id,
      name: tableName(this.config, this.id),
      smallBlind: this.config.smallBlind,
      bigBlind: this.config.bigBlind,
      handsPlayed: this.handNo,
      startedTs: this.startedTs,
      endedTs: this.clock.now(),
      settlement,
    };
  }

  /** Client-facing settle-up: per-player nets + the minimized transfers, with
   * display names (kept even for players who have left). Chips settle 1:1 with $. */
  settleView(viewerId: string): SettleView {
    const remaining: Record<string, bigint> = {};
    for (const seat of this.seats.values()) remaining[seat.userId] = seat.stack;
    const st = this.ledger.settlement(remaining);
    const nameOf = (u: string): string => this.names.get(u) ?? u;
    const avatarOf = (u: string): string | null => this.avatarUrls.get(u) ?? null;
    const players = Object.keys(st.net)
      .map((u) => {
        const seated = remaining[u] !== undefined;
        return {
          name: nameOf(u),
          avatarUrl: avatarOf(u),
          boughtIn: n(this.ledger.boughtIn(u)),
          chips: n(seated ? remaining[u]! : this.ledger.cashedOut(u)),
          net: n(st.net[u]!),
          seated,
          isYou: u === viewerId,
        };
      })
      .sort((a, b) => b.net - a.net);
    const transfers = st.transfers.map((t) => ({ from: nameOf(t.from), to: nameOf(t.to), amount: n(t.amount) }));
    return { players, transfers, balanced: st.balanced };
  }

  // ---- table chat -----------------------------------------------------------
  // An ephemeral ring buffer (last CHAT_MAX). Never persisted — chat is throwaway,
  // and it rides the normal view broadcast, so a post is just another table change.

  /** Append a chat line (or emoji reaction) from any joined player (seated or watching).
   *  The sender's current seat is snapshotted so the client can pop the bubble from their pod. */
  postChat(userId: string, name: string, text: string, avatarUrl: string | null = null, kind: "text" | "emoji" = "text"): void {
    const clean = text.trim().slice(0, 280);
    if (!clean) return;
    const seatNo = this.byUser.get(userId) ?? null;
    this.chat.push({ id: this.chatSeq++, userId, name, avatarUrl, text: clean, kind, seatNo, ts: this.clock.now() });
    if (this.chat.length > CHAT_MAX) this.chat.splice(0, this.chat.length - CHAT_MAX);
  }

  /** Chat for a viewer — display name + avatar + text + kind + sender seat, `isYou` per-viewer. */
  private chatViewFor(userId: string) {
    return this.chat.map((m) => ({ id: m.id, name: m.name, avatarUrl: m.avatarUrl, text: m.text, kind: m.kind, seatNo: m.seatNo, ts: m.ts, isYou: m.userId === userId }));
  }

  /**
   * The durable checkpoint: roster + seat stacks + ledger + hand number. It
   * never includes the live hand — those are voided on recovery — and only ever
   * reflects a between-hands or just-completed state, so it is always safe to
   * restore from.
   */
  snapshot(): TableSnapshot {
    return {
      id: this.id,
      config: { ...this.config },
      hostUserId: this.hostUserId,
      buttonSeat: this.buttonSeat,
      handNo: this.handNo,
      lastHandNo: this.lastHandNo,
      startedTs: this.startedTs,
      biggestPot: this.biggestPot,
      autoDeal: this.autoDeal,
      paused: this.paused,
      updatedAt: this.lastActivityTs,
      seats: [...this.seats.values()]
        .sort((a, b) => a.seatNo - b.seatNo)
        .map((s) => ({ seatNo: s.seatNo, userId: s.userId, name: s.name, avatarUrl: s.avatarUrl, stack: s.stack })),
      // Names/avatars of players who have LEFT but remain in the ledger. Without
      // these, a restart would leave settle-up labelling departed players by raw
      // userId — broken display AND a leak of ids that never cross the wire.
      departed: Object.fromEntries(
        [...this.names]
          .filter(([userId]) => !this.byUser.has(userId))
          .map(([userId, name]) => [userId, { name, avatarUrl: this.avatarUrls.get(userId) ?? null }]),
      ),
      ledger: this.ledger.all().map((e) => ({ ...e })),
    };
  }

  /**
   * Rebuild a Table from a persisted checkpoint (boot recovery). The live hand
   * is intentionally left null: any hand that was in flight at crash time is
   * voided (no chips ever left the seats mid-hand), and play resumes from here.
   */
  static restore(snap: TableSnapshot, clock: Clock = realClock): Table {
    const t = new Table(snap.id, snap.config, clock);
    t.hostUserId = snap.hostUserId;
    t.buttonSeat = snap.buttonSeat;
    t.handNo = snap.handNo;
    t.lastHandNo = snap.lastHandNo ?? null; // survive a restart so an ended session stays ended
    t.startedTs = snap.startedTs ?? t.startedTs; // keep the original session start (legacy → now)
    t.biggestPot = snap.biggestPot ?? 0n;
    t.autoDeal = snap.autoDeal ?? false;
    t.paused = snap.paused ?? false;
    t.lastActivityTs = snap.updatedAt ?? t.lastActivityTs; // keep idle age across a restart (legacy → now)
    for (const s of snap.seats) {
      const avatarUrl = s.avatarUrl ?? null;
      t.seats.set(s.seatNo, { userId: s.userId, name: s.name, avatarUrl, seatNo: s.seatNo, stack: s.stack });
      t.byUser.set(s.userId, s.seatNo);
      t.names.set(s.userId, s.name);
      t.avatarUrls.set(s.userId, avatarUrl);
      t.bankMs.set(s.userId, snap.config.timeBankMs);
    }
    // Departed-but-in-the-ledger players keep their display identity (legacy
    // snapshots without the field just fall back to userId as before).
    for (const [userId, d] of Object.entries(snap.departed ?? {})) {
      if (!t.names.has(userId)) {
        t.names.set(userId, d.name);
        t.avatarUrls.set(userId, d.avatarUrl);
      }
    }
    t.ledger = SessionLedger.fromEntries(snap.ledger);
    return t;
  }

  /** Compact summary for the lobby list (no per-seat/hole-card data). `viewerId`
   *  is the requesting player, so the row can flag the tables they host. */
  lobbyView(viewerId?: string | null): LobbyView {
    const h = this.hand;
    return {
      id: this.id,
      name: tableName(this.config, this.id),
      smallBlind: this.config.smallBlind,
      bigBlind: this.config.bigBlind,
      seated: this.seats.size,
      maxSeats: this.config.maxSeats,
      minBuyIn: minBuyIn(this.config),
      maxBuyIn: maxBuyIn(this.config),
      phase: !h ? "waiting" : h.street === "complete" ? "complete" : "playing",
      handNo: this.handNo,
      isHost: viewerId != null && this.hostUserId === viewerId,
      players: [...this.seats.values()]
        .sort((a, b) => a.seatNo - b.seatNo)
        .map((s) => ({ name: s.name, avatarUrl: s.avatarUrl })),
    };
  }

  /** This LIVE table as a row in the lobby's settle-up history — its standings so
   *  far, tagged `live` with no end time. Null before any hand is dealt (nothing to
   *  settle). Mirrors `settlementArchive` so a live and a just-closed table read the
   *  same in the history list. */
  liveSettlementView(viewerId: string): SettledSessionView | null {
    if (this.handNo === 0) return null;
    return {
      id: `live:${this.id}`,
      tableId: this.id,
      name: tableName(this.config, this.id),
      smallBlind: this.config.smallBlind,
      bigBlind: this.config.bigBlind,
      handsPlayed: this.handNo,
      startedTs: this.startedTs,
      endedTs: null,
      live: true,
      settlement: this.settleView(viewerId),
    };
  }

  /** A run-it-twice offer is per-viewer: only a contesting player sees the prompt
   *  (and only their own choice), so its presence can't leak who's still in. */
  private runoutPromptFor(youSeat: number | null, userId: string): TableView["runoutPrompt"] {
    if (!this.hand || !this.hand.pendingRunout) return null;
    if (youSeat === null || !this.runoutSeats.includes(youSeat)) return null;
    return {
      deadlineTs: this.runoutDeadlineTs,
      youChoice: this.runoutChoices.get(userId) ?? null,
      waiting: this.pendingHumanChoosers().length,
    };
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
        let holeCards: [string | null, string | null] | null = null;
        let shown: [boolean, boolean] = [false, false];
        let lastAction: SeatView["lastAction"] = null;

        // True iff this seat's CURRENT occupant is the one who was dealt into the
        // current/just-finished hand. Between hands a completed hand's cards,
        // commit, button, and payout linger for display — but a seat may have
        // changed hands (a bot swapped out, a new player sat in a freed seat), and
        // the new occupant must inherit NONE of the departed player's hand.
        const dealtHere = this.handUsers.get(seat.seatNo) === seat.userId;

        if (h) {
          const p = dealtHere ? h.players.find((pp) => pp.seat === seat.seatNo) : undefined;
          if (p) {
            // While the hand is live the in-hand stack rules; once it is complete
            // the authoritative stack is the seat, which reflects any post-hand
            // top-up / re-buy (afterEngineStep already synced the final result to
            // the seat, so normal showdown display is unchanged).
            if (h.street !== "complete") stack = n(p.stack);
            committed = n(p.committedThisRound);
            status = p.status;
            if (p.lastAction) lastAction = { kind: p.lastAction.kind, amount: n(p.lastAction.amount) };
            // Public reveal mask (only once the hand is complete): a contested
            // showdown reveals both cards; a voluntary show reveals the chosen one(s).
            if (h.street === "complete") shown = this.shownMaskFor(seat.seatNo);
            // hasCards keeps the cards on the felt during play (and re-shows a folded
            // hand the player chose to flash). `holeCards` carries only what THIS
            // viewer may see: their own both cards, else just the publicly-shown ones.
            hasCards = (p.holeCards !== null && p.status !== "folded") || shown[0] || shown[1];
            if (p.holeCards) {
              if (isYou) holeCards = [p.holeCards[0], p.holeCards[1]];
              else if (shown[0] || shown[1]) holeCards = [shown[0] ? p.holeCards[0] : null, shown[1] ? p.holeCards[1] : null];
            }
          }
        }

        // Name the best hand only when BOTH cards are known to this viewer (a full
        // showdown, or the hero's own hand) — one card can't name a made hand.
        let handRank: string | null = null;
        if (h && h.street === "complete" && holeCards && holeCards[0] && holeCards[1] && h.board.length >= 3) {
          handRank = evaluate7([holeCards[0], holeCards[1], ...h.board] as Card[]).name;
        }

        return {
          seatNo: seat.seatNo,
          name: seat.name,
          avatarUrl: seat.avatarUrl,
          stack,
          committedThisRound: committed,
          status,
          hasCards,
          holeCards,
          shown,
          handRank,
          isYou,
          isBot: parseBot(seat.userId) !== null,
          isHost: this.hostUserId === seat.userId,
          isButton: this.buttonSeat === seat.seatNo && dealtHere,
          isToAct: h ? h.toAct === seat.seatNo : false,
          lastAction,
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
      name: tableName(this.config, this.id),
      maxSeats: this.config.maxSeats,
      minBuyIn: minBuyIn(this.config),
      maxBuyIn: maxBuyIn(this.config),
      smallBlind: this.config.smallBlind,
      bigBlind: this.config.bigBlind,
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
      lastCall: this.lastHandNo !== null && !this.sessionEnded(),
      sessionEnded: this.sessionEnded(),
      autoDeal: this.autoDeal,
      paused: this.paused,
      actionSeconds: Math.round(this.config.actionMs / 1000),
      startedTs: this.startedTs,
      biggestPot: n(this.biggestPot),
      seats,
      // Watchers are a live-connection concept the Table can't see — the WS layer
      // fills the real roster (deduped, per-viewer) when it broadcasts. Default empty.
      watchers: [],
      legal,
      payouts: this.lastPayouts
        ? // Drop a lingering payout for any seat whose occupant has since changed,
          // so a newly-seated player doesn't show the departed winner's chips.
          Object.fromEntries(
            Object.entries(this.lastPayouts)
              .filter(([seatNo]) => this.handUsers.get(Number(seatNo)) === this.userIdAt(Number(seatNo)))
              .map(([k, v]) => [k, n(v)]),
          )
        : undefined,
      settlement: this.settleView(userId),
      chat: this.chatViewFor(userId),
      // ---- Phase-2 action features ----
      straddleAllowed: straddleAllowed(this.config),
      runItTwice: runItTwiceOn(this.config),
      bombPotEvery: bombEvery(this.config),
      youStraddle: this.wantStraddle.has(userId),
      straddleSeat: h ? h.straddleSeat : null,
      bombPotMode: h ? h.bombPot?.mode ?? null : null,
      bombArmed: this.bombArmed,
      runs: h ? h.runs : 1,
      boards: h ? (h.boards.length ? h.boards.map((b) => [...b]) : [[...h.board]]) : [],
      runoutPrompt: this.runoutPromptFor(youSeat, userId),
    };
  }
}

export class TableRegistry {
  private tables = new Map<string, Table>();
  private queues = new Map<string, Promise<unknown>>();
  private store: GameStore;
  private clock: Clock;

  constructor(store: GameStore = new InMemoryGameStore(), clock: Clock = realClock) {
    this.store = store;
    this.clock = clock;
  }

  /**
   * Serialize a table's persistence so writes COMMIT IN ORDER. Durability is
   * write-behind (the caller never awaits), but the writes for a table must not
   * race: concurrent saves would deadlock on the seat replace, and a completed
   * hand's archive must land after the table row that its foreign key needs.
   * Each op is chained onto the table's previous op.
   */
  private enqueue(id: string, op: () => Promise<void>): void {
    const run = () => op().catch((e) => console.error(`felt: persist failed for ${id}`, e));
    const prev = this.queues.get(id) ?? Promise.resolve();
    this.queues.set(id, prev.then(run, run));
  }

  private wire(t: Table): void {
    // Snapshot EAGERLY at hook time (state may advance before the write runs),
    // then enqueue the deferred, ordered write.
    t.setOnPersist(() => {
      const snap = t.snapshot();
      this.enqueue(t.id, () => this.store.saveTable(snap));
    });
    t.setOnHandArchived((a) => {
      this.enqueue(t.id, () => this.store.appendHand(a));
    });
  }

  /** Await all pending write-behind persistence (tests / graceful shutdown). */
  async flush(): Promise<void> {
    await Promise.all([...this.queues.values()]);
  }

  getOrCreate(id: string): Table {
    let t = this.tables.get(id);
    if (!t) {
      t = new Table(
        id,
        { smallBlind: 1, bigBlind: 2, maxSeats: 9, actionMs: 60_000, timeBankMs: 30_000 },
        this.clock,
      );
      this.wire(t);
      this.tables.set(id, t);
    }
    return t;
  }
  get(id: string): Table | undefined {
    return this.tables.get(id);
  }

  /** Permanently remove a table (the owner closed it) — from memory and the store.
   *  Its final settle-up is archived to the permanent history FIRST (the table's
   *  own rows are about to be deleted), then the table is dropped. */
  remove(id: string): void {
    const t = this.tables.get(id);
    if (!t) return;
    const archive = t.settlementArchive(); // capture while roster + ledger are intact
    t.dispose(); // kill pending timers first, or a late fire would re-persist the row
    this.tables.delete(id);
    // Ordered after any pending saves: archive the settle-up, then delete the table.
    this.enqueue(id, async () => {
      if (archive) await this.store.archiveSettlement(archive);
      await this.store.deleteTable(id);
    });
  }

  /**
   * Close every table idle longer than `maxIdleMs` — no hand, seat change, buy-in,
   * or host action in that window. Returns the removed ids so the caller can send
   * seated sockets back to the lobby. Reuses `remove()`, so pending timers are
   * disposed before the cascading DB delete (no orphaned timer re-persists the row).
   */
  sweepIdle(maxIdleMs: number): string[] {
    const cutoff = this.clock.now() - maxIdleMs;
    // A paused table is deliberately dormant ("pause overnight, settle tomorrow")
    // — it generates no activity BY DESIGN, so sweeping it would erase a live
    // session's ledger. Paused tables wait for the host, however long that takes.
    const stale = [...this.tables.values()]
      .filter((t) => !t.paused && t.lastActivity() < cutoff)
      .map((t) => t.id);
    for (const id of stale) this.remove(id);
    return stale;
  }

  /** Every live table, for the lobby (newest first). */
  list(): Table[] {
    return [...this.tables.values()].reverse();
  }

  /** The lobby's settle-up history: every LIVE table's current standings plus the
   *  permanent archive of closed sessions, newest first. Live tables (still going)
   *  sort above the archive; the archive is already newest-first by end time. */
  async settlementHistory(viewerId: string): Promise<SettledSessionView[]> {
    const live = [...this.tables.values()]
      .map((t) => t.liveSettlementView(viewerId))
      .filter((v): v is SettledSessionView => v !== null)
      .sort((a, b) => (b.startedTs ?? 0) - (a.startedTs ?? 0));
    const archived: SettledSessionView[] = (await this.store.loadSettlements()).map((s) => ({
      id: s.id,
      tableId: s.tableId,
      name: s.name,
      smallBlind: s.smallBlind,
      bigBlind: s.bigBlind,
      handsPlayed: s.handsPlayed,
      startedTs: s.startedTs,
      endedTs: s.endedTs,
      live: false,
      settlement: s.settlement,
    }));
    return [...live, ...archived];
  }

  /** A short, unambiguous, human-shareable join code (no 0/O/1/I). */
  private freshId(): string {
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    for (let attempt = 0; attempt < 50; attempt++) {
      let id = "";
      for (let i = 0; i < 5; i++) id += alphabet[cryptoRandomInt(alphabet.length)];
      if (!this.tables.has(id)) return id;
    }
    throw new Error("could not allocate a table id");
  }

  /**
   * Create a brand-new lobby table from a player's "full config" form. Validates
   * the cross-field constraints the wire schema can't, persists the (empty) table
   * immediately so it survives a reboot, and returns it ready to join.
   */
  create(
    opts: {
      name: string;
      smallBlind: number;
      bigBlind: number;
      maxSeats: number;
      minBuyIn: number;
      maxBuyIn: number;
      bots?: BotStyle[];
      straddle?: boolean;
      runItTwice?: boolean;
      bombPotEvery?: number;
      bombPotAnte?: number;
      bombPotMode?: BombPotMode;
    },
    hostUserId?: string,
  ): Table {
    const name = opts.name.trim();
    if (!name) throw new Error("table needs a name");
    if (opts.bigBlind < opts.smallBlind) throw new Error("big blind must be ≥ small blind");
    if (opts.maxBuyIn < opts.minBuyIn) throw new Error("max buy-in must be ≥ min buy-in");
    if (opts.minBuyIn < opts.bigBlind) throw new Error("min buy-in must cover the big blind");
    const t = new Table(
      this.freshId(),
      {
        smallBlind: opts.smallBlind,
        bigBlind: opts.bigBlind,
        maxSeats: opts.maxSeats,
        actionMs: 60_000,
        timeBankMs: 30_000,
        name,
        minBuyIn: opts.minBuyIn,
        maxBuyIn: opts.maxBuyIn,
        straddleAllowed: opts.straddle ?? false,
        runItTwice: opts.runItTwice ?? false,
        bombPotEvery: opts.bombPotEvery ?? 0,
        bombPotAnte: opts.bombPotAnte,
        bombPotMode: opts.bombPotMode ?? "flop",
      },
      this.clock,
    );
    // The creator owns the table from the start — so they can manage or delete it
    // (from the lobby) even before sitting. `sit` only claims host if none is set.
    if (hostUserId) t.hostUserId = hostUserId;
    // New tables auto-deal by default so hands flow on their own once someone deals
    // the first one — the game shouldn't stall between hands waiting on a click.
    // (Restored tables keep their stored preference; this only sets fresh ones.)
    t.autoDeal = true;
    this.wire(t);
    // Pre-seat any requested bots, leaving at least one seat for the creator.
    if (opts.bots?.length) t.preseatBots(opts.bots.slice(0, opts.maxSeats - 1));
    this.tables.set(t.id, t);
    t.persistNow(); // write the (bot-seeded) table so the lobby survives a restart
    return t;
  }

  /**
   * Boot recovery: rebuild every persisted table from its last checkpoint. Any
   * unfinished hand is voided (never persisted), so tables come back at their
   * last completed state. Call once at startup, before serving.
   */
  async rehydrate(): Promise<void> {
    for (const snap of await this.store.loadTables()) {
      const t = Table.restore(snap, this.clock);
      this.wire(t);
      this.tables.set(t.id, t);
    }
  }
}
