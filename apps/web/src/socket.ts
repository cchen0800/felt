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
export const act = (action: GameAction) => send({ t: "action", action });
export const addBot = (seatNo: number, style: BotStyle, buyIn: number) => send({ t: "addBot", seatNo, style, buyIn });
export const removeBot = (seatNo: number) => send({ t: "removeBot", seatNo });
export const deleteTable = (tableId?: string) => send({ t: "deleteTable", ...(tableId ? { tableId } : {}) });
export const lastHand = (on: boolean) => send({ t: "lastHand", on });
export const setAutoDeal = (on: boolean) => send({ t: "setAutoDeal", on });
export const setPaused = (on: boolean) => send({ t: "setPaused", on });
