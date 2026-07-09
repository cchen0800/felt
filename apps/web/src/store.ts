import { create } from "zustand";
import type { HandLogEntry, LobbyTableView, PersonView, SettledSessionView, TableView } from "@kig/protocol";
import type { Me } from "./api";

export type Status = "connecting" | "online" | "offline";
/** Which screen: the lobby (table list) or a specific table. */
export type Mode = "lobby" | "table";

interface State {
  status: Status;
  mode: Mode;
  view: TableView | null;
  lobby: LobbyTableView[] | null;
  /** Who else is standing in the lobby (excludes you) — the lobby-side presence roster. */
  lobbyPeople: PersonView[];
  /** The signed-in user (server-authoritative). null = unauthenticated. */
  me: Me | null;
  tableId: string;
  error: string | null;
  /** True while the hero's bet-sizing tray is open — the table fades the hero's
   *  own cards/nameplate so they don't collide with the popover. */
  betTray: boolean;
  /** True when the player chose "Watch instead" from the lobby — show the live
   *  table as a spectator rather than the buy-in screen (until they take a seat). */
  watching: boolean;
  /** Armed while waiting on others: auto-check when your turn opens (or fold if
   *  facing a bet). Cleared on use, on a manual action, and at every new hand. */
  preselect: "checkfold" | null;
  /** Recent completed hands (newest first) for the "previous hands" viewer.
   *  Pulled on demand from the server; null until first fetched, cleared on exit. */
  handLog: HandLogEntry[] | null;
  /** Settle-up history for every table ever (live + archived, newest first) — the
   *  lobby's "past sessions" screen. Pulled on demand; null until first fetched. */
  settlements: SettledSessionView[] | null;
  set: (p: Partial<State>) => void;
}

export const useStore = create<State>((set) => ({
  status: "connecting",
  mode: "lobby",
  view: null,
  lobby: null,
  lobbyPeople: [],
  me: null,
  tableId: "",
  error: null,
  betTray: false,
  watching: false,
  preselect: null,
  handLog: null,
  settlements: null,
  set,
}));