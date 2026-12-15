import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { describeBridgeError } from "../types/api";
import { useManagerUnread } from "./managerUnread";
import { chatApi } from "../api/chatApi";

vi.mock("../api/chatApi", () => ({ chatApi: { getSession: vi.fn() } }));
const old = "2026-12-01T12:00:00Z";
const recent = "2026-12-02T12:00:00Z";
beforeEach(() => {
  localStorage.removeItem("tendril.managerSeen");
});

it("keeps read replies read across restart and preserves real offline replies", () => {
  const first = renderHook(() => useManagerUnread({
    A: { working: false, updatedAt: old, lastReplyAt: old },
    B: { working: false, updatedAt: old, lastReplyAt: old },
  }, null));
  first.unmount();
  const status = {
    A: { working: false, updatedAt: recent, lastReplyAt: old },
    B: { working: false, updatedAt: recent, lastReplyAt: recent },
  };
  const second = renderHook((project: string | null) => useManagerUnread(status, project), { initialProps: null as string | null });
  expect([...second.result.current]).toEqual(["B"]);
  second.rerender("B");
  second.unmount();
  const third = renderHook(() => useManagerUnread(status, null));
  expect(third.result.current.size).toBe(0);
  third.unmount();
});

it("checks changed sessions on older servers and ignores quiet replies", async () => {
  localStorage.setItem("tendril.managerSeen", JSON.stringify({ A: old, B: old }));
  vi.mocked(chatApi.getSession).mockImplementation(async (id) => ({
    messages: [{ role: "assistant", content: id === "manager-a" ? "[quiet] checking" : "Ready", timestamp: recent }],
  } as Awaited<ReturnType<typeof chatApi.getSession>>));
  const status = { A: { working: false, updatedAt: recent }, B: { working: false, updatedAt: recent } };
  const view = renderHook(() => useManagerUnread(status, null));
  await waitFor(() => expect([...view.result.current]).toEqual(["B"]));
  view.unmount();
});

it("extracts nested error messages and avoids object placeholders", () => {
  expect(describeBridgeError({ code: "FAILED", message: "Send failed", details: "Offline" })).toBe("Send failed (Offline)");
  expect(describeBridgeError({ error: { message: "Try again" } })).toBe("Try again");
  expect(describeBridgeError({ message: "[object Object]" })).not.toContain("[object Object]");
});
