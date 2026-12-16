import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { supportApi } from "./support";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../utils/tauri", () => ({ isTauri: () => true }));
const send = vi.mocked(invoke);

beforeEach(async () => {
  await supportApi.disconnect();
  send.mockReset();
});

it("shares an inbox request across opening and prefetching, keeping both filters separate", async () => {
  const page = { tickets: [{ id: "1" }] };
  send.mockResolvedValue(page);
  await Promise.all([supportApi.list(false), supportApi.list(false)]);
  expect(supportApi.cachedBoard()).toEqual(page);
  await supportApi.list(false);
  expect(send).toHaveBeenCalledTimes(1);
  await supportApi.list(true);
  expect(send).toHaveBeenCalledTimes(2);
});

it("prefetches without receipts, invalidates on reply and retries failures", async () => {
  send.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ id: "1" });
  await expect(supportApi.get("1")).rejects.toThrow("offline");
  await Promise.all([supportApi.get("1"), supportApi.get("1")]);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls.every(([, args]) => (args as { method: string }).method === "GET")).toBe(
    true,
  );
  expect(supportApi.cachedTicket("1")).toEqual({ id: "1" });
  await supportApi.reply("1", "test", false);
  expect(supportApi.cachedTicket("1")).toBeNull();
});

it("does not let an older request repopulate the cache after disconnect", async () => {
  let release!: () => void;
  send.mockReturnValueOnce(
    new Promise((resolve) => {
      release = () => resolve({ id: "1" });
    }),
  );
  const old = supportApi.get("1");
  await supportApi.disconnect();
  release();
  await old;
  expect(supportApi.cachedTicket("1")).toBeNull();
});

it.each(["PUT", "DELETE"])("invalidates the ticket and board on message %s", async (method) => {
  send.mockResolvedValue({ id: "1", tickets: [] });
  await Promise.all([supportApi.get("1"), supportApi.list(false)]);
  if (method === "PUT") await supportApi.editMessage("1", "m1", "New text");
  else await supportApi.deleteMessage("1", "m1");
  expect(send).toHaveBeenLastCalledWith("cmd_support", {
    method,
    path: "/api/support/tickets/1/messages/m1",
    body: method === "PUT" ? { content: "New text" } : null,
  });
  expect(supportApi.cachedBoard()).toBeNull();
  expect(supportApi.cachedTicket("1")).toBeNull();
});
