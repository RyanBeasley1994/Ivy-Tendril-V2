import { useWakeWord, setWakeWord, takeVoice, releaseVoice } from "../../state/wakeWord";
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
    // Keep the identifier in chat and preserve any qualification after it.
    .replace(
      /(^|[.!?]\s+)(?:the )?(?:existing )?(?:review )?(?:order|job|task|session)(?: id)? is [a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12},? and /gi,
      "$1",
    )
    .replace(/\b[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\b/gi, "the ID shown in chat")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "See the details in chat.";
  if (cleaned.length <= 400) return cleaned;
  // A preview must end at a complete sentence, even if the next one is
  // too long. Leave the full answer in the conversation.
  const sentences = new Intl.Segmenter("en-GB", { granularity: "sentence" });
  let preview = "";
  for (const { segment } of sentences.segment(cleaned)) {
    if (preview && preview.length + segment.length > 360) break;
    if (segment.length > 600) break;
    preview += segment;
  }
  if (!preview) return "That’s a long answer. I’ve put the full details in Global chat.";
  if (preview === cleaned) return cleaned;
  return preview.trimEnd() + " More in Global chat.";
}

const projectRequest =
  /\b(projects?|deploy(?:ed|ment|ments)?|builds?|managers?|git(?:hub)?|branches|PRs?|pull requests?|blockers?|agents?|missions?|repositories|repo|commits?|CI|merge|staging|production|release|support|tickets?|tasks?|workers?|codebase|worktree|global chat)\b/i;
const explicit = /^(?:please )?(?:ask global(?: chat)?|tell global(?: chat)?|steer)\b[,: ]*/i;

const generalQuestion =
  /^(?:what (?:is|are|does)|what[’']s|how (?:do|does|can)|explain|define|why (?:do|does))\b/i;
const needsContext =
  /\b(my|our|this|these|those|last|latest|current|today|yesterday|now|status|progress|we|you|happening|waiting|unread|open|pending|urgent|outstanding|blocked|failed|failing)\b/i;

function acknowledgement(question: string, turn: number) {
  if (turn % 2) {
    if (/\b(deploy(?:ed|ments?)?|release)\b/i.test(question)) return "Let me check the deployment.";
    if (/\b(PRs?|pull requests?)\b/i.test(question)) return "I'll check the pull requests.";
  }
  const replies = [
    "Hmm, let me take a look.",
    "Just checking that for you.",
    "Give me a second to check.",
    "Let me see.",
  ];
  return replies[turn % replies.length];
}

export async function lightweightReply(prompt: string, recent: string[]) {
  const general = generalQuestion.test(prompt) && !needsContext.test(prompt);
  if (explicit.test(prompt) || (!general && projectRequest.test(prompt)) || prompt.length > 700)
    return null;
  const greeting = prompt
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (/^(hi|hello|hey)( there| forge)?$/.test(greeting)) return "Hi, I'm listening.";
  if (
    /^(?:(?:hi|hello|hey)(?: there| forge)? )?(?:how are you(?: doing| feeling)?|howre you|hows it going|how are things)(?: today| forge)?$/.test(
      greeting,
    )
  )
    return "I'm doing well, thanks. How are you?";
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
  const wake = useWakeWord();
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
    releaseVoice();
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

  React.useEffect(() => {
    const pending = wake.pending;
    if (!pending) return;
    const activate = () => {
      if (!document.hidden && chatStore.getState().activeSessionId === session) void start(pending);
    };
    activate();
    document.addEventListener("visibilitychange", activate);
    return () => document.removeEventListener("visibilitychange", activate);
  }, [wake.pending, session]);

  async function start(trigger?: { text: string }) {
    if (active.current || !takeVoice(trigger)) return;
    active.current = true;
    const token = ++run.current;
    const live = () =>
      token === run.current && chatStore.getState().activeSessionId === session && !document.hidden;
    setError("");
    void invoke("cmd_voice_reply", { prompt: "" }).catch(() => {});
    let initial = trigger?.text.trim();
    let interrupted: Status | undefined;
    const recent: string[] = [];
    let incoming = "";
    let request = 0;
    let waiting = false;
    let checking = "";
    let checkAt = 0;
    let nextUpdateAt = 0;
    const askGlobal = async (prompt: string, steer: boolean) => {
      const current = ++request;
      waiting = true;
      checking = acknowledgement(prompt, current);
      checkAt = Date.now() + 750;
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
          incoming = "I couldn't check that just now.";
        }
      } finally {
        if (live() && current === request) {
          waiting = false;
          checking = "";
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
      if (status.phase === "listening" || status.phase === "heard") {
        // Native playback stopped mid-reply. Reuse the live recognition task
        // instead of issuing listen again and losing the start of the sentence.
        interrupted = status;
        return true;
      }
      // A manager result may arrive during a local answer. Reopen the mic
      // first and let the user respond before playing the background result.
      nextUpdateAt = Date.now() + 1000;
      await delay(110);
      return true;
    };
    try {
      if (trigger && !initial) await speak("Yes?");
      while (live()) {
        if (incoming && !interrupted && Date.now() >= nextUpdateAt) {
          const answer = incoming;
          incoming = "";
          await speak(answer);
          continue;
        }
        setPhase("Starting");
        setDetail("");
        let status: Status =
          interrupted ??
          (initial ? { phase: "heard", text: initial, voice: "" } : await voice("listen"));
        const cutIn = !!interrupted;
        interrupted = undefined;
        initial = "";
        let delivered = false;
        while (live() && ["permission", "listening"].includes(status.phase)) {
          setName(status.voice);
          setPhase(
            status.phase === "permission" ? "Allow microphone and speech access" : "Listening",
          );
          setDetail(status.text);
          // Acknowledge once, only during a quiet pause. A real answer can
          // arrive during playback and must survive until the next loop.
          if (status.text) checking = "";
          if (
            !incoming &&
            waiting &&
            checking &&
            status.phase === "listening" &&
            Date.now() >= checkAt
          ) {
            const phrase = checking;
            checking = "";
            if (await speak(phrase, true)) {
              delivered = true;
              break;
            }
          }
          if (
            incoming &&
            Date.now() >= nextUpdateAt &&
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
        if (status.phase === "heard" && /^stop listening[.!?]*$/i.test(prompt)) {
          setWakeWord(false);
          break;
        }
        if (status.phase !== "heard" || !prompt || /^end voice mode[.!?]*$/i.test(prompt)) break;
        setDetail(prompt);
        setPhase("On device");
        if (cutIn && /^(?:stop|pause|wait|quiet|skip|hold on|one second)[.!?]*$/i.test(prompt))
          continue;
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
          await speak("What would you like me to check?");
          continue;
        }
        if ((waiting || chatStore.getState().isGenerating) && !steer) {
          await speak("I'm still working on that. Say steer if you'd like me to change direction.");
          continue;
        }
        void askGlobal(question, steer);
        await delay(100);
      }
    } catch (e) {
      if (live()) setError(describeBridgeError(e));
    } finally {
      if (token === run.current) stop();
    }
  }

  return (
    <div className="flex max-w-full flex-wrap items-center justify-end gap-2 text-xs">
      <button
        type="button"
        role="switch"
        aria-checked={wake.enabled}
        aria-label="Hey Forge"
        className={wake.enabled ? "text-primary" : "text-muted-foreground hover:text-foreground"}
        title="Keep the microphone on while Forge runs. Only requests after Hey Forge go to Global chat."
        onClick={() => setWakeWord(!wake.enabled)}
      >
        Hey Forge · {wake.listening ? "Listening" : wake.enabled ? "On" : "Off"}
      </button>
      {wake.error && (
        <span role="alert" className="max-w-sm text-destructive">
          {wake.error}
        </span>
      )}
      {error && (
        <span role="alert" className="max-w-sm text-destructive">
          {error}
        </span>
      )}
      {phase && (
        <span role="status" className="flex items-center gap-2 text-muted-foreground">
          <AudioLines className="size-4 text-primary motion-safe:animate-pulse" />
          {phase} · {name || "British English"}
          {pending && " · Checking"}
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
          {detail || "Ask about your projects · Esc to end"}
        </span>
      )}
    </div>
  );
}
