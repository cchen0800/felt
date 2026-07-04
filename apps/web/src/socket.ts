import type { BotStyle, ClientMsg, CreateTable, GameAction, ServerMsg, TableView } from "@kig/protocol";
import { useStore } from "./store";
import { deriveScript, type Step } from "./choreograph";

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
let scriptTimer: ReturnType<typeof setTimeout> | undefined;
let pending: TableView | null = null; // newest server view held while a script plays
let playing = false;

function clearPacing() {
  clearTimeout(scriptTimer);
  scriptTimer = undefined;
  pending = null;
  playing = false;
  lastReal = null;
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
      playing = false;
      if (pending) {
        const p = pending;
        pending = null;
        applyTableView(p);
      }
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

function applyTableView(view: TableView) {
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

function open() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws`);

  ws.onopen = () => {
    useStore.setState({ status: "online" });
    resubscribe(); // restore whatever screen we were on, across reconnects
  };
  ws.onclose = () => {
    useStore.setState({ status: "offline" });
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(open, 1200);
  };
  ws.onerror = () => useStore.setState({ status: "offline" });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data) as ServerMsg;
    if (m.t === "table") applyTableView(m.view);
    else if (m.t === "lobby") useStore.setState({ lobby: m.tables, error: null });
    else if (m.t === "created") joinTable(m.tableId); // hop straight into the table we just made
    else if (m.t === "closed") enterLobby(); // the table's owner closed it — back to the lobby
    else if (m.t === "error") {
      useStore.setState({ error: m.msg });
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

/** Show the lobby: subscribe to the live table list. Keeps any seat we hold. */
export function enterLobby() {
  clearPacing(); // drop any held street view so it can't overwrite the lobby
  target = { kind: "lobby" };
  useStore.setState({ mode: "lobby", view: null, watching: false });
  send({ t: "lobby" });
}

// The invite target from a friend's link (`?t=<id>`), captured ONCE at load so
// repeated landing() calls (e.g. React StrictMode's double-invoked boot effect)
// stay consistent — otherwise the first call consumes the param and a second
// would wrongly fall back to the lobby.
const inviteTableId = typeof location !== "undefined" ? new URLSearchParams(location.search).get("t") : null;

/** First landing once signed in: jump straight into a shared invite table if the
 *  URL carried one, otherwise show the lobby. */
export function landing() {
  if (inviteTableId) {
    if (location.search) history.replaceState(null, "", location.pathname); // tidy the URL
    joinTable(inviteTableId);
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
  target = { kind: "table", tableId };
  useStore.setState({ tableId, watching: watch });
  send({ t: "join", tableId });
}

export const sit = (seatNo: number, buyIn: number) => send({ t: "sit", seatNo, buyIn });
export const sendChat = (text: string) => send({ t: "chat", text });
export const topUp = (amount: number) => send({ t: "topUp", amount });
export const leave = () => send({ t: "leave" });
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
 * Only the seat on the clock can act, so if the current view says it isn't our turn
 * we drop the tap before it hits the wire — that's almost always a double-tap whose
 * first tap already painted the optimistic view and cleared our turn, and the server
 * would only bounce it back as an error toast. Optimism itself is skipped mid-script
 * (we can't paint an exact frame then); the action still sends.
 */
export const act = (action: GameAction): void => {
  const v = useStore.getState().view;
  // Suppress a stale/duplicate tap before sending (the optimistic paint below has
  // already ended our turn, so a second tap reads as "not our turn" here).
  if (v && (v.legal === null || v.youSeat === null || v.toActSeat !== v.youSeat)) return;
  send({ t: "action", action });
  if (!v || v.legal === null || v.youSeat === null || v.toActSeat !== v.youSeat || playing) return;

  const seats = v.seats.map((s) => ({ ...s }));
  const me = seats.find((s) => s.seatNo === v.youSeat);
  if (!me) return;

  let pot = v.pot;
  if (action.kind === "fold") {
    me.status = "folded";
    me.hasCards = false; // the pod's cards muck via their exit animation
    me.lastAction = { kind: "fold", amount: me.committedThisRound };
  } else if (action.kind === "check") {
    me.lastAction = { kind: "check", amount: 0 }; // server reports 0 for a check
  } else {
    // call | bet | raise: slide a known number of chips from stack onto the felt.
    const target = action.kind === "raise" ? action.to : me.committedThisRound + v.legal.callAmount;
    const delta = Math.max(0, Math.min(target - me.committedThisRound, me.stack));
    me.stack -= delta;
    me.committedThisRound += delta;
    pot += delta;
    const allin = me.stack <= 0;
    me.status = allin ? "allin" : "active";
    me.lastAction = { kind: allin ? "allin" : action.kind === "call" ? "call" : v.currentBet === 0 ? "bet" : "raise", amount: me.committedThisRound };
  }
  me.isToAct = false;

  // Paint immediately, but DON'T overwrite `lastReal`: leaving it as the real
  // pre-action view means the server's follow-up still diffs through the deliberate
  // "action lands → hold a beat → move the spotlight" choreography (whose first frame
  // equals this optimistic view, so no flicker) rather than snapping the next player in.
  showTable({ ...v, seats, pot, toActSeat: null, deadlineTs: null, legal: null });
};
export const addBot = (seatNo: number, style: BotStyle, buyIn: number) => send({ t: "addBot", seatNo, style, buyIn });
export const removeBot = (seatNo: number) => send({ t: "removeBot", seatNo });
export const deleteTable = (tableId?: string) => send({ t: "deleteTable", ...(tableId ? { tableId } : {}) });
export const lastHand = (on: boolean) => send({ t: "lastHand", on });
export const setAutoDeal = (on: boolean) => send({ t: "setAutoDeal", on });
export const setPaused = (on: boolean) => send({ t: "setPaused", on });
