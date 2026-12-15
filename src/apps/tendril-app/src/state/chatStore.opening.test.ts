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
    vi.mocked(agentsApi.listAgents).mockReset().mockResolvedValue([]);
    vi.mocked(chatApi.listSessions).mockReset().mockResolvedValue([]);
    vi.mocked(chatApi.getSession).mockReset().mockImplementation(async (id) => chat(id));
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
