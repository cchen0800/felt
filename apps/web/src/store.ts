import { create } from "zustand";
import type { LobbyTableView, TableView } from "@kig/protocol";

export type Status = "connecting" | "online" | "offline";
/** Which screen: the lobby (table list) or a specific table. */
export type Mode = "lobby" | "table";

interface State {
  status: Status;
  mode: Mode;
  view: TableView | null;
  lobby: LobbyTableView[] | null;
  userId: string;
  name: string;
  tableId: string;
  error: string | null;
  /** null = still checking the password gate; true/false = gated result. */
  gated: boolean | null;
  /** True while the hero's bet-sizing tray is open — the table fades the hero's
   *  own cards/nameplate so they don't collide with the popover. */
  betTray: boolean;
  /** True when the player chose "Watch instead" from the lobby — show the live
   *  table as a spectator rather than the buy-in screen (until they take a seat). */
  watching: boolean;
  set: (p: Partial<State>) => void;
}

function persistentUserId(): string {
  const key = "felt.userId";
  let id = localStorage.getItem(key);
  if (!id) {
    id = "u_" + Math.random().toString(36).slice(2, 10);
    localStorage.setItem(key, id);
  }
  return id;
}

export const useStore = create<State>((set) => ({
  status: "connecting",
  mode: "lobby",
  view: null,
  lobby: null,
  userId: persistentUserId(),
  name: localStorage.getItem("felt.name") ?? "",
  tableId: "",
  error: null,
  gated: null,
  betTray: false,
  watching: false,
  set,
}));
