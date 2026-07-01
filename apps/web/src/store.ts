import { create } from "zustand";
import type { TableView } from "@felt/protocol";

export type Status = "connecting" | "online" | "offline";

interface State {
  status: Status;
  view: TableView | null;
  userId: string;
  name: string;
  tableId: string;
  error: string | null;
  /** null = still checking the password gate; true/false = gated result. */
  gated: boolean | null;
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
  view: null,
  userId: persistentUserId(),
  name: localStorage.getItem("felt.name") ?? "",
  tableId: "main",
  error: null,
  gated: null,
  set,
}));
