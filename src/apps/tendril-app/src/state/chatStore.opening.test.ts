import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api/bridge", () => ({ bridge: { getConfig: vi.fn(async () => ({})) } }));
vi.mock("../api/agentsApi", () => ({ agentsApi: { listAgents: vi.fn() } }));
vi.mock("../api/chatApi", async (original) => ({
  ...(await original<object>()),
  onChatEvent: vi.fn(async () => () => {}),
  chatApi: {
    listSessions: vi.fn(),
    getSession: vi.fn(),
    getQueue: vi.fn(async () => []),
    postMessage: vi.fn(),
    deleteQueuedItem: vi.fn(),
    executeTurn: vi.fn(),
    cancelTurn: vi.fn(),
    generatingSessions: vi.fn(),
    getGenerating: vi.fn(async () => []),
  },
}));

import { agentsApi } from "../api/agentsApi";
import { chatApi } from "../api/chatApi";
import type { ChatSession } from "../types/chat";
import { ChatStore } from "./chatStore";

const saved = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => saved.get(k) ?? null,
  setItem: (k: string, v: string) => void saved.set(k, v),
  removeItem: (k: string) => void saved.delete(k),
});

const chat = (id: string, content = "hello"): ChatSession =>
  ({
    id,
    title: id,
    agentId: "claude",
    modelId: "default",
    createdAt: "2026-12-14T00:00:00Z",
    updatedAt: "2026-12-14T00:00:00Z",
    messages: [{ id: `${id}-1`, role: "assistant", content, timestamp: "2026-12-14T00:00:00Z" }],
  }) as unknown as ChatSession;

const never = <T,>() => new Promise<T>(() => {});

describe("opening a conversation", () => {
  beforeEach(() => {
    saved.clear();
    vi.clearAllMocks();
    vi.mocked(agentsApi.listAgents).mockReset().mockResolvedValue([]);
    vi.mocked(chatApi.listSessions).mockReset().mockResolvedValue([]);
    vi.mocked(chatApi.getSession).mockReset().mockImplementation(async (id) => chat(id));
  });

  it("opens a ticket manager directly without waiting for discovery, catalog, or queue", async () => {
    const sessionId = "manager-a--ticket-42";
    vi.mocked(agentsApi.listAgents).mockReturnValue(never());
    vi.mocked(chatApi.listSessions).mockReturnValue(never());
    vi.mocked(chatApi.getQueue).mockReturnValueOnce(never());
    const store = new ChatStore({planId:"ticket-42", sessionTitle:"Issue", sessionId});
    try {
      await store.init();
      await store.init();
      expect(store.getState().activeSession?.id).toBe(sessionId);
      expect(chatApi.listSessions).not.toHaveBeenCalled();
      expect(chatApi.getSession).toHaveBeenCalledExactlyOnceWith(sessionId, 60);
    } finally {
      store.destroy();
    }
  });

  it("does not wait for the agent catalog", async () => {
    vi.mocked(agentsApi.listAgents).mockReturnValue(never());
    vi.mocked(chatApi.listSessions).mockResolvedValue([chat("a")]);
    const store = new ChatStore();
    void store.init();
    await vi.waitFor(() => expect(store.getState().activeSession?.id).toBe("a"));
    store.destroy();
  });

  it("shows one opened before at once, then takes the daemon's copy", async () => {
    const store = new ChatStore();
    await store.selectSession("a");
    await store.selectSession("b");

    let arrive = (_: ChatSession) => {};
    vi.mocked(chatApi.getSession).mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    const opening = store.selectSession("a");
    expect(store.getState().activeSession?.id).toBe("a");
    arrive(chat("a", "newer"));
    await opening;
    expect(store.getState().activeSession?.messages[0].content).toBe("newer");
  });

  it("stays on a conversation opened while an older list was loading", async () => {
    let arrive = (_: ChatSession[]) => {};
    vi.mocked(chatApi.listSessions).mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    const store = new ChatStore();
    const listing = store.fetchSessions();
    await store.selectSession("new");
    arrive([chat("old")]);
    await listing;
    expect(store.getState().activeSessionId).toBe("new");
  });
});

it("opens a manager once without waiting for a slow queue", async () => {
  const store = new ChatStore();
  vi.mocked(chatApi.getSession).mockReset().mockResolvedValue(chat("manager-a"));
  vi.mocked(chatApi.getQueue).mockReturnValueOnce(never());
  await Promise.all([store.selectSession("manager-a"), store.selectSession("manager-a")]);
  expect(chatApi.getSession).toHaveBeenCalledTimes(1);
  expect(store.getState().activeSession?.id).toBe("manager-a");
  store.destroy();
});

it("ignores an older manager response after switching away and back", async () => {
  const store = new ChatStore();
  let resolve = (_: ChatSession) => {};
  vi.mocked(chatApi.getSession).mockReset().mockImplementation(async (id) => chat(id))
    .mockReturnValueOnce(new Promise((done) => (resolve = done)));
  const old = store.selectSession("manager-a");
  await store.selectSession("manager-b");
  await store.selectSession("manager-a");
  resolve(chat("manager-a", "obsolete"));
  await old;
  expect(store.getState().activeSession?.messages[0].content).toBe("hello");
  vi.mocked(chatApi.getSession).mockReturnValueOnce(never());
  void store.selectSession("manager-b");
  expect(store.getState().activeSession?.id).toBe("manager-b");
  store.destroy();
});

it("keeps the open conversation usable and retries a lost summary refresh", async () => {
  vi.useFakeTimers();
  const store = new ChatStore();
  try {
    vi.mocked(chatApi.getSession).mockReset().mockResolvedValue(chat("manager-shop"));
    await store.selectSession("manager-shop");
    vi.mocked(chatApi.listSessions).mockReset()
      .mockRejectedValueOnce({ code: "HTTP_ERROR", message: "Timeout" })
      .mockResolvedValue([chat("manager-shop")]);
    await Promise.all([store.fetchSessions(),store.fetchSessions()]);
    expect(store.getState().error).toBeNull();
    expect(store.getState().activeSession?.id).toBe("manager-shop");
    expect(chatApi.listSessions).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3001);
    expect(chatApi.listSessions).toHaveBeenCalledTimes(2);
    expect(store.getState().sessions).toHaveLength(1);
  } finally {
    store.destroy();
    vi.useRealTimers();
  }
});

describe("queued messages during consecutive turns", () => {
  const id = "manager-a";
  const first = { id: "first", prompt: "carry on", createdAt: "2026-12-14T00:00:00Z" };
  const second = { ...first, id: "second" };
  const started = (store: ChatStore) => store.handleChatEvent({
    type: "chat.message_added",
    sessionId: id,
    message: { id: "sent", role: "user", content: first.prompt, timestamp: first.createdAt },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(chatApi.getSession).mockReset().mockImplementation(async (key) => chat(key));
    vi.mocked(chatApi.getQueue).mockReset().mockResolvedValue([]);
  });

  it("refreshes a scheduled wake-up on turn start without dropping user prompts", async () => {
    const store = new ChatStore();
    const wake = { ...first, role: "system", prompt: "Wake-up you scheduled for yourself: check CI" };
    vi.mocked(chatApi.getQueue).mockResolvedValueOnce([wake, second]).mockResolvedValueOnce([second]);
    await store.selectSession(id);
    expect(store.getState().queuedItems).toEqual([wake, second]);
    store.handleChatEvent({ type: "chat.generating_state", sessionId: id, isGenerating: true });
    await vi.waitFor(() => expect(store.getState().queuedItems).toEqual([second]));
    store.destroy();
  });

  it("drops only the claimed prompt while the agent keeps working", async () => {
    const store = new ChatStore();
    vi.mocked(chatApi.getQueue).mockResolvedValueOnce([first, second]).mockResolvedValueOnce([second]);
    await store.selectSession(id);
    store.handleChatEvent({ type: "chat.generating_state", sessionId: id, isGenerating: true });
    started(store);
    await vi.waitFor(() => expect(store.getState().queuedItems).toEqual([second]));
    expect(store.getState().isGenerating).toBe(true);
    store.destroy();
  });

  it("ignores a stale enqueue response after the user message appears", async () => {
    const store = new ChatStore();
    await store.selectSession(id);
    vi.mocked(chatApi.postMessage).mockResolvedValueOnce({ queued: true, id: first.id });
    let finish = (_items: typeof first[]) => {};
    vi.mocked(chatApi.getQueue).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const sending = store.sendMessage(first.prompt, { enqueue: true });
    await vi.waitFor(() => expect(chatApi.getQueue).toHaveBeenCalledTimes(2));
    started(store);
    finish([first]);
    await sending;
    expect(store.getState().queuedItems).toEqual([]);
    store.destroy();
  });

  it("never cancels or resends a prompt the daemon already claimed", async () => {
    const store = new ChatStore();
    vi.mocked(chatApi.getQueue).mockResolvedValueOnce([first]);
    vi.mocked(chatApi.deleteQueuedItem).mockResolvedValueOnce(false);
    await store.selectSession(id);
    store.handleChatEvent({ type: "chat.generating_state", sessionId: id, isGenerating: true });
    await store.sendQueuedNow(first.id);
    expect(chatApi.deleteQueuedItem).toHaveBeenCalledWith(id, first.id);
    expect(chatApi.cancelTurn).not.toHaveBeenCalled();
    expect(chatApi.executeTurn).not.toHaveBeenCalled();
    expect(store.getState().queuedItems).toEqual([]);
    store.destroy();
  });

  it("repairs a missed message event while still generating", async () => {
    const store = new ChatStore();
    vi.mocked(chatApi.getQueue).mockResolvedValueOnce([first]);
    vi.mocked(chatApi.generatingSessions).mockResolvedValueOnce([id]);
    await store.selectSession(id);
    expect(store.getState().queuedItems).toEqual([first]);
    await store.reconcileGenerating();
    await vi.waitFor(() => expect(store.getState().queuedItems).toEqual([]));
    store.destroy();
  });
});

describe("steering a running reply", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(chatApi.getSession).mockReset().mockImplementation(async (key) => chat(key));
    vi.mocked(chatApi.getQueue).mockReset().mockResolvedValue([]);
  });
  it("interrupts first, then sends directly without queueing", async () => {
    const store = new ChatStore();
    await store.selectSession("manager-a");
    store.handleChatEvent({ type: "chat.generating_state", sessionId: "manager-a", isGenerating: true });
    const steering = store.steerMessage("Use staging");
    expect(chatApi.cancelTurn).toHaveBeenCalledWith("manager-a");
    expect(chatApi.executeTurn).not.toHaveBeenCalled();
    store.handleChatEvent({ type: "chat.generating_state", sessionId: "manager-a", isGenerating: false });
    await steering;
    expect(chatApi.executeTurn).toHaveBeenCalledWith("manager-a",expect.objectContaining({prompt:"Use staging"}));
    expect(chatApi.postMessage).not.toHaveBeenCalled();
    store.destroy();
  });
  it("never sends a steering instruction into a different chat", async () => {
    const store = new ChatStore();
    await store.selectSession("manager-a");
    store.handleChatEvent({ type: "chat.generating_state", sessionId: "manager-a", isGenerating: true });
    const steering = store.steerMessage("Use staging");
    await store.selectSession("manager-b");
    store.handleChatEvent({ type: "chat.generating_state", sessionId: "manager-a", isGenerating: false });
    await expect(steering).rejects.toThrow("Conversation changed");
    expect(chatApi.executeTurn).not.toHaveBeenCalled();
    store.destroy();
  });
});
