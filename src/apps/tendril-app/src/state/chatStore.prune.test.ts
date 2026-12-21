import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api/bridge", () => ({ bridge: { getConfig: vi.fn(async () => ({})) } }));
vi.mock("../api/agentsApi", () => ({ agentsApi: { listAgents: vi.fn(async () => []) } }));
vi.mock("../api/chatApi", async (original) => ({
  ...(await original<object>()),
  onChatEvent: vi.fn(async () => () => {}),
  chatApi: {
    listSessions: vi.fn(),
    getSession: vi.fn(),
    getQueue: vi.fn(async () => []),
    deleteSession: vi.fn(async () => {}),
    getGenerating: vi.fn(async () => []),
    generatingSessions: vi.fn(async () => []),
  },
}));

import { chatApi } from "../api/chatApi";
import type { ChatSession } from "../types/chat";
import { ChatStore } from "./chatStore";

const saved = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => saved.get(k) ?? null,
  setItem: (k: string, v: string) => void saved.set(k, v),
  removeItem: (k: string) => void saved.delete(k),
});

const empty = (id: string): ChatSession =>
  ({ id, title: id, agentId: "claude", modelId: "default", createdAt: "2026-12-14T00:00:00Z", updatedAt: "2026-12-14T00:00:00Z", messages: [] }) as unknown as ChatSession;

describe("pruning empty conversations", () => {
  beforeEach(() => {
    saved.clear();
    vi.clearAllMocks();
  });

  it("deletes an abandoned chat but never a manager's, so a plain chat survives being empty", async () => {
    vi.mocked(chatApi.listSessions).mockResolvedValue([empty("0d1f-abandoned"), empty("manager-shop--tab-ab12cd34")]);
    const store = new ChatStore();
    try {
      await store.fetchSessions();
      await store.pruneEmptySessions();
      expect(chatApi.deleteSession).toHaveBeenCalledTimes(1);
      expect(chatApi.deleteSession).toHaveBeenCalledWith("0d1f-abandoned");
      expect(store.getState().sessions.map((s) => s.id)).toEqual(["manager-shop--tab-ab12cd34"]);
    } finally {
      store.destroy();
    }
  });

  it("opens an empty manager conversation: it becomes the active session with no error", async () => {
    const id = "manager-shop--tab-ab12cd34";
    vi.mocked(chatApi.listSessions).mockResolvedValue([]);
    vi.mocked(chatApi.getSession).mockResolvedValue(empty(id));
    const store = new ChatStore();
    try {
      await store.selectSession(id);
      const state = store.getState();
      expect(state.error).toBeNull();
      expect(state.activeSessionId).toBe(id);
      expect(state.activeSession?.id).toBe(id);
    } finally {
      store.destroy();
    }
  });
});
