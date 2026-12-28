import { quietManagerReply } from "../../utils/managerReports";
import type { ChatMessage } from "../../types/chat";

/** What is worth asking a project manager, in place of the generic chat's suggestions. */
export const MANAGER_PROMPTS = [
  { label: "What's the state of things?", prompt: "Give me a quick status: what's running, what's stuck, and what needs me." },
  { label: "What should we build next?", prompt: "Looking at this project, what are the most valuable next things to build? Suggest three and recommend one." },
  { label: "Check my open PRs", prompt: "Check my open pull requests and their CI. Fix anything that's red by delegating it, and tell me what you did." },
  { label: "Tidy up the repo", prompt: "Look for stale branches, old worktrees and finished missions that can be cleaned up, and tell me what you'd remove." },
];

/** Tags the manager treats as instructions: the fast lane is the default, these opt in to more. */
export const MANAGER_MENTIONS = [
  { name: "@claude", description: "Run this task with Claude Code" },
  { name: "@codex", description: "Run this task with Codex" },
  { name: "@mission", description: "Plan and run it as a mission with milestones" },
  { name: "@plan", description: "Make a reviewable plan first" },
];

export const MANAGER_COMMANDS = [{ name: "/clear", description: "Start the conversation over" }];

/**
 * Only the operator and the manager talk here. Everything the daemon sends (the briefing, patrols,
 * wake-ups, worker reports) is for the manager, and its `[quiet]` answers to those are not news.
 */
export const isManagerNote = (m: ChatMessage): boolean =>
  m.role === "system" || (m.role === "assistant" && quietManagerReply(m.content));

/** The tab picked last on each project, so coming back opens the same one. A convenience only. */
const ACTIVE_TAB_KEY = "forge.managerTab.";

export const rememberTab = (project: string, tab: string) => {
  try {
    localStorage.setItem(ACTIVE_TAB_KEY + project, tab);
  } catch {
    /* storage unavailable: the main manager opens next time */
  }
};

export const rememberedTab = (project: string): string | null => {
  try {
    return localStorage.getItem(ACTIVE_TAB_KEY + project);
  } catch {
    return null;
  }
};

/**
 * Asking a project page to show one of its managers: "main" or a tab's id. A floating manager's
 * expand button uses it; the page picks it up on mount (the remembered tab) or at once if it is open.
 */
type TabRequest = { project: string; tab: string };
const tabListeners = new Set<(r: TabRequest) => void>();

export const requestManagerTab = (project: string, tab: string) => {
  rememberTab(project, tab);
  tabListeners.forEach((l) => l({ project, tab }));
};

export const subscribeManagerTabRequests = (listener: (r: TabRequest) => void): (() => void) => {
  tabListeners.add(listener);
  return () => tabListeners.delete(listener);
};
