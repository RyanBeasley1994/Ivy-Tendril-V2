import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api/bridge", () => ({ bridge: { getConfig: vi.fn(async () => ({})) } }));
vi.mock("../api/agentsApi", () => ({ agentsApi: { listAgents: vi.fn() } }));
vi.mock("../api/chatApi", () => ({ chatApi: { generatingSessions: vi.fn() } }));

import { chatApi } from "../api/chatApi";
import { ChatStore } from "./chatStore";

vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });

const storeOn = (session: string) => {
  const store = new ChatStore();
  (store as unknown as { state: { activeSessionId: string } }).state.activeSessionId = session;
  return store;
};

describe("sending to a manager that may be busy", () => {
  beforeEach(() => vi.mocked(chatApi.generatingSessions).mockResolvedValue([]));

  it("sends straight in when the manager is idle", async () => {
    const store = storeOn("s1");
    const send = vi.spyOn(store, "sendMessage").mockResolvedValue();
    expect(await store.sendOrQueue("hi")).toEqual({ queued: false });
    expect(send).toHaveBeenCalledWith("hi", { enqueue: false });
  });

  it("queues when the daemon says a turn is running, even if the local flag lags", async () => {
    vi.mocked(chatApi.generatingSessions).mockResolvedValue(["s1"]);
    const store = storeOn("s1");
    const send = vi.spyOn(store, "sendMessage").mockResolvedValue();
    expect(await store.sendOrQueue("hi")).toEqual({ queued: true });
    expect(send).toHaveBeenCalledWith("hi", { enqueue: true });
  });

  it("queues when a turn starts between the check and the send", async () => {
    const store = storeOn("s1");
    const send = vi.spyOn(store, "sendMessage").mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce();
    expect(await store.sendOrQueue("hi")).toEqual({ queued: true });
    expect(send).toHaveBeenNthCalledWith(2, "hi", { enqueue: true });
  });

  it("still fails when even queueing is refused", async () => {
    const store = storeOn("s1");
    vi.spyOn(store, "sendMessage").mockRejectedValue(new Error("down"));
    await expect(store.sendOrQueue("hi")).rejects.toThrow("down");
  });

  it("tries a direct send when the daemon cannot be asked", async () => {
    const store = storeOn("s1");
    vi.mocked(chatApi.generatingSessions).mockImplementationOnce(() => Promise.reject(new Error("offline")));
    const send = vi.spyOn(store, "sendMessage").mockResolvedValue();
    expect(await store.sendOrQueue("hi")).toEqual({ queued: false });
    expect(send).toHaveBeenCalledWith("hi", { enqueue: false });
  });
});
