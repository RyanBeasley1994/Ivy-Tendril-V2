import React from "react";
import { invoke } from "@tauri-apps/api/core";
import { Mic, Square, AudioLines } from "lucide-react";
import { chatStore } from "../../state/chatStore";
import { describeBridgeError } from "../../types/api";

type Status = {
  phase: "listening" | "permission" | "idle" | "speaking" | "heard" | "error";
  text: string;
  voice: string;
};
const voice = (action: string, text?: string) =>
  invoke<Status>("cmd_global_voice", { action, text: text ?? null });
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function spokenReply(content: string) {
  const cleaned = content
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "link")
    .replace(/[*#_`>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "See the details in chat.";
  if (cleaned.length <= 360) return cleaned;
  return cleaned.slice(0, 340).replace(/\s+\S*$/, "") + ". More in Global chat.";
}

const projectRequest =
  /\b(projects?|deploy(?:ed|ment|ments)?|builds?|managers?|git(?:hub)?|branches|PRs?|pull requests?|blockers?|agents?|missions?|repositories|repo|commits?|CI|merge|staging|production|release|tickets?|tasks?|workers?|codebase|worktree|global chat)\b/i;
const explicit = /^(?:please )?(?:ask global(?: chat)?|tell global(?: chat)?|steer)\b[,: ]*/i;

async function lightweightReply(prompt: string, recent: string[]) {
  if (explicit.test(prompt) || projectRequest.test(prompt) || prompt.length > 700) return null;
  if (/^(hi|hello|hey)( forge)?[.!?]*$/i.test(prompt)) return "Hi, I'm listening.";
  const input = [...recent.slice(-2), "User: " + prompt].join("\n").slice(-2200);
  const answer = await Promise.race([
    invoke<string>("cmd_voice_reply", { prompt: input }).catch(() => ""),
    delay(2300).then(() => ""),
  ]);
  if (typeof answer !== "string" || !answer.trim())
    return "I couldn't answer locally. Say ask Global followed by your question.";
  if (/^ASK[ _-]GLOBAL\b/i.test(answer.trim())) return null;
  return spokenReply(answer);
}

export function VoiceMode({ session }: { session: string }) {
  const [phase, setPhase] = React.useState("");
  const [pending, setPending] = React.useState(false);
  const [detail, setDetail] = React.useState("");
  const [name, setName] = React.useState("");
  const [error, setError] = React.useState("");
  const run = React.useRef(0);
  const active = React.useRef(false);
  const stop = React.useCallback(() => {
    if (!active.current) return;
    active.current = false;
    run.current++;
    setPending(false);
    setPhase("");
    setDetail("");
    void voice("stop").catch(() => {});
  }, []);
  React.useEffect(() => {
    const hidden = () => {
      if (document.hidden) stop();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") stop();
    };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("keydown", escape);
      stop();
    };
  }, [stop]);

  async function start() {
    if (active.current) return;
    active.current = true;
    const token = ++run.current;
    const live = () =>
      token === run.current && chatStore.getState().activeSessionId === session && !document.hidden;
    setError("");
    void invoke("cmd_voice_reply", { prompt: "" }).catch(() => {});
    const recent: string[] = [];
    let incoming = "";
    let request = 0;
    let waiting = false;
    const askGlobal = async (prompt: string, steer: boolean) => {
      const current = ++request;
      waiting = true;
      setPending(true);
      try {
        const previous = new Set(chatStore.getState().activeSession?.messages.map((m) => m.id));
        if (steer) await chatStore.steerMessage(prompt);
        else await chatStore.sendMessage(prompt);
        const until = Date.now() + 300000;
        while (live() && current === request && Date.now() < until) {
          const state = chatStore.getState();
          if (!state.isGenerating) {
            // Match our user message and the assistant immediately following it.
            // A newer typed turn must never be spoken as this request's answer.
            const messages = state.activeSession?.messages || [];
            const index = messages.findIndex(
              (m) => !previous.has(m.id) && m.role === "user" && m.content === prompt,
            );
            const reply = index >= 0 ? messages[index + 1] : undefined;
            if (reply?.role === "assistant" && reply.content.trim()) {
              incoming = spokenReply(reply.content);
              return;
            }
            if (
              messages.some((m) => m.role === "user" && !previous.has(m.id) && m.content !== prompt)
            )
              return;
          }
          await delay(150);
        }
        if (live() && current === request) incoming = "Check Global chat for the full reply.";
      } catch (e) {
        if (live() && current === request) {
          setError(describeBridgeError(e));
          incoming = "I couldn't confirm that with Global chat.";
        }
      } finally {
        if (live() && current === request) {
          waiting = false;
          setPending(false);
        }
      }
    };
    const speak = async (answer: string, whenQuiet = false) => {
      if (!live()) return false;
      let status = await voice(whenQuiet ? "speakIfQuiet" : "speak", answer);
      if (!live() || (whenQuiet && ["heard", "listening", "permission"].includes(status.phase)))
        return false;
      setPhase("Speaking");
      setDetail(answer);
      while (live() && status.phase === "speaking") {
        await delay(100);
        if (live()) status = await voice("status");
      }
      if (status.phase === "error") throw new Error(status.text);
      await delay(110);
      return true;
    };
    try {
      while (live()) {
        if (incoming) {
          const answer = incoming;
          incoming = "";
          await speak(answer);
          continue;
        }
        setPhase("Starting");
        setDetail("");
        let status = await voice("listen");
        let delivered = false;
        while (live() && ["permission", "listening"].includes(status.phase)) {
          setName(status.voice);
          setPhase(
            status.phase === "permission" ? "Allow microphone and speech access" : "Listening",
          );
          setDetail(status.text);
          if (
            incoming &&
            status.phase === "listening" &&
            !status.text &&
            (await speak(incoming, true))
          ) {
            incoming = "";
            delivered = true;
            break;
          }
          await delay(100);
          if (live()) status = await voice("status");
        }
        if (!live()) break;
        if (delivered) continue;
        if (status.phase === "error") throw new Error(status.text);
        const prompt = status.text.trim();
        if (
          status.phase !== "heard" ||
          !prompt ||
          /^(stop listening|end voice mode)[.!?]*$/i.test(prompt)
        )
          break;
        setDetail(prompt);
        setPhase("On device");
        const local = await lightweightReply(prompt, recent);
        if (!live()) break;
        if (local !== null) {
          recent.push("User: " + prompt + "\nAssistant: " + local);
          if (recent.length > 2) recent.shift();
          await speak(local);
          continue;
        }
        const steer = /^steer\b/i.test(prompt);
        const question = prompt.replace(explicit, "").trim();
        if (!question) {
          await speak("What should I ask Global?");
          continue;
        }
        if ((waiting || chatStore.getState().isGenerating) && !steer) {
          await speak("Global is busy. Say steer followed by your update to interrupt.");
          continue;
        }
        void askGlobal(question, steer);
        await delay(160);
        if (live() && !incoming && waiting) await speak("I'll ask Global.");
      }
    } catch (e) {
      if (live()) setError(describeBridgeError(e));
    } finally {
      if (token === run.current) stop();
    }
  }

  return (
    <div className="flex max-w-full flex-wrap items-center justify-end gap-2 text-xs">
      {error && (
        <span role="alert" className="max-w-sm text-destructive">
          {error}
        </span>
      )}
      {phase && (
        <span role="status" className="flex items-center gap-2 text-muted-foreground">
          <AudioLines className="size-4 text-primary motion-safe:animate-pulse" />
          {phase} · {name || "British English"}
          {pending && " · Global working"}
        </span>
      )}
      {phase === "Speaking" && (
        <button className="text-primary" onClick={() => void voice("stop")}>
          Skip reply
        </button>
      )}
      <button
        type="button"
        className="inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 hover:bg-muted"
        title="Short answers stay on this Mac. Project questions go to Global chat. Escape stops voice mode."
        onClick={() => (phase ? stop() : void start())}
      >
        {phase ? (
          <>
            <Square className="size-3 fill-current" />
            End voice
          </>
        ) : (
          <>
            <Mic className="size-4" />
            Voice mode
          </>
        )}
      </button>
      {phase && (
        <span className="basis-full max-w-md truncate text-right text-muted-foreground">
          {detail || "Say “Ask Global” for project help · Esc to end"}
        </span>
      )}
    </div>
  );
}
