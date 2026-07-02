import type { BotStyle, ClientMsg, CreateTable, GameAction, ServerMsg } from "@kig/protocol";
import { useStore } from "./store";

let ws: WebSocket | null = null;
let started = false;
let pendingName: string | null = null; // set once the user has passed the gate + named themselves
/** What to (re)subscribe to on connect/reconnect: a specific table, or the lobby. */
let target: { kind: "lobby" } | { kind: "table"; tableId: string } | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

function resubscribe() {
  if (!target) return;
  if (target.kind === "lobby") return send({ t: "lobby" });
  const { userId } = useStore.getState();
  send({ t: "join", tableId: target.tableId, userId, name: pendingName ?? useStore.getState().name });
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
    if (m.t === "table") useStore.setState({ view: m.view, mode: "table", tableId: m.view.tableId, error: null });
    else if (m.t === "lobby") useStore.setState({ lobby: m.tables, error: null });
    else if (m.t === "created") joinTable(m.tableId); // hop straight into the table we just made
    else if (m.t === "closed") enterLobby(); // the table's owner closed it — back to the lobby
    else if (m.t === "error") useStore.setState({ error: m.msg });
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

/** Remember the name for (re)joins; used by the gate/name screens. */
export function setName(name: string) {
  pendingName = name;
  localStorage.setItem("felt.name", name);
  useStore.setState({ name });
}

/** Show the lobby: subscribe to the live table list. Keeps any seat we hold. */
export function enterLobby() {
  target = { kind: "lobby" };
  useStore.setState({ mode: "lobby", view: null });
  send({ t: "lobby" });
}

export function createTable(cfg: CreateTable) {
  send({ t: "create", ...cfg });
}

/** Join a specific table by id (uses the stored name/userId). */
export function joinTable(tableId: string) {
  target = { kind: "table", tableId };
  const { userId, name } = useStore.getState();
  useStore.setState({ tableId });
  send({ t: "join", tableId, userId, name: pendingName ?? name });
}

export const sit = (seatNo: number, buyIn: number) => send({ t: "sit", seatNo, buyIn });
export const topUp = (amount: number) => send({ t: "topUp", amount });
export const leave = () => send({ t: "leave" });
export const startHand = () => send({ t: "startHand" });
export const act = (action: GameAction) => send({ t: "action", action });
export const addBot = (seatNo: number, style: BotStyle, buyIn: number) => send({ t: "addBot", seatNo, style, buyIn });
export const removeBot = (seatNo: number) => send({ t: "removeBot", seatNo });
export const deleteTable = () => send({ t: "deleteTable" });
export const lastHand = (on: boolean) => send({ t: "lastHand", on });
