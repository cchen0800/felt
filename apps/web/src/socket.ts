import type { ClientMsg, GameAction, ServerMsg } from "@felt/protocol";
import { useStore } from "./store";

let ws: WebSocket | null = null;
let started = false;
let pendingName: string | null = null; // set once the user has passed the gate + named themselves
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

function open() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws`);

  ws.onopen = () => {
    useStore.setState({ status: "online" });
    if (pendingName) {
      const { tableId, userId } = useStore.getState();
      send({ t: "join", tableId, userId, name: pendingName }); // (re)join on connect/reconnect
    }
  };
  ws.onclose = () => {
    useStore.setState({ status: "offline" });
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(open, 1200);
  };
  ws.onerror = () => useStore.setState({ status: "offline" });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data) as ServerMsg;
    if (m.t === "table") useStore.setState({ view: m.view, error: null });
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

export function join(name: string) {
  const { tableId, userId } = useStore.getState();
  pendingName = name;
  localStorage.setItem("felt.name", name);
  useStore.setState({ name });
  send({ t: "join", tableId, userId, name });
}
export const sit = (seatNo: number, buyIn: number) => send({ t: "sit", seatNo, buyIn });
export const leave = () => send({ t: "leave" });
export const startHand = () => send({ t: "startHand" });
export const act = (action: GameAction) => send({ t: "action", action });
