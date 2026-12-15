import { installWakeWord, setWakeWord } from "../../state/wakeWord";
import { fireEvent, render, screen, act } from "@testing-library/react";
import { test, vi, expect } from "vitest";
import { VoiceMode, spokenReply, lightweightReply } from "./VoiceMode";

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

test("a technical definition stays local but a project lookup goes to the manager", async () => {
  vi.clearAllMocks();
  mocks.invoke.mockResolvedValueOnce("It's a request to review and merge changes.");
  expect(await lightweightReply("What's a pull request?", [])).toContain("merge changes");
  expect(await lightweightReply("Have my pull requests merged?", [])).toBeNull();
  expect(mocks.invoke).toHaveBeenCalledTimes(1);
});

test("a slow project check gets one quiet acknowledgement and then the answer", async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.state.activeSession.messages = [];
  let first = true;
  const spoken: string[] = [];
  mocks.invoke.mockImplementation(async (_cmd, { action, text }) => {
    if (action === "listen" && first) {
      first = false;
      return { phase: "heard", text: "Check my PRs" };
    }
    if (action === "speakIfQuiet" || action === "speak") {
      spoken.push(text);
      return { phase: "idle" };
    }
    return { phase: "listening", text: "", voice: "Siri" };
  });
  mocks.sendMessage.mockImplementation(async (content) => {
    mocks.state.isGenerating = true;
    mocks.state.activeSession.messages.push({ role: "user", id: "q", content });
  });
  const view = render(<VoiceMode session="manager-_global" />);
  try {
    fireEvent.click(screen.getByText("Voice mode"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(spoken).toEqual(["I'll check the pull requests."]);
    mocks.state.activeSession.messages.push({
      role: "assistant",
      id: "answer",
      content: "Both merged.",
    });
    mocks.state.isGenerating = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(spoken).toEqual(["I'll check the pull requests.", "Both merged."]);
  } finally {
    view.unmount();
    mocks.state.isGenerating = false;
    vi.useRealTimers();
  }
});

test.each(["Check my projects", "", "Hi, how are you?"])(
  "wake opens Global and sends just the request once (%s)",
  async (tail) => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const open = vi.fn();
    const idle = { phase: "idle", text: "" };
    const listening = { phase: "listening", text: "", voice: "Siri" };
    let standby = 0;
    let awake = false;
    let heard = false;
    mocks.state.activeSession.messages = [];
    mocks.sendMessage.mockImplementation(async (prompt) => {
      mocks.state.activeSession.messages.push(
        { role: "user", content: prompt, id: "q" },
        { role: "assistant", content: "All good.", id: "a" },
      );
    });
    mocks.invoke.mockImplementation(async (cmd, { action }) => {
      if (cmd === "cmd_voice_reply") return "Local";
      if (action === "standby") {
        standby++;
        return listening;
      }
      if (action === "status" && !awake) {
        awake = true;
        return { phase: "wake", text: tail };
      }
      if (action === "listen" && !tail && !heard) {
        heard = true;
        return { phase: "heard", text: "Check my projects" };
      }
      return action === "listen" || action === "status" ? listening : idle;
    });
    const dispose = installWakeWord(open);
    const view = render(<VoiceMode session="manager-_global" />);
    try {
      expect(standby).toBe(0);
      fireEvent.click(screen.getByRole("switch"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(open).toHaveBeenCalledOnce();
      if (tail.startsWith("Hi")) {
        expect(mocks.sendMessage).not.toHaveBeenCalled();
        expect(mocks.invoke).toHaveBeenCalledWith("cmd_global_voice", {
          action: "speak",
          text: "I'm doing well, thanks. How are you?",
        });
      } else expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith("Check my projects");
      if (!tail)
        expect(mocks.invoke).toHaveBeenCalledWith("cmd_global_voice", {
          action: "speak",
          text: "Yes?",
        });
      expect(standby).toBe(1);
      fireEvent.keyDown(window, { key: "Escape" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(650);
      });
      expect(standby).toBe(2);
      fireEvent.click(screen.getByRole("switch"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(mocks.invoke).toHaveBeenLastCalledWith("cmd_global_voice", {
        action: "stop",
        text: null,
      });
    } finally {
      view.unmount();
      setWakeWord(false);
      dispose?.();
      platform.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  },
);

test.each(["Stop", "Check my builds"])(
  "interrupting speech preserves the first words: %s",
  async (prompt) => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    let starts = 0;
    let polls = 0;
    const listening = { phase: "listening", voice: "Siri", text: "" };
    mocks.state.isGenerating = false;
    mocks.state.activeSession.messages = [];
    mocks.invoke.mockImplementation(async (cmd, { action }) => {
      if (cmd === "cmd_voice_reply") return "ASK_GLOBAL";
      if (action === "listen" && ++starts === 1) return { phase: "heard", text: "Hi how are you" };
      if (action === "speak") return { phase: "speaking" };
      if (action === "status") {
        polls++;
        if (polls === 1) return { ...listening, text: prompt.split(" ")[0] };
        if (polls === 2) return { phase: "heard", text: prompt };
      }
      return listening;
    });
    mocks.sendMessage.mockImplementation(async () => {});
    const view = render(<VoiceMode session="manager-_global" />);
    try {
      fireEvent.click(screen.getByText("Voice mode"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(starts).toBe(1);
      expect(mocks.sendMessage).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      if (prompt === "Stop") expect(mocks.sendMessage).not.toHaveBeenCalled();
      else expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith(prompt);
      expect(starts).toBe(2);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  },
);

test("spoken previews end on a sentence and keep the qualification after a review ID", () => {
  const intro = "I couldn't reach the manager. " + "Details are still pending. ".repeat(10);
  const spoken = spokenReply(
    intro +
      "The existing review order is `12345678-aaaa-bbbb-cccc-123456789abc`, and I haven't added the instruction yet.",
  );
  expect(spoken).toBe(intro + "I haven't added the instruction yet.");
  expect(spokenReply("Two checks passed. " + "Longer details ".repeat(40))).toBe(
    "Two checks passed. More in Global chat.",
  );
});

test("support requests reach Global without invoking the local model", async () => {
  vi.clearAllMocks();
  expect(await lightweightReply("What's waiting in Support?", [])).toBeNull();
  expect(mocks.invoke).not.toHaveBeenCalled();
});

test("a manager update arriving during speech waits for the mic and a pause", async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.state.activeSession.messages = [];
  let starts = 0;
  let playing = false;
  const listening = { phase: "listening", text: "", voice: "Siri" };
  mocks.invoke.mockImplementation(async (_cmd, { action }) => {
    if (action === "listen" && ++starts === 1) return { phase: "heard", text: "Check my PRs" };
    if (action === "speakIfQuiet") {
      playing = true;
      return { phase: "speaking" };
    }
    if (action === "status" && playing) {
      playing = false;
      return { phase: "idle" };
    }
    return listening;
  });
  mocks.sendMessage.mockImplementation(async (content) => {
    mocks.state.isGenerating = true;
    mocks.state.activeSession.messages.push({ role: "user", id: "q", content });
  });
  const view = render(<VoiceMode session="manager-_global" />);
  try {
    fireEvent.click(screen.getByText("Voice mode"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(850);
    });
    expect(playing).toBe(true);
    mocks.state.activeSession.messages.push({ role: "assistant", id: "a", content: "All merged." });
    mocks.state.isGenerating = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(starts).toBe(3);
    expect(mocks.invoke.mock.calls.some(([, args]) => args.text === "All merged.")).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(mocks.invoke).toHaveBeenCalledWith("cmd_global_voice", {
      action: "speakIfQuiet",
      text: "All merged.",
    });
  } finally {
    view.unmount();
    mocks.state.isGenerating = false;
    vi.useRealTimers();
  }
});
