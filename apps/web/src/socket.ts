import type { BotStyle, ClientMsg, CreateTable, GameAction, ServerMsg, TableView } from "@kig/protocol";
import { useStore } from "./store";
import { BEAT, deriveScript, type Step } from "./choreograph";

let ws: WebSocket | null = null;
let started = false;
/** What to (re)subscribe to on connect/reconnect: a specific table, or the lobby. */
let target: { kind: "lobby" } | { kind: "table"; tableId: string } | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

// --- choreography ---------------------------------------------------------
// The client is snapshot-only: the server sends whole TableViews and every
// component animates declaratively toward whatever is in the store. Writing
// each snapshot straight through makes a whole betting round, a run-out, and a
// showdown all land on one frame. Instead we diff consecutive views into a
// short staircase of intermediate views (see choreograph.ts) and play them on a
// timeline, so the table reads move-by-move. `lastReal` is the last genuine
// server view (what we diff against); intermediates never become `lastReal`.
let lastReal: TableView | null = null;
let latestReal: TableView | null = null; // newest server view, updated even mid-script
let scriptTimer: ReturnType<typeof setTimeout> | undefined;
let pending: TableView | null = null; // newest server view held while a script plays
let playing = false;
let actedTurnKey: string | null = null; // decision point we already sent an action for

function clearPacing() {
  clearTimeout(scriptTimer);
  scriptTimer = undefined;
  pending = null;
  playing = false;
  lastReal = null;
  latestReal = null;
  actedTurnKey = null;
}

function showTable(view: TableView) {
  useStore.setState({ view, mode: "table", tableId: view.tableId, error: null });
}

/** Play a derived script frame-by-frame, then flush any view that arrived mid-play. */
function play(steps: Step[], finalReal: TableView) {
  playing = true;
  let i = 0;
  const tick = () => {
    if (i >= steps.length) {
      lastReal = finalReal;
      // Hold the award moment after a choreographed completion: the pot slide +
      // stack count-up play AFTER the final frame lands, and an auto-dealt next
      // hand arriving mid-script would otherwise flush the instant the script
      // ends and stomp the payoff. `playing` stays true so newer views keep
      // coalescing into `pending` during the hold.
      const awarded =
        finalReal.phase === "complete" && finalReal.payouts && Object.keys(finalReal.payouts).length > 0;
      const hold = awarded && steps.length > 1 ? BEAT.award : 0;
      scriptTimer = setTimeout(() => {
        playing = false;
        if (pending) {
          const p = pending;
          pending = null;
          applyTableView(p);
        }
      }, hold);
      return;
    }
    const step = steps[i++]!;
    scriptTimer = setTimeout(() => {
      showTable(step.view);
      tick();
    }, step.delayBefore);
  };
  tick();
}

// --- turn alerts + pre-select ---------------------------------------------
// Both key off the REAL view stream (never choreography frames): an alert the
// moment the server puts you on the clock, and an armed check/fold that fires
// itself a beat after your turn opens.

const BASE_TITLE = typeof document !== "undefined" ? document.title : "Kig";
let preselectTimer: ReturnType<typeof setTimeout> | undefined;

const isMyTurn = (v: TableView | null): boolean =>
  !!v && v.youSeat !== null && v.toActSeat === v.youSeat && v.legal !== null;

function onRealView(prev: TableView | null, view: TableView) {
  // Pre-select is per-hand: a new hand (or leaving the table) clears it.
  if (!prev || prev.tableId !== view.tableId || prev.handNo !== view.handNo) {
    useStore.setState({ preselect: null });
  }
  const turnOpened = isMyTurn(view) && !isMyTurn(prev);
  if (turnOpened) {
    // A buzz on the wrist beats a spotlight you're not looking at. (No-op where
    // unsupported, e.g. iOS Safari — the title flash below covers hidden tabs.)
    try {
      navigator.vibrate?.(60);
    } catch {
      /* not supported */
    }
    if (document.hidden) document.title = "● Your turn — Kig";

    const armed = useStore.getState().preselect;
    if (armed === "checkfold") {
      // Fire like a fast player, not a robot: a short beat after the turn opens.
      clearTimeout(preselectTimer);
      preselectTimer = setTimeout(() => {
        const real = latestReal;
        if (!isMyTurn(real) || useStore.getState().preselect !== "checkfold") return;
        useStore.setState({ preselect: null });
        act(real!.legal!.canCheck ? { kind: "check" } : { kind: "fold" });
      }, 350);
    }
  }
  if (!isMyTurn(view)) document.title = BASE_TITLE;
}

function applyTableView(view: TableView) {
  // Drop a view for a table we're no longer subscribed to. When you leave, the
  // server sends one last table snapshot (your conn is still in the table's
  // socket set as `leave` broadcasts) — a *seatless* view that would otherwise
  // race our optimistic switch to the lobby and strand you on the buy-in screen.
  // `target` is the screen we actually asked for, so gate on it.
  if (target?.kind !== "table" || target.tableId !== view.tableId) return;
  const prevReal = latestReal;
  latestReal = view; // the authoritative "now", even while a script is playing
  onRealView(prevReal, view);
  // Mid-script: keep only the newest server view; it's flushed when the script
  // finishes (coalescing anything that piled up during a long run-out).
  if (playing) {
    pending = view;
    return;
  }
  play(deriveScript(lastReal, view), view);
}

function resubscribe() {
  if (!target) return;
  // Identity (userId, display name, avatar) is derived server-side from the
  // session cookie — the client asserts nothing.
  if (target.kind === "lobby") return send({ t: "lobby" });
  send({ t: "join", tableId: target.tableId });
}

let pingTimer: ReturnType<typeof setInterval> | undefined;

function open() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws`);

  ws.onopen = () => {
    useStore.setState({ status: "online" });
    // App-level keepalive: broadcasts only fire on state change, so a quiet
    // table (everyone waiting, host away) would otherwise go silent long enough
    // for Cloudflare's ~100s idle timeout to kill the socket in production.
    clearInterval(pingTimer);
    pingTimer = setInterval(() => send({ t: "ping", text: "ka" }), 15_000);
    resubscribe(); // restore whatever screen we were on, across reconnects
  };
  ws.onclose = () => {
    useStore.setState({ status: "offline" });
    clearInterval(pingTimer);
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(open, 1200);
  };
  ws.onerror = () => useStore.setState({ status: "offline" });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data) as ServerMsg;
    if (m.t === "table") applyTableView(m.view);
    else if (m.t === "handLog") {
      // Only accept the log for the table we're actually watching (a late reply
      // for a table we just left must not leak into the new screen).
      if (target?.kind === "table" && target.tableId === m.tableId) useStore.setState({ handLog: m.hands });
    } else if (m.t === "lobby") useStore.setState({ lobby: m.tables, lobbyPeople: m.players, error: null });
    else if (m.t === "settlements") useStore.setState({ settlements: m.sessions });
    else if (m.t === "created") joinTable(m.tableId); // hop straight into the table we just made
    else if (m.t === "closed") enterLobby(); // the table's owner closed it — back to the lobby
    else if (m.t === "error") {
      useStore.setState({ error: m.msg });
      // A rejected action must not leave this turn locked — let the user re-tap.
      actedTurnKey = null;
      // A dead join target (e.g. an invite link to a table that was deleted) would
      // otherwise strand us mid-join with no view; fall back to the lobby.
      if (m.code === "NO_TABLE") enterLobby();
      // The session expired / was revoked — bounce back to the login screen.
      if (m.code === "AUTH") useStore.setState({ me: null });
    }
  };
}

/** Idempotent — safe under React StrictMode's double effect. */
export function connect() {
  if (started) return;
  started = true;
  open();
}

export function send(msg: ClientMsg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

/** Where to land after a refresh/PWA re-open: the table you were at, if any.
 *  sessionStorage is per-tab and survives reloads — exactly the "app hiccuped
 *  mid-hand" case — without pinning every future visit to an old table. */
const LAST_TABLE_KEY = "kig.lastTable";
const rememberTable = (tableId: string | null) => {
  try {
    if (tableId) sessionStorage.setItem(LAST_TABLE_KEY, tableId);
    else sessionStorage.removeItem(LAST_TABLE_KEY);
  } catch {
    /* storage unavailable (private mode) — landing just falls back to the lobby */
  }
};

/** Show the lobby: subscribe to the live table list. Going to the lobby is a true
 *  exit — the server releases any seat we held (cash out) so presence is single-state.
 *  This is the RAW switch used for forced exits (table closed, dead invite); a user-
 *  initiated exit goes through `requestLobby()`, which gates a live hand. */
export function enterLobby() {
  clearPacing(); // drop any held street view so it can't overwrite the lobby
  rememberTable(null); // an explicit lobby visit is the new landing target
  target = { kind: "lobby" };
  useStore.setState({ mode: "lobby", view: null, watching: false, handLog: null });
  send({ t: "lobby" });
}

/** Can the hero go to the lobby right now? Blocked only while seated in a LIVE hand
 *  ("finish this hand first"); watchers and between-hands players always can. Mirrors
 *  the server's `Table.leave` mid-hand guard so the button gives instant feedback. */
export const canLeaveNow = (view: TableView | null): boolean => !(view != null && view.youSeat !== null && view.phase === "playing");

/** User-initiated exit (‹ Lobby arrow / Dock "Leave"). Gated: seated in a live hand
 *  shows a note and stays put; otherwise leave optimistically (the server cashes out
 *  the seat). The optimistic switch is instant — no round-trip before the UI moves. */
export function requestLobby() {
  if (!canLeaveNow(useStore.getState().view)) {
    useStore.setState({ error: "Finish this hand first" });
    return;
  }
  enterLobby();
}

// The invite target from a friend's link (`?t=<id>`), captured ONCE at load so
// repeated landing() calls (e.g. React StrictMode's double-invoked boot effect)
// stay consistent — otherwise the first call consumes the param and a second
// would wrongly fall back to the lobby.
const inviteTableId = typeof location !== "undefined" ? new URLSearchParams(location.search).get("t") : null;

/** First landing once signed in: a shared invite link wins; otherwise return
 *  straight to the table this tab was at (a reload mid-hand must land you back
 *  at your seat, not the lobby, while your action clock burns); else the lobby.
 *  A dead remembered table bounces via the NO_TABLE error → enterLobby. */
export function landing() {
  let remembered: string | null = null;
  try {
    remembered = sessionStorage.getItem(LAST_TABLE_KEY);
  } catch {
    /* fall through to the lobby */
  }
  if (inviteTableId) {
    if (location.search) history.replaceState(null, "", location.pathname); // tidy the URL
    joinTable(inviteTableId);
  } else if (remembered) {
    joinTable(remembered);
  } else {
    enterLobby();
  }
}

export function createTable(cfg: CreateTable) {
  send({ t: "create", ...cfg });
}

/** Join a specific table by id (identity comes from the session). `watch` shows the
 *  live table as a spectator instead of the buy-in screen until you take a seat. */
export function joinTable(tableId: string, watch = false) {
  const switching = target?.kind !== "table" || target.tableId !== tableId;
  target = { kind: "table", tableId };
  rememberTable(tableId);
  useStore.setState({ tableId, watching: watch, ...(switching ? { handLog: null } : {}) });
  send({ t: "join", tableId });
}

/** Pull this table's recent-hands log (the "previous hands" viewer). Reply lands
 *  as a `handLog` message → store.handLog. Cheap enough to call on every open. */
export const requestHandHistory = () => send({ t: "handHistory" });

/** Pull the settle-up history for every table ever (live + archived, newest
 *  first) for the lobby's "past sessions" screen. Reply → store.settlements. */
export const requestSettlements = () => send({ t: "settlements" });

/** Voluntarily flash your hole card(s) after a fold / uncontested win. Reflected
 *  optimistically the instant you tap (the tapped card dims to "shown" now, not a
 *  round-trip later — CLAUDE.md UX rule); the authoritative view confirms it ~1 RTT
 *  on. We also patch the reconciliation baselines so an incoming broadcast landing
 *  in that window can't momentarily un-reveal what you just showed. */
export const showCards = (which: "both" | "first" | "second"): void => {
  send({ t: "showCards", which });
  const patch = (v: TableView | null): TableView | null => {
    if (!v) return v;
    return {
      ...v,
      seats: v.seats.map((s) =>
        s.isYou && s.shown
          ? { ...s, shown: [s.shown[0] || which !== "second", s.shown[1] || which !== "first"] }
          : s,
      ),
    };
  };
  const cur = patch(useStore.getState().view);
  if (cur) useStore.setState({ view: cur });
  latestReal = patch(latestReal);
  lastReal = patch(lastReal);
  if (pending) pending = patch(pending);
};

export const sit = (seatNo: number, buyIn: number) => send({ t: "sit", seatNo, buyIn });
export const sendChat = (text: string, kind: "text" | "emoji" = "text") => send({ t: "chat", text, kind });
export const topUp = (amount: number) => send({ t: "topUp", amount });
// The Dock "Leave" button shares the one gated exit: drop to the lobby (releasing
// the seat), unless a live hand blocks it ("finish this hand first"). The single
// `{t:"lobby"}` frame performs the server-side seat release — no separate `leave`.
export const leave = () => requestLobby();
export const startHand = () => send({ t: "startHand" });

/**
 * Reflect the hero's OWN action the instant they tap it, without waiting for the
 * server round-trip. Everything that changes on your own action is knowable and
 * exact on the client — the chip you push (0, the call amount, or the raise `to`),
 * your stack, the pot, and the fact that your turn is over — with no engine or
 * side-pot logic (that only affects the pot total, which moves by the same delta,
 * and the NEXT actor, which we don't guess: we just clear the clock). We paint that
 * optimistic view immediately, then send. The authoritative server view lands ~1
 * RTT later; the choreography diffs from this optimistic view, so the follow-up
 * (next player's turn, a street, a showdown, the award) flows on seamlessly.
 *
 * Taps are validated against `latestReal` — the newest REAL server view — never
 * the displayed frame. The choreography shows intermediate frames with
 * `toActSeat: null` while the action buttons are already up (the "action landed,
 * spotlight moves in a beat" staircase); a tap during that beat must count, not
 * silently drop. When one lands mid-script we fast-forward: the hero's own move
 * outranks the tail of the previous beat. Double-taps are deduped per decision
 * point (`actedTurnKey`), and a rejected action unlocks it (see onmessage).
 */
export const act = (action: GameAction): void => {
  const real = latestReal;
  if (!real || real.legal === null || real.youSeat === null || real.toActSeat !== real.youSeat) return;

  // One action per decision point. The optimistic paint can't be the guard (it
  // never touches `latestReal`), so key on the exact turn we're answering.
  const turnKey = `${real.tableId}|${real.handNo}|${real.street}|${real.toActSeat}|${real.currentBet}`;
  if (actedTurnKey === turnKey) return;

  // A dropped socket must not paint a success that silently rewinds on reconnect.
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    useStore.setState({ error: "reconnecting — try again in a moment" });
    return;
  }
  actedTurnKey = turnKey;
  clearTimeout(preselectTimer); // a manual action supersedes any armed pre-select
  useStore.setState({ preselect: null });
  send({ t: "action", action });

  // Fast-forward any playing script: the action that passed us the turn already
  // landed on its first frame, and the hero has moved on.
  clearTimeout(scriptTimer);
  scriptTimer = undefined;
  playing = false;
  pending = null;
  // The server's follow-up must diff from the state we acted on — its staircase's
  // first frame equals this optimistic view, so the handoff is flicker-free.
  lastReal = real;

  const seats = real.seats.map((s) => ({ ...s }));
  const me = seats.find((s) => s.seatNo === real.youSeat);
  if (!me) return;

  let pot = real.pot;
  if (action.kind === "fold") {
    me.status = "folded";
    me.hasCards = false; // the pod's cards muck via their exit animation
    me.lastAction = { kind: "fold", amount: me.committedThisRound };
  } else if (action.kind === "check") {
    me.lastAction = { kind: "check", amount: 0 }; // server reports 0 for a check
  } else {
    // call | bet | raise: slide a known number of chips from stack onto the felt.
    const target = action.kind === "raise" ? action.to : me.committedThisRound + real.legal.callAmount;
    const delta = Math.max(0, Math.min(target - me.committedThisRound, me.stack));
    me.stack -= delta;
    me.committedThisRound += delta;
    pot += delta;
    const allin = me.stack <= 0;
    me.status = allin ? "allin" : "active";
    me.lastAction = { kind: allin ? "allin" : action.kind === "call" ? "call" : real.currentBet === 0 ? "bet" : "raise", amount: me.committedThisRound };
  }
  me.isToAct = false;

  showTable({ ...real, seats, pot, toActSeat: null, deadlineTs: null, legal: null });
};
export const addBot = (seatNo: number, style: BotStyle, buyIn: number) => send({ t: "addBot", seatNo, style, buyIn });
export const removeBot = (seatNo: number) => send({ t: "removeBot", seatNo });
export const deleteTable = (tableId?: string) => send({ t: "deleteTable", ...(tableId ? { tableId } : {}) });
export const lastHand = (on: boolean) => send({ t: "lastHand", on });
export const setAutoDeal = (on: boolean) => send({ t: "setAutoDeal", on });
export const setActionTime = (seconds: number) => send({ t: "setActionTime", seconds });
export const setPaused = (on: boolean) => send({ t: "setPaused", on });
// --- Phase-2 action features ---
/** Toggle my own auto-straddle preference (posts a UTG straddle when I'm under the gun). */
export const straddle = (on: boolean) => send({ t: "straddle", on });
/** Host: arm the next hand as a bomb pot in the given board mode. */
export const bombNext = (mode: "flop" | "river") => send({ t: "bombNext", mode });
/** Respond to a run-it-twice offer while all-in. */
export const runItChoice = (choice: "once" | "twice") => send({ t: "runItChoice", choice });
/** Host: allow/disallow straddles for the table. */
export const setStraddle = (on: boolean) => send({ t: "setStraddle", on });
/** Host: enable/disable the run-it-twice offer for the table. */
export const setRunItTwice = (on: boolean) => send({ t: "setRunItTwice", on });
