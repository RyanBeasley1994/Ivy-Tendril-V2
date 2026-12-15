import { fireEvent, render, screen, act } from "@testing-library/react";
import { test, vi, expect } from "vitest";
import { VoiceMode, spokenReply } from "./VoiceMode";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  sendMessage: vi.fn(),
  state: {
    activeSessionId: "manager-_global",
    isGenerating: false,
    activeSession: { messages: [] as { id: string; role: string; content: string }[] },
  },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("../../state/chatStore", () => ({
  chatStore: { getState: () => mocks.state, sendMessage: mocks.sendMessage },
}));

test("spoken output skips code blocks and link destinations", () => {
  expect(spokenReply("**Done** [view](https://example.com)\n```js\nsecret\n```")).toBe("Done view");
});

test("voice mode only listens after a click, speaks one response and stops on escape", async () => {
  vi.useFakeTimers();
  let starts = 0;
  mocks.invoke.mockImplementation(async (_cmd, { action }) => {
    if (action === "listen")
      return ++starts === 1
        ? { phase: "heard", text: "Any blockers?" }
        : { phase: "listening", text: "", voice: "Daniel" };
    if (action === "speak") return { phase: "speaking" };
    return { phase: "idle" };
  });
  mocks.sendMessage.mockImplementation(async () => {
    mocks.state.activeSession.messages.push(
      { role: "user", id: "u", content: "Any blockers?" },
      { role: "assistant", id: "new", content: "Two open reviews." },
    );
  });
  const view = render(<VoiceMode session="manager-_global" />);
  try {
    expect(mocks.invoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Voice mode"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2250);
    });
    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith("Any blockers?");
    expect(mocks.invoke).toHaveBeenCalledWith("cmd_global_voice", {
      action: "speak",
      text: "Two open reviews.",
    });
    expect(starts).toBe(2);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(mocks.invoke).toHaveBeenLastCalledWith("cmd_global_voice", {
      action: "stop",
      text: null,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(starts).toBe(2);
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});

test("casual speech uses the local model without a manager request", async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  let starts = 0;
  mocks.invoke.mockImplementation(async (cmd, { action }) => {
    if (cmd === "cmd_voice_reply") return "Of course.";
    if (action === "listen")
      return ++starts === 1
        ? { phase: "heard", text: "Can we talk?" }
        : { phase: "listening", text: "", voice: "Daniel" };
    return { phase: "idle" };
  });
  const view = render(<VoiceMode session="manager-_global" />);
  try {
    fireEvent.click(screen.getByText("Voice mode"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledWith("cmd_voice_reply", { prompt: "User: Can we talk?" });
    expect(mocks.invoke).toHaveBeenCalledWith("cmd_global_voice", {
      action: "speak",
      text: "Of course.",
    });
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});

test("global work leaves voice responsive and its answer waits for a quiet moment", async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  let starts = 0;
  let partial = "still talking";
  mocks.state.activeSession.messages = [];
  mocks.invoke.mockImplementation(async (cmd, { action }) => {
    if (cmd === "cmd_voice_reply") return "ASK_GLOBAL.";
    if (action === "listen" && ++starts === 1)
      return { phase: "heard", text: "What's happening today?" };
    if (action === "listen" || action === "status")
      return { phase: "listening", text: partial, voice: "Daniel" };
    return { phase: "idle" };
  });
  mocks.sendMessage.mockImplementation(async (prompt) => {
    mocks.state.isGenerating = true;
    mocks.state.activeSession.messages.push({ role: "user", id: "u2", content: prompt });
  });
  const view = render(<VoiceMode session="manager-_global" />);
  try {
    fireEvent.click(screen.getByText("Voice mode"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(starts).toBe(2);
    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith("What's happening today?");
    mocks.state.activeSession.messages.push({ role: "assistant", id: "a2", content: "All green." });
    mocks.state.isGenerating = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    const delivery = { action: "speakIfQuiet", text: "All green." };
    expect(mocks.invoke).not.toHaveBeenCalledWith("cmd_global_voice", delivery);
    partial = "";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(mocks.invoke).toHaveBeenCalledWith("cmd_global_voice", delivery);
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});
