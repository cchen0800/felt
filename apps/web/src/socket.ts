import type { BotStyle, ClientMsg, CreateTable, GameAction, ServerMsg, TableView } from "@kig/protocol";
import { useStore } from "./store";

let ws: WebSocket | null = null;
let started = false;
/** What to (re)subscribe to on connect/reconnect: a specific table, or the lobby. */
let target: { kind: "lobby" } | { kind: "table"; tableId: string } | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

// --- street pacing --------------------------------------------------------
// The client is snapshot-only: every server view is normally written straight
// to the store. Without a beat, a completed betting round and the next
// community card can paint on back-to-back frames, so a human never registers
// what happened. When the board grows within the same hand (flop→turn→river),
// we hold the just-finished state on screen for a short beat before revealing
// the new card, so the deal reads. Non-street updates apply immediately.
const STREET_BEAT_MS = 1000;
let pacedView: TableView | null = null; // newest view held during a beat
let paceTimer: ReturnType<typeof setTimeout> | undefined;

function clearPacing() {
  clearTimeout(paceTimer);
  paceTimer = undefined;
  pacedView = null;
}

function showTable(view: TableView) {
  useStore.setState({ view, mode: "table", tableId: view.tableId, error: null });
}

function applyTableView(view: TableView) {
  // Mid-beat: just keep the newest view; the running timer flushes it. This
  // coalesces any updates that arrive during the hold into one render.
  if (paceTimer !== undefined) {
    pacedView = view;
    return;
  }
  const prev = useStore.getState().view;
  const streetAdvanced =
    prev !== null &&
    prev.tableId === view.tableId &&
    prev.handNo === view.handNo &&
    view.board.length > prev.board.length;
  if (!streetAdvanced) {
    showTable(view);
    return;
  }
  pacedView = view;
  paceTimer = setTimeout(() => {
    const v = pacedView;
    clearPacing();
    if (v) showTable(v);
  }, STREET_BEAT_MS);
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
