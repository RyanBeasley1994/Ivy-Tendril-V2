/**
 * A one-shot request to land on a particular panel (and optionally a mission) of a project page.
 * The palette sets it, then navigates; the page takes it on mount, or immediately if already open.
 */
export type ProjectTab = "overview" | "missions" | "tasks" | "models" | "runtime" | "memory" | "artifacts" | "operations" | "collab";

export interface ProjectIntent {
  project?: string;
  tab?: ProjectTab;
  missionId?: string;
  /** Text to draft into the manager's composer, not send. */
  draft?: string;
}

let pending: ProjectIntent | null = null;
const listeners = new Set<() => void>();

export const setProjectIntent = (intent: ProjectIntent): void => {
  pending = intent;
  listeners.forEach((l) => l());
};

export const takeProjectIntent = (project?: string): ProjectIntent | null => {
  if (pending?.project && pending.project !== project) return null;
  const taken = pending;
  pending = null;
  return taken;
};

export const subscribeProjectIntent = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
