import { quietManagerReply } from "../utils/managerReports";
import React from "react";
import { chatApi } from "../api/chatApi";
import { managerSessionId } from "./managerSessionId";
import type { ManagerActivity } from "./managerActivity";

/**
 * Which projects' managers have said something the operator has not seen: a finished turn — a task
 * reported back and the manager answered it — since the project was last open.
 *
 * "Seen" is the newest visible reply while its project was the open one, kept in
 * local storage per device. A project the store has never heard of starts as seen, so the first run
 * does not light up every project at once.
 */
const KEY = "tendril.managerSeen";

const read = (): Record<string, string> => {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
};

const write = (seen: Record<string, string>) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(seen));
  } catch {
    // Private window or blocked storage: unread lasts for this session only.
  }
};

export const useManagerUnread = (activity: ManagerActivity, activeProject: string | null): Set<string> => {
  const [seen, setSeen] = React.useState(read);

  const [legacy, setLegacy] = React.useState<Record<string, { updated: string; reply?: string }>>({});

  React.useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === KEY) setSeen(read());
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  React.useEffect(() => {
    const next = { ...seen };
    let changed = false;
    for (const [project, a] of Object.entries(activity)) {
      const at = a.lastReplyAt === undefined ? a.updatedAt : (a.lastReplyAt ?? "1970-01-01T00:00:00Z");
      if (!at || (a.working && project !== activeProject)) continue;
      if (!next[project] || (project === activeProject && Date.parse(at) > Date.parse(next[project]))) {
        next[project] = at;
        changed = true;
      }
    }
    if (changed) {
      write(next);
      setSeen(next);
    }
  }, [activity, activeProject, seen]);

  // Older daemons only expose a session timestamp. Verify apparent changes once, two at a
  // time, instead of treating every startup write as a reply or loading all histories at launch.
  React.useEffect(() => {
    let live = true;
    const pending = Object.entries(activity).filter(([project, a]) =>
      a.lastReplyAt === undefined && !a.working && project !== activeProject &&
      a.updatedAt && seen[project] && Date.parse(a.updatedAt) > Date.parse(seen[project]) &&
      legacy[project]?.updated !== a.updatedAt,
    );
    if (!pending.length) return;
    const resolve = async () => {
      const results = await Promise.all(pending.slice(0, 2).map(async ([project, a]) => {
        const session = await chatApi.getSession(managerSessionId(project), 12).catch(() => null);
        const reply = session?.messages.slice().reverse().find((m) =>
          m.role === "assistant" && m.content.trim() && !quietManagerReply(m.content),
        );
        return [project, { updated: a.updatedAt!, reply: reply?.timestamp }] as const;
      }));
      if (live) setLegacy((previous) => ({ ...previous, ...Object.fromEntries(results) }));
    };
    void resolve();
    return () => { live = false; };
  }, [activity, activeProject, seen, legacy]);

  return React.useMemo(() => {
    const unread = new Set<string>();
    for (const [project, a] of Object.entries(activity)) {
      if (project === activeProject || a.working || !seen[project]) continue;
      const at = a.lastReplyAt === undefined ? legacy[project]?.reply : a.lastReplyAt;
      if (at && Date.parse(at) > Date.parse(seen[project])) unread.add(project);
    }
    return unread;
  }, [activity, activeProject, seen, legacy]);
};
