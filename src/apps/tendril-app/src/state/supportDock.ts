import { useSyncExternalStore } from "react";

/**
 * Things minimised to the bottom right of the window, like chat heads: each one is a bubble, and one
 * at a time opens as a small floating window over whatever page is showing, so the operator can keep
 * a ticket or a manager at hand while they use the rest of the app.
 *
 * Two kinds: a support ticket (which reopens on the view it was minimised from, the ticket or its
 * manager chat), and a manager conversation (a project's main manager or one of its tabs, the support
 * manager included).
 *
 * Kept in local storage: what an operator has docked is a per-device convenience.
 */

export interface DockedTicket {
  kind?: "ticket";
  id: string;
  subject: string;
  partner?: string | null;
  /** Which side of the ticket to reopen on. */
  view?: "ticket" | "manager";
}

export interface DockedManager {
  kind: "manager";
  /** The manager's chat session. */
  id: string;
  project: string;
  /** "main", or the manager tab's id. */
  tab: string;
  title: string;
}

export type DockItem = DockedTicket | DockedManager;

export const isManager = (item: DockItem): item is DockedManager => item.kind === "manager";

interface DockState {
  docked: DockItem[];
  openId: string | null;
}

const KEY = "tendril.supportDock";
const MAX_DOCKED = 8;

const read = (): DockState => {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as DockState;
      return { docked: parsed.docked ?? [], openId: null };
    }
  } catch {
    // Private window or blocked storage: start empty.
  }
  return { docked: [], openId: null };
};

let state: DockState = read();
const listeners = new Set<() => void>();

const set = (next: DockState) => {
  state = next;
  try {
    localStorage.setItem(KEY, JSON.stringify({ docked: next.docked }));
  } catch {
    // Not persisted; still works for this session.
  }
  for (const l of listeners) l();
};

export const supportDock = {
  /** Minimises a ticket or a manager into a bubble (newest first), leaving it closed. */
  dock(item: DockItem) {
    const docked = [item, ...state.docked.filter((t) => t.id !== item.id)].slice(0, MAX_DOCKED);
    set({ docked, openId: null });
  },
  open(id: string) {
    set({ ...state, openId: state.openId === id ? null : id });
  },
  collapse() {
    set({ ...state, openId: null });
  },
  remove(id: string) {
    set({ docked: state.docked.filter((t) => t.id !== id), openId: state.openId === id ? null : state.openId });
  },
  /** Remembers which side of a docked ticket was showing, so it reopens there. */
  setTicketView(id: string, view: "ticket" | "manager") {
    const docked = state.docked.map((t) => (t.id === id && !isManager(t) ? { ...t, view } : t));
    set({ ...state, docked });
  },
};

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useSupportDock = (): DockState => useSyncExternalStore(subscribe, () => state, () => state);
