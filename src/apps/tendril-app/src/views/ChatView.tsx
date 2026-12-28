import { describeBridgeError } from "../types/api";
import { ManagerRecovery, recoveryRows } from "./chat/ManagerRecovery";
import { ManagerSecret } from "./chat/ManagerSecret";
import { LiveActivity } from "../components/chat/LiveActivity";
import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from "react";
import { ChatInput, ChatMessageList } from "@ivy-interactive/components/renderers";
import {
  VoiceRecorder,
  clipboardFiles,
  type VoiceStatus,
} from "@ivy-interactive/components/tendril";
import { cn, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, IconButton, Spinner, TooltipScope } from "@ivy-interactive/components/ui";
import { usePublishSidebarList } from "../state/sidebarListStore";
import { chatStore, type ChatState, type ChatStore } from "../state/chatStore";
import type { ChatMessage as ChatMessageDto } from "../types/chat";
import { chatLauncher } from "../state/chatLauncher";
import type { ChatMode } from "../state/appearance";
import { jobsStore } from "../state/jobsStore";
import { plansStore } from "../state/plansStore";
import type { Job, PlanSummary } from "../types/api";
import { PIN_TOP_PADDING, useChatAutoScroll } from "../hooks/useChatAutoScroll";
import {
  useChatMessageWindow,
  CHAT_VIRTUALIZATION_MIN_MESSAGES,
  estimateChatMessageHeight,
} from "../hooks/useChatMessageWindow";
import {
  ChatSearchDialog,
  DeleteChatSessionDialog,
  ImageLightbox,
  type ChatSearchSession,
  type LightboxImage,
} from "@ivy-interactive/components/dialogs";
import { ChatMessageRow } from "./ChatMessageRow";
import { ChatHeader, JobsMenu, SYNTHETIC_JOB_TYPE } from "./ChatHeader";
import { AgentPicker } from "../components/chat/AgentPicker";
import { ComposerAttachment } from "../components/chat/ComposerAttachment";
import { ErrorBanner } from "../components/ErrorBanner";
import { resolveJobState } from "../utils/jobStatus";
import {
  ArrowDown,
  HelpCircle,
  KeyRound,
  Mic,
  Paperclip,
  Plus,
  SendHorizontal,
  Square,
  Upload,
} from "lucide-react";
import { usePendingChatQuestions } from "../hooks/usePendingChatQuestions";
import { useWireframeBaseUrl } from "../api/proxyOrigin";
import { ChatEmptyState } from "./chat/ChatEmptyState";
import { ChatQueuedMessages } from "./chat/QueuedMessages";
import { needsMultipleLines } from "./chat/composerMetrics";
import { buildChatSamplePrompts, buildGreeting, type SamplePrompt } from "./chat/samplePrompts";
import { buildChatSidebarList, displayTitle } from "./chat/sidebarList";
import { useChatAttachments } from "./chat/useChatAttachments";
import { useTranslation } from "../i18n";

/**
 * The conversation's own pieces, split out of this file and re-exported so every caller keeps the
 * one import it already had: `PlanChatPanel` takes the plan prompts, `ConfigEditorView` the chip
 * type, and `chat-composer-multiline.test.ts` the measurement.
 */
export {
  buildChatSamplePrompts,
  buildPlanSamplePrompts,
  type SamplePrompt,
  type SamplePromptPlan,
} from "./chat/samplePrompts";
export { buildChatSidebarList, type ChatSidebarListActions } from "./chat/sidebarList";
export { needsMultipleLines } from "./chat/composerMetrics";

interface ChatViewProps {
  /** Opens the plan a system event or a spawned job refers to. */
  onOpenPlan?: (planId: string) => void;
  /**
   * The store this conversation is read from and written through. Defaults to the app-wide one the
   * Chat page owns; the chat beside a plan passes a plan-scoped instance, which is what V1's
   * `PlanChatView` does by holding its own `activeSessionId` over the one shared history service.
   */
  store?: ChatStore;
  /** The host keeps its own store alive while this view is hidden. */
  hostOwnsStore?: boolean;
  /**
   * `Chat.ContentView(embedded: true)`: this chat is hosted inside another page rather than being
   * the page. The table above {@link ChatView} says exactly what that turns off.
   */
  embedded?: boolean;
  /**
   * `ContentView`'s `greeting`. The Chat page passes the time-of-day line; the plan panel passes
   * `$"#{plan.Id} {plan.Title}"`, which is where the plan's name is shown — V1's embedded chat has
   * no title bar to put it in.
   */
  greeting?: string;
  /**
   * `ContentView`'s `headline`: `PlanChatView.Headline` embedded, V1's chat headline otherwise. A
   * function is read at each render, so a headline the host does not translate itself
   * (`PLAN_CHAT_HEADLINE`) still follows the language.
   */
  headline?: string | (() => string);
  /** `ContentView`'s `samplePrompts`. Absent means `SamplePrompts.ForChat` off the live plan list. */
  samplePrompts?: SamplePrompt[];
  renderEmptyState?: (draft: (text: string) => void) => React.ReactNode;
  composerPlaceholder?: string;
  /**
   * A line the host wants drafted into the composer, not sent — "Discuss with agent" on a plan page
   * is the one thing that asks for it. The token is what makes a repeat request work: an unchanged
   * string compares equal and nothing would move.
   */
  draftPrompt?: { text: string; token: number };
  /**
   * Messages the host keeps in the conversation (the model still reads them) but does not show.
   * The project manager's briefing is the one caller: it is instructions, not something said.
   */
  hideMessage?: (message: ChatMessageDto) => boolean;
  /**
   * Offered every prompt that starts with `/` before it is sent. Returning true means the host
   * handled it (a `/clear`, say) and nothing is sent to the agent.
   */
  onCommand?: (text: string) => Promise<boolean> | boolean;
  /** The `/` commands `onCommand` understands, offered in a menu as the operator types one. */
  commands?: { name: string; description: string }[];
  /** `@` tags offered in a menu as the operator types one anywhere in the message (`@claude`, `@mission`). */
  mentions?: { name: string; description: string }[];
}

/** The transcription socket the shared composer defaults to; the mic here speaks to the same one. */
const TRANSCRIPTION_URL = "wss://tendril-api.ivy.app/transcribe/ws";

/**
 * The conversation, which is `Apps/Chat/ContentView` — the *same* view whether it is the Chat page or
 * the panel beside a plan. V1 has exactly one chat view and two callers; `embedded` is the whole of
 * the difference, and `Apps/Views/PlanChatView` is the second caller.
 *
 * Every effect here that reaches outside this subtree, and what an embedded instance does with it.
 * Written out in full rather than gated where noticed: a sidebar publish or a webview listener
 * leaking out of the panel beside a plan is a bug nobody would think to look for in this file.
 *
 * | effect | embedded |
 * | --- | --- |
 * | `store.subscribe` / `store.init()` | **kept** — it is the conversation. The panel's store is its own, so `init()` opens a second `chat-event` listener; unmount `destroy()`s it, so a visit leaks nothing. |
 * | `store.pruneEmptySessions()` on unmount | **off**. V1 prunes in `ChatApp`, not in `ContentView`, and an embedded prune would reach chats the panel does not own. |
 * | `usePublishSidebarList` | **off**, and the list is not even built. `PlanChatView` publishes none, which is exactly why V1's embedded chat shows no session list. |
 * | `useWebviewFileDrop` | **kept** (scoped to container). In both standalone and embedded mode, it listens on the webview and uses `targetRef` to ensure drops made inside the chat area are accepted while drops elsewhere are ignored. |
 * | `ChatHeader` | **off**: V1 swaps the whole header for a right-aligned `JobsMenu` that appears only once the conversation has jobs. So no rename, no delete menu, and no new-chat button — `PlanChatView` passes `startNewChat: () => { }`. |
 * | composer keys, voice recorder, autoscroll, lightbox, `ResizeObserver` | **kept**: all of them are this instance's own DOM. |
 * | `jobsStore` / `plansStore` subscriptions | **kept**. Read-only, and `PlanChatView` subscribes to `JobsChanged` for the same reason — the jobs pill follows the live list. |
 *
 * There is no keyboard shortcut to gate: the composer's Enter handling is a `keydown` on its own
 * textarea, and every registered `useShortcut` in the app belongs to `App.tsx` or `PlanWorkspace`.
 */
export const ChatView: React.FC<ChatViewProps> = ({
  onOpenPlan,
  store = chatStore,
  hostOwnsStore = false,
  embedded = false,
  greeting: greetingOverride,
  headline: headlineOverride,
  samplePrompts: samplePromptsOverride,
  renderEmptyState,
  composerPlaceholder,
  draftPrompt,
  hideMessage,
  onCommand,
  commands,
  mentions,
}) => {
  const { t } = useTranslation("chat");
  const [storeState, setStoreState] = useState<ChatState>(() => store.getState());
  const [inputPrompt, setInputPrompt] = useState("");
  /** `ChatApp`'s own search trigger, opened from the Chats section's search icon. */
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  // The chat beside a plan resolves `wireframe` fences against that plan; the general chat page
  // has no plan, so a fence there renders a placeholder. The base names the daemon's origin, not
  // the app's -- see `useWireframeBaseUrl`.
  const wireframeBaseUrl = useWireframeBaseUrl(store.planId);

  const [activeLightboxImage, setActiveLightboxImage] = useState<LightboxImage | null>(null);
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(null);
  const [deleteSessionError, setDeleteSessionError] = useState<string | null>(null);
  const [isDeletingSession, setIsDeletingSession] = useState(false);
  const [jobs, setJobs] = useState<Job[]>(jobsStore.getState().jobs);
  const [plans, setPlans] = useState<PlanSummary[]>(plansStore.getState().plans);
  const [multiline, setMultiline] = useState(false);
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus>("idle");
  // What went wrong with voice input: our own "nothing transcribed" (translated when it renders, so
  // it follows a language change) or the recorder's message, shown as it came.
  const [voiceError, setVoiceError] = useState<
    { kind: "nothingTranscribed" } | { kind: "recorder"; message: string } | null
  >(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const inputRowRef = useRef<HTMLDivElement>(null);
  const recorderRef = useRef<VoiceRecorder | null>(null);
  const pinnedMessageRef = useRef<{ id: string; content: string } | null>(null);
  /**
   * What the composer holds right now, so callers that *append* to the prompt (the transcriber) do
   * not need the functional form of `setInputPrompt` - a functional updater cannot also write the
   * draft through to the store, because React may run it twice.
   */
  const composerTextRef = useRef("");
  /**
   * Which session {@link composerTextRef} belongs to. Compared before seeding so a re-render that
   * did not change the conversation leaves a prompt being typed alone, and so the text of the chat
   * being left is never written against the id of the chat being opened.
   */
  const composerSessionRef = useRef<string | null>(null);

  const requestComposerFocus = useCallback(() => {
    textareaRef.current?.focus();
  }, []);

  const syncMultiline = useCallback(() => {
    const el = textareaRef.current;
    if (el && !embedded) setMultiline(needsMultipleLines(el, inputRowRef.current));
  }, [embedded]);

  /** Grows the field with its content up to the ten-line ceiling the stylesheet caps it at. */
  const adjustTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    syncMultiline();
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [syncMultiline]);

  // The toolbar moving above or back beside the text changes the textarea's width, so its height
  // follows; on mount the textarea keeps its stylesheet height.
  const shownMultilineRef = useRef(multiline);
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el || shownMultilineRef.current === multiline) return;
    shownMultilineRef.current = multiline;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [multiline]);

  useEffect(() => {
    const row = inputRowRef.current;
    if (!row || typeof ResizeObserver === "undefined") return;
    let width = -1;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      adjustTextareaHeight();
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, [adjustTextareaHeight]);

  useEffect(() => () => recorderRef.current?.stop(), []);

  useEffect(() => {
    setStoreState({ ...store.getState() });
    const unsub = store.subscribe(() => {
      setStoreState({ ...store.getState() });
    });
    store.init().catch(() => {});
    return () => {
      unsub();
      if (hostOwnsStore) return;
      if (embedded) {
        // The panel owns this store, so it takes the `chat-event` subscription down with it rather
        // than leaving one behind per visit to a plan page. And it prunes nothing: V1 prunes in
        // `ChatApp`, not in the `ContentView` the panel is, and a prune here would reach chats the
        // panel never showed.
        store.destroy();
      } else {
        void store.pruneEmptySessions();
      }
    };
  }, [store, embedded, hostOwnsStore]);

  // The spawned jobs pill reads its statuses from the live job list.
  useEffect(() => {
    const unsub = jobsStore.subscribe(() => {
      setJobs([...jobsStore.getState().jobs]);
    });
    return unsub;
  }, []);

  // The empty state's chips are drawn from the plans that need attention, so they follow the plan
  // list rather than a snapshot taken when the view mounted.
  useEffect(() => {
    const unsub = plansStore.subscribe(() => {
      setPlans([...plansStore.getState().plans]);
    });
    return unsub;
  }, []);

  const {
    sessions,
    activeSessionId,
    activeSession,
    queuedItems,
    isGenerating,
    isCancelling,
    error,
    agents,
    selectedAgentId,
    selectedModelId,
    selectedEffort,
    hasEarlierMessages,
    loadingEarlier,
  } = storeState;

  /**
   * The single way the composer's text changes, so the store's per-session draft cannot drift from
   * what is on screen.
   *
   * It writes through `composerSessionRef` rather than `activeSessionId` so the callback identity
   * stays stable and a write can never land against a session the composer has already left.
   */
  const applyComposerText = useCallback(
    (text: string) => {
      composerTextRef.current = text;
      setInputPrompt(text);
      store.setComposerDraft(composerSessionRef.current, text);
      // The field's height is styled from its content, and the content arrives after this render.
      if (typeof requestAnimationFrame !== "undefined") {
        requestAnimationFrame(adjustTextareaHeight);
      }
    },
    [store, adjustTextareaHeight],
  );

  /**
   * Seeds the composer from the session's saved draft whenever the conversation on screen changes,
   * mount included.
   *
   * This is what makes a half-typed prompt survive leaving the Chat page: it is a `React.lazy`
   * route, so navigating away unmounts this component and everything in `useState` with it. V1 has
   * no equivalent because its `ChatWidget` stays mounted and keeps the prompt in plain component
   * state (`const [promptText, setPromptText] = useState("")`); the store is standing in for that
   * continuity, per session so one chat's prompt never appears in another's box.
   */
  useEffect(() => {
    const previous = composerSessionRef.current;
    if (previous === activeSessionId) return;
    composerSessionRef.current = activeSessionId;

    // A session that appeared *under* a prompt already being typed adopts it: the empty state has
    // no session until the first send creates one, and wiping the box at that moment would throw
    // away the very prompt that caused it.
    if (previous === null && composerTextRef.current) {
      store.setComposerDraft(activeSessionId, composerTextRef.current);
      return;
    }

    const draft = store.composerDraft(activeSessionId);
    composerTextRef.current = draft;
    setInputPrompt(draft);
    // The field's height is styled from its content, and the content arrived after this render.
    if (typeof requestAnimationFrame !== "undefined") {
      requestAnimationFrame(adjustTextareaHeight);
    }
  }, [store, activeSessionId, adjustTextareaHeight]);

  // Keyed on the token, not the text, so asking twice re-drafts the same line over an edited one.
  const draftToken = draftPrompt?.token ?? 0;
  const draftText = draftPrompt?.text ?? "";
  useEffect(() => {
    if (draftToken > 0) applyComposerText(draftText);
  }, [draftToken, draftText, applyComposerText]);

  /**
   * The jobs this conversation started. A job that has aged out of the live list keeps its place,
   * with the outcome recovered from the transcript — a conversation's own jobs disappearing from
   * the header is worse than showing one with a thinner label.
   */
  const spawnedJobs = useMemo(() => {
    const sessionId = activeSession?.id;
    // Two sources for the same fact, unioned as V1's `ToSessionDto` unions them. The job's own
    // `chatSessionId` is the durable one — the daemon recorded it when the job was submitted — and it
    // is what makes the header right after a reload, or when the `chat.job_spawned` announcing a job
    // arrived while another conversation was on screen. The session's `spawnedJobIds` then adds back
    // the jobs that have aged out of the live list, whose outcome the transcript still holds.
    const ids = [
      ...(sessionId ? jobs.filter((job) => job.chatSessionId === sessionId).map((j) => j.id) : []),
      ...(activeSession?.spawnedJobIds ?? []),
    ].filter((id, index, all) => all.indexOf(id) === index);
    if (ids.length === 0) return [];
    const history = activeSession?.messages ?? [];

    return ids
      .map((id): Job | undefined => {
        const live = jobs.find((job) => job.id === id);
        if (live) return live;

        const state = resolveJobState(id, jobs, history);
        if (state === "unknown") return undefined;
        return {
          id,
          type: SYNTHETIC_JOB_TYPE,
          project: "",
          status: state === "completed" ? "Completed" : "Failed",
        };
      })
      .filter((job): job is Job => job !== undefined);
    // `messages.length` rather than `messages`: the store appends to that array in place, so its identity
    // does not change when a message arrives and a memo keyed on it alone keeps its previous value
    // however many times the component re-renders. A job whose outcome is only knowable from a
    // just-arrived `[System Event]` would never appear.
  }, [
    activeSession?.id,
    activeSession?.spawnedJobIds,
    activeSession?.messages,
    activeSession?.messages.length,
    jobs,
  ]);

  const [secretSession, setSecretSession] = useState<string | null>(null);
  useEffect(() => setSecretSession(null), [activeSessionId]);
  const managerThread = activeSession?.id.startsWith("manager-");
  const prepareAction = useCallback((text: string) => {
    if (composerSessionRef.current !== activeSessionId) return;
    const current = composerTextRef.current;
    if (!current.split("\n").includes(text)) applyComposerText(current ? current + "\n" + text : text);
    textareaRef.current?.focus();
  }, [applyComposerText, activeSessionId]);

  const latestMessage = activeSession?.messages[activeSession.messages.length - 1];
  const streamContentKey = `${activeSession?.id ?? ""}-${activeSession?.messages.length ?? 0}-${latestMessage?.id ?? ""}-${latestMessage?.content.length ?? 0}-${latestMessage?.rawStream?.length ?? 0}-${isGenerating}`;

  const recoveries = useMemo(
    () => managerThread && activeSession ? recoveryRows(activeSession.messages, spawnedJobs, isGenerating) : [],
    // Stream events can update the active session in place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [managerThread, activeSession?.messages, streamContentKey, spawnedJobs, isGenerating],
  );

  const {
    scrollContainerRef,
    anchorRef,
    spacerRef,
    isAtBottom,
    scrollToTail,
    resetToTail,
    pinMessage,
    retargetPin,
    clearPin,
  } = useChatAutoScroll({
    content: streamContentKey,
    isGenerating,
  });

  // Opening a conversation lands on its latest message, not its first. The list is windowed and its
  // rows settle their heights over a few frames, so the jump is repeated until the layout stops moving.
  const openedSessionId = activeSession?.id;
  const openedMessageCount = activeSession?.messages.length ?? 0;
  useEffect(() => {
    if (!openedSessionId || openedMessageCount === 0) return;
    let frames = 0;
    let frame = requestAnimationFrame(function jump() {
      resetToTail();
      if (++frames < 8) frame = requestAnimationFrame(jump);
    });
    return () => cancelAnimationFrame(frame);
    // Only a different conversation re-anchors; messages arriving later follow the tail on their own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openedSessionId, openedMessageCount > 0]);

  // Scrolling back: a long conversation opens on its newest window, and older messages are fetched as
  // the top comes into view. The scroll position is held across the prepend so the reader stays on the
  // message they were reading rather than being thrown to the top of what just arrived.
  const earlierAnchorRef = useRef<{ height: number; top: number } | null>(null);
  const loadEarlier = useCallback(() => {
    const el = scrollContainerRef.current;
    if (el) earlierAnchorRef.current = { height: el.scrollHeight, top: el.scrollTop };
    void store.loadEarlierMessages();
  }, [scrollContainerRef, store]);
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || !hasEarlierMessages) return;
    const onScroll = () => {
      if (el.scrollTop < 240 && !loadingEarlier) loadEarlier();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  });
  const oldestMessageId = activeSession?.messages[0]?.id;
  useLayoutEffect(() => {
    const anchor = earlierAnchorRef.current;
    const el = scrollContainerRef.current;
    if (!anchor || !el || loadingEarlier) return;
    earlierAnchorRef.current = null;
    const restore = () => {
      el.scrollTop = anchor.top + (el.scrollHeight - anchor.height);
    };
    restore();
    // Rows settle their measured heights over the next frames.
    requestAnimationFrame(() => {
      restore();
      requestAnimationFrame(restore);
    });
  }, [oldestMessageId, loadingEarlier, scrollContainerRef]);

  const mainRef = useRef<HTMLElement>(null);

  const {
    attachments,
    setAttachments,
    isDraggingOver,
    stagingPaths,
    stagingRef,
    fileInputRef,
    processFiles,
    handleFileInputChange,
    handleAttachClick,
    handleRemoveAttachment,
    handleDragOver,
    handleDragEnter,
    handleDragLeave,
    handleDrop,
  } = useChatAttachments({
    activeSessionId: activeSession?.id,
    embedded,
    targetRef: mainRef,
  });

  /**
   * The bug this page was the centre of: this used to call `store.createSession` directly, so the
   * `chatMode` setting was ignored by the header button, the Chats-list "+", and -- through
   * `ShellLayout`'s `(source?.onNew ?? onNewChat)` -- the collapsed rail's flyout and its
   * Cmd/Ctrl+Alt+N chord too. All four now go through V1's single `ChatLauncher`.
   */
  const handleCreateSession = async (override?: ChatMode) => {
    try {
      const target = await chatLauncher.startNew(override);
      // Only when the user stayed here: focusing this composer after being sent to a terminal pane
      // would pull the caret out of the pane the press just opened.
      if (target === "chat") requestComposerFocus();
    } catch {
      // Handled in store
    }
  };

  /** Deleting a conversation is confirmed first: V1 puts a dialog in front of it. */
  /**
   * Deletes the session the dialog is asking about, keeping the dialog open on failure so the
   * rejection can be read where the button was pressed — the whole reason this went through
   * `ConfirmDialog` rather than a bare `AlertDialog`, which had nowhere to report one.
   */
  const confirmDeleteSession = async () => {
    const id = deletingSessionId;
    if (!id) return;
    setDeleteSessionError(null);
    setIsDeletingSession(true);
    try {
      await store.deleteSession(id);
      setDeletingSessionId(null);
    } catch (err) {
      setDeleteSessionError(describeBridgeError(err));
    } finally {
      setIsDeletingSession(false);
    }
  };

  /**
   * Clears the composer after a send or a queue, and lets the field collapse to one line. The
   * saved draft goes with it: the prompt is in the transcript now, so restoring it on the way back
   * would put a message the user already sent back in their box.
   */
  const resetComposer = () => {
    applyComposerText("");
    setAttachments([]);
    // The next message attaching the same file gets its own copy: this one has been sent, and a second
    // chip pointing at the first message's file would be re-using something the user cannot see.
    stagingRef.current.clear();
    setMultiline(false);
    if (textareaRef.current) textareaRef.current.style.height = "auto";
  };

  const [steering, setSteering] = React.useState(false);
  const handleSendMessage = async (overrideText?: string, queue = false) => {
    if (steering || isCancelling) return;
    const text = (overrideText ?? inputPrompt).trim();
    if (!text && attachments.length === 0) return;
    const currentAttachments = attachments.length > 0 ? [...attachments] : undefined;

    if (onCommand && text.startsWith("/") && (await onCommand(text))) {
      resetComposer();
      return;
    }

    if (isGenerating) {
      const id = store.getState().activeSessionId;
      setSteering(true);
      try {
        if (queue) await store.sendMessage(text, { enqueue: true, attachments: currentAttachments });
        else await store.steerMessage(text, currentAttachments);
        if (store.getState().activeSessionId === id && composerTextRef.current.trim() === text) {
          resetComposer();
          resetToTail();
        }
      } catch {
        // Keep the draft and attachments intact when the interrupt fails.
      } finally {
        setSteering(false);
      }
      return;
    }

    resetComposer();
    resetToTail();
    try {
      // The store appends its optimistic user message synchronously, so the row to pin exists by
      // the time this returns to us — pin it so the question sits at the top while the reply grows.
      const pending = store.sendMessage(text, {
        attachments: currentAttachments,
      });
      const optimistic = store.getState().activeSession?.messages.at(-1);
      if (optimistic?.role === "user") {
        pinnedMessageRef.current = { id: optimistic.id, content: optimistic.content };
        pinMessage(optimistic.id);
      }
      await pending;
    } catch {
      // Handled in store
    }
  };

  const typedCommand = inputPrompt.trimStart().toLowerCase();
  const commandMatches =
    commands && typedCommand.startsWith("/") && !typedCommand.includes(" ")
      ? commands.filter((c) => c.name.toLowerCase().startsWith(typedCommand))
      : [];

  // The `@tag` being typed at the end of the message, if any, and the tags that start with it.
  const typedMention = /(^|\s)(@[\w:.-]*)$/.exec(inputPrompt)?.[2] ?? "";
  const mentionMatches =
    mentions && typedMention
      ? mentions.filter((m) => m.name.toLowerCase().startsWith(typedMention.toLowerCase()) && m.name !== typedMention)
      : [];
  /** Completes the tag being typed, so `@mi` becomes `@mission `. */
  const completeMention = (name: string) => {
    applyComposerText(inputPrompt.slice(0, inputPrompt.length - typedMention.length) + name + " ");
    textareaRef.current?.focus();
  };

  /** Enter sends or steers. ⌘/Ctrl+Enter explicitly queues while busy. */
  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Tab" && commandMatches.length > 0 && !e.shiftKey) {
      e.preventDefault();
      applyComposerText(commandMatches[0].name);
      return;
    }
    if ((e.key === "Tab" || e.key === "Enter") && mentionMatches.length > 0 && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      completeMention(mentionMatches[0].name);
      return;
    }
    if (e.key !== "Enter" || e.shiftKey || e.altKey) return;
    e.preventDefault();
    void handleSendMessage(undefined, e.metaKey || e.ctrlKey);
  };

  const handleComposerChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    applyComposerText(e.target.value);
  };

  /**
   * Files pasted into the prompt become attachments, as they do on a drop.
   *
   * Read through `clipboardFiles`, which consults `clipboardData.items` before `.files`. This handler
   * used to read `.files` alone, which is what made a pasted screenshot look like nothing happened:
   * HTML derives `files` from the item list, so an image put on the clipboard by a screenshot tool
   * rather than copied from a file arrives as an item of kind `"file"` that `.files` need not expose.
   */
  const handleComposerPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = clipboardFiles(e.clipboardData);
    if (pasted.length === 0) return;
    e.preventDefault();
    processFiles(pasted);
  };

  /**
   * Dictation, transcribed by the same endpoint the shared composer uses. The transcript is
   * appended to whatever is already typed rather than replacing it.
   */
  const toggleVoiceRecording = async () => {
    if (voiceStatus !== "idle") {
      recorderRef.current?.stop();
      return;
    }
    setVoiceError(null);
    const recorder = new VoiceRecorder({
      endpoint: TRANSCRIPTION_URL,
      onStatusChange: setVoiceStatus,
      onResult: (transcription: string) => {
        const trimmed = transcription.trim();
        if (!trimmed) {
          setVoiceError({ kind: "nothingTranscribed" });
          return;
        }
        const previous = composerTextRef.current;
        applyComposerText(previous ? `${previous} ${trimmed}` : trimmed);
        requestComposerFocus();
      },
      onError: (message: string) => setVoiceError({ kind: "recorder", message }),
    });
    recorderRef.current = recorder;
    await recorder.start();
  };

  /**
   * Drafts the follow-up rather than sending it: the outcomes are the agent's to summarise, but
   * what to ask about them is still the user's call, so the prompt lands in the composer.
   *
   * The request is the user's own words, so it is written in their language; the job list under it
   * is data for the agent and stays as the daemon names the jobs (raw types, ids and titles).
   */
  const handleReviewJobs = () => {
    const summary = spawnedJobs
      .map((job) => `- ${job.type} ${job.id}${job.planTitle ? ` (${job.planTitle})` : ""}`)
      .join("\n");
    applyComposerText(t("jobsReview.prompt", { jobs: summary }));
    requestComposerFocus();
  };

  // The store appends to the session's array in place, so the stream key stands in for its identity.
  const messages = useMemo(
    () => {
      const all = activeSession?.messages ?? [];
      return hideMessage ? all.filter((m) => !hideMessage(m)) : all;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeSession?.messages, streamContentKey, hideMessage],
  );

  // The optimistic user message is superseded by the server's copy, which arrives under a
  // different id, so the pin has to follow the content across the swap or it loses its target.
  useEffect(() => {
    const pinned = pinnedMessageRef.current;
    if (!pinned) return;
    if (messages.some((m) => m.id === pinned.id)) return;
    // Prefix, not equality: the daemon's copy of the prompt carries the `[Attached Files]:` block
    // the composer never showed, which is why V1 matches with `startsWith` too.
    const replacement = messages.find(
      (m) => m.role === "user" && m.content.startsWith(pinned.content),
    );
    if (replacement) {
      retargetPin(pinned.id, replacement.id);
      pinnedMessageRef.current = { ...pinned, id: replacement.id };
    } else {
      pinnedMessageRef.current = null;
      clearPin();
    }
  }, [messages, retargetPin, clearPin]);

  // A different conversation has nothing pinned, and a stale spacer would leave dead space.
  useEffect(() => {
    pinnedMessageRef.current = null;
    clearPin();
  }, [activeSessionId, clearPin]);

  const getMessageKey = useCallback((index: number) => messages[index].id, [messages]);

  const estimateMessageSize = useCallback(
    (index: number, clientWidth?: number) => {
      const msg = messages[index];
      if (!msg) return 160;
      return estimateChatMessageHeight(msg.content, {
        role: msg.role,
        hasAttachments: Boolean(msg.attachments && msg.attachments.length > 0),
        containerWidth: clientWidth,
      });
    },
    [messages],
  );

  const { isVirtualized, totalSize, items, scrollToIndex, visibleRange } = useChatMessageWindow({
    count: messages.length,
    scrollContainerRef,
    getItemKey: getMessageKey,
    enabled: messages.length >= CHAT_VIRTUALIZATION_MIN_MESSAGES,
    estimateSize: estimateMessageSize,
    pinnedIndex: messages.length - 1,
  });

  const pendingQuestions = usePendingChatQuestions({
    messages,
    visibleRange,
  });

  const targetPendingQuestion = pendingQuestions.find((q) => q.isScrolledOutOfView);

  const handleJumpToQuestion = useCallback(
    (index: number) => {
      scrollToIndex(index, { smooth: true, align: "center" });
    },
    [scrollToIndex],
  );

  /**
   * The composer's agent pill. `compact` is icon-only, and V1 turns it on for exactly one case —
   * `compact={embedded}` in `ChatWidget.tsx` — because the panel beside a plan has no room for the
   * agent's name beside the mic and the send button.
   */
  const renderAgentPicker = (compact: boolean) => (
    <AgentPicker
      instanceId={compact ? "agent-picker-compact" : "agent-picker"}
      compact={compact}
      agents={agents}
      selectedAgentId={selectedAgentId}
      selectedModelId={selectedModelId}
      selectedEffort={selectedEffort}
      onAgentChange={(agentId) => store.setAgent(agentId)}
      onModelChange={(agentId, modelId) => store.setModelForAgent(agentId, modelId)}
      onEffortChange={(agentId, effort) => store.setEffortForAgent(agentId, effort)}
      rememberedFor={(agentId) => store.getAgentPreference(agentId)}
      profilesFor={(agentId) => store.profilesFor(agentId)}
      profileFor={(agentId) => store.profileFor(agentId)}
      onProfileChange={(agentId, profile) => store.setProfileForAgent(agentId, profile)}
      onOpen={() => {
        void store.loadProfileConfig();
        void store.refreshAgents();
      }}
    />
  );

  const timeOfDayGreeting = useMemo(() => buildGreeting(new Date(), t), [t]);
  const greeting = greetingOverride ?? timeOfDayGreeting;
  const headline =
    typeof headlineOverride === "function"
      ? headlineOverride()
      : (headlineOverride ?? t("emptyState.headline"));
  const chatSamplePrompts = useMemo(() => buildChatSamplePrompts(plans, jobs, t), [plans, jobs, t]);
  const samplePrompts = samplePromptsOverride ?? chatSamplePrompts;
  const hasComposerContent = inputPrompt.trim().length > 0 || attachments.length > 0;

  // Embedded chat keeps its controls below the text, even for a one-line draft.
  const composerStyle = embedded
    ? {
        box: "rounded-2xl",
        buttonSize: "lg" as const,
        buttonRadius: "rounded-full",
        icon: "size-4",
        iconSpinnerSize: "md" as const,
        attachOffset: "",
        tools: "min-w-0 flex-1 gap-2",
      }
    : {
        box: "rounded-bubble",
        buttonSize: "lg" as const,
        buttonRadius: "",
        icon: "size-5",
        iconSpinnerSize: "lg" as const,
        attachOffset: "-ml-1.5",
        tools: "gap-3",
      };

  const sessionPendingDeletion = sessions.find((s) => s.id === deletingSessionId);
  // V1 quotes the chat's own title and asks about "this chat session" when it has none, so an
  // untitled chat goes to the dialog as no title rather than as its fallback label.
  const sessionPendingDeletionTitle = sessionPendingDeletion?.title.trim()
    ? displayTitle(sessionPendingDeletion, t)
    : null;

  /**
   * The Chats list goes to the shell sidebar, not into this page: `ChatApp.Build` renders no list of
   * its own, it sends one and returns a `ContentView` that is the conversation. Published on every
   * render, as `ShellSidebarListSignal` documents ("The active app publishes this on every build") -
   * V1 additionally guards the send behind a fingerprint, which is an optimisation over the same
   * contract rather than a different one.
   */
  const sidebarList = useMemo(
    () =>
      embedded
        ? null
        : buildChatSidebarList(
            sessions,
            activeSessionId ?? null,
            (id) => store.sessionRowState(id),
            {
              onNew: () => void handleCreateSession(),
              // The dialog starts its query empty on every open, as V1's fresh `UseState("")` does.
              onSearch: () => setIsSearchOpen(true),
              onSelect: (id) => void store.selectSession(id),
              onRename: (id, title) => void store.renameSession(id, title),
              onDelete: (id) => setDeletingSessionId(id),
              onTogglePin: (id) => store.togglePinSession(id),
            },
            t,
          ),
    // The row states are read through the store on each build, so a re-render caused by a
    // generating-state event rebuilds the list even though `sessions` is the same array.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessions, activeSessionId, storeState, embedded, t],
  );

  usePublishSidebarList(sidebarList);

  /**
   * The chats `ChatSearchDialog` searches, under the title the sidebar shows them by - which is also
   * what V1 matches the query against (`ChatApp.DisplayTitle`). The dialog filters and caps.
   */
  const searchSessions = useMemo<ChatSearchSession[]>(
    () =>
      sessions.map((session) => ({
        id: session.id,
        title: displayTitle(session, t),
        updatedAt: session.updatedAt,
      })),
    [sessions, t],
  );

  return (
    /* One tooltip Provider for the whole composer, the way V1 registers the chat widget:
       `const ChatWidget = withTooltipScope(ChatWidgetBase)` in
       `Ivy-Tendril/src/Ivy.Tendril.Widgets/frontend/src/index.ts`. Radix arbitrates the hover
       hand-off inside a Provider, so without one shared scope every icon button in the toolbar
       would wait out the full open delay again instead of handing over instantly. Nesting is free:
       a scope inside another one reuses the outer Provider, so the plan panel's embedded chat and
       the standalone page both work. */
    <TooltipScope>
      <div
        className="flex h-full w-full overflow-hidden bg-background text-foreground"
        data-embedded={embedded}
        data-testid={embedded ? "embedded-chat-view" : "chat-view"}
      >
        {/* Main Chat Thread Area. A file may be dropped anywhere in it, not only on the composer. */}
        <main
          ref={mainRef}
          className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
          style={embedded ? { containerType: "inline-size" } : undefined}
          onDragOver={handleDragOver}
          onDragEnter={handleDragEnter}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {isDraggingOver && (
            <div className="absolute inset-2 z-50 flex items-center justify-center rounded-box border-2 border-dashed border-foreground bg-background/90 backdrop-blur-xs pointer-events-none">
              <div className="flex flex-col items-center gap-2.5 text-center text-foreground">
                <Upload className="size-9 opacity-80" />
                <span className="font-medium">{t("view.dropOverlay")}</span>
              </div>
            </div>
          )}
          {/* Error Banner */}
          {error && (
            <ErrorBanner data-testid="chat-error" onDismiss={() => store.dismissError()} className="break-words">
              {error}
            </ErrorBanner>
          )}

          {/*
          Header Toolbar. Embedded there is none: `ChatWidget` renders
          `activeSession && headerJobs.length > 0 && <div className="chat-header--embedded"><JobsMenu/></div>`
          in its place, right-aligned with no border, because the page hosting the panel already
          carries the plan's name and its actions. That is also where the new-chat button goes — the
          plan's chat is the plan's, and `PlanChatView` passes `startNewChat: () => { }`.
        */}
          {embedded ? (
            activeSession &&
            spawnedJobs.length > 0 && (
              <div
                data-testid="embedded-chat-jobs"
                className="flex shrink-0 items-center justify-end px-4 py-2"
              >
                <JobsMenu
                  jobs={spawnedJobs}
                  spawned
                  onOpenPlan={onOpenPlan}
                  onReviewJobs={handleReviewJobs}
                />
              </div>
            )
          ) : (
            <ChatHeader
              key={activeSessionId ?? "none"}
              title={activeSession ? displayTitle(activeSession, t) : t("view.noActiveChat")}
              editable={Boolean(activeSession)}
              jobs={spawnedJobs}
              onOpenPlan={onOpenPlan}
              onReviewJobs={handleReviewJobs}
              onNewChat={(override) => void handleCreateSession(override)}
              onRename={(next) => {
                if (activeSession) void store.renameSession(activeSession.id, next);
              }}
              onDelete={() => activeSession && setDeletingSessionId(activeSession.id)}
            />
          )}

          {managerThread && activeSession && (
            <ManagerRecovery key={activeSession.id} sessionId={activeSession.id}
              rows={recoveries} draft={prepareAction} />
          )}

          {/* Message Thread List */}
          <div className="flex-1 overflow-hidden relative">
            {!activeSession || messages.length === 0 ? (
              renderEmptyState ? renderEmptyState(prepareAction) : <ChatEmptyState
                embedded={embedded}
                greeting={greeting}
                headline={headline}
                samplePrompts={samplePrompts}
                applyComposerText={applyComposerText}
                requestComposerFocus={requestComposerFocus}
              />
            ) : (
              <ChatMessageList
                ref={scrollContainerRef}
                className={embedded ? "h-full px-[clamp(12px,3cqw,20px)] [&>div]:px-1" : "h-full"}
                style={{ paddingTop: PIN_TOP_PADDING }}
                enableAutoScroll={false}
                showScrollButton={false}
              >
                {hasEarlierMessages && (
                  <div className="flex justify-center pb-3">
                    <button
                      type="button"
                      onClick={loadEarlier}
                      disabled={loadingEarlier}
                      className="rounded-full border border-border bg-card px-3.5 py-1.5 text-[12px] text-muted-foreground transition-colors hover:text-foreground disabled:opacity-60"
                      data-testid="chat-load-earlier"
                    >
                      {loadingEarlier ? t("view.loadingEarlier") : t("view.loadEarlier")}
                    </button>
                  </div>
                )}
                {isVirtualized ? (
                  <div
                    style={{ height: totalSize, position: "relative" }}
                    data-testid="chat-virtual-container"
                  >
                    {items.map((item) => {
                      const msg = messages[item.index];
                      return (
                        <div
                          key={item.key}
                          ref={item.measureRef}
                          data-index={item.index}
                          data-testid="chat-virtual-row"
                          style={{
                            position: "absolute",
                            top: item.start,
                            left: 0,
                            width: "100%",
                            paddingBottom: 24,
                          }}
                        >
                          <ChatMessageRow
                            message={msg}
                            store={store}
                            onManagerDraft={managerThread ? prepareAction : undefined}
                            inProgressAnswers={storeState.inProgressAnswers[msg.id]}
                            isSubmittingAnswer={store.isSubmittingAnswer(msg.id)}
                            onOpenPlan={onOpenPlan}
                            onOpenImage={setActiveLightboxImage}
                            wireframeBaseUrl={wireframeBaseUrl}
                            jobs={jobs}
                            threadMessages={messages}
                            isLiveTurn={isGenerating && msg.id === latestMessage?.id}
                          />
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  messages.map((msg, index) => (
                    <div key={msg.id} data-index={index}>
                      <ChatMessageRow
                        message={msg}
                        store={store}
                        onManagerDraft={managerThread ? prepareAction : undefined}
                        inProgressAnswers={storeState.inProgressAnswers[msg.id]}
                        isSubmittingAnswer={store.isSubmittingAnswer(msg.id)}
                        onOpenPlan={onOpenPlan}
                        onOpenImage={setActiveLightboxImage}
                        wireframeBaseUrl={wireframeBaseUrl}
                        jobs={jobs}
                        threadMessages={messages}
                        isLiveTurn={isGenerating && msg.id === latestMessage?.id}
                      />
                    </div>
                  ))
                )}

                {isGenerating && !(latestMessage?.role === "assistant" && messages.at(-1)?.id === latestMessage.id) && (
                  <LiveActivity turn={null} />
                )}

                {/* Sized by the pin so the pinned row can sit at the top of the viewport. */}
                <div
                  ref={spacerRef}
                  data-testid="chat-pin-spacer"
                  aria-hidden="true"
                  className="w-full shrink-0 pointer-events-none"
                  style={{ height: 0 }}
                />

                <div
                  ref={anchorRef}
                  data-testid="chat-scroll-anchor"
                  className="h-px w-full pointer-events-none"
                />
              </ChatMessageList>
            )}

            {/* Floating Actions: Jump to Pending Question & Scroll to Tail */}
            <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-10 flex flex-col items-center gap-2 pointer-events-none">
              {targetPendingQuestion && (
                <button
                  type="button"
                  data-testid="chat-jump-to-question-button"
                  onClick={() => handleJumpToQuestion(targetPendingQuestion.messageIndex)}
                  className="pointer-events-auto flex cursor-pointer items-center gap-2 rounded-full border border-warning/40 bg-warning/10 px-3.5 py-1.5 text-xs font-medium text-warning shadow-lg backdrop-blur transition-colors hover:bg-warning/20"
                >
                  <HelpCircle className="size-3.5 text-warning" />
                  <span>
                    {t("view.jumpToQuestion", {
                      context: targetPendingQuestion.direction === "down" ? "down" : "up",
                    })}
                  </span>
                </button>
              )}

              {!isAtBottom && (
                <button
                  type="button"
                  data-testid="chat-scroll-tail-button"
                  onClick={() => scrollToTail(true)}
                  className="pointer-events-auto flex cursor-pointer items-center gap-2 rounded-full border border-border bg-popover/90 px-3.5 py-1.5 text-xs font-medium text-foreground shadow-lg backdrop-blur transition-colors hover:bg-secondary/60"
                >
                  <ArrowDown className="size-3.5 text-muted-foreground" />
                  {isGenerating ? (
                    <>
                      <span>{t("view.scrollToStreamingTail")}</span>
                      <span className="flex size-1.5 animate-pulse rounded-full bg-current" />
                    </>
                  ) : (
                    <span>{t("view.scrollToBottom")}</span>
                  )}
                </button>
              )}
            </div>
          </div>

          {/* The same side inset as the transcript, including in floating manager windows. */}
          <div
            data-testid="chat-composer-area"
            className={embedded ? "shrink-0 px-[clamp(12px,3cqw,20px)] pt-3 pb-[max(16px,env(safe-area-inset-bottom))]" : "shrink-0 px-3 py-4"}
          >
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-2.5">
              <ChatQueuedMessages queuedItems={queuedItems} store={store} />

              <div
                className={cn(
                  "flex flex-col gap-2 border bg-muted transition-colors",
                  composerStyle.box,
                  embedded ? "p-2.5 shadow-sm" : "py-2 pl-3.5 pr-2",
                  isDraggingOver ? "border-dashed border-foreground" : embedded
                    ? "border-border focus-within:border-primary/65 focus-within:ring-2 focus-within:ring-primary/10"
                    : "border-transparent focus-within:border-input",
                )}
              >
                {voiceError && (
                  <ErrorBanner
                    data-testid="chat-voice-error"
                    onDismiss={() => setVoiceError(null)}
                    dismissLabel={t("composer.voiceErrorDismiss")}
                  >
                    {voiceError.kind === "nothingTranscribed"
                      ? t("composer.nothingTranscribed")
                      : voiceError.message}
                  </ErrorBanner>
                )}

                {attachments.length > 0 && (
                  <div
                    data-testid="composer-attachment-chips"
                    className="flex max-h-28 flex-wrap items-center gap-2 overflow-auto"
                  >
                    {attachments.map((att, index) => (
                      <ComposerAttachment
                        key={`${att.path}-${index}`}
                        attachment={att}
                        isStaging={stagingPaths.includes(att.path)}
                        onRemove={() => handleRemoveAttachment(index)}
                      />
                    ))}
                    {attachments.length > 1 && (
                      <button
                        type="button"
                        onClick={() => setAttachments([])}
                        className="rounded-selector px-1.5 py-0.5 text-xs-tight text-muted-foreground transition-colors hover:text-destructive"
                      >
                        {t("composer.clearAttachments")}
                      </button>
                    )}
                  </div>
                )}

                {mentionMatches.length > 0 && (
                  <div role="listbox" aria-label="Tags" className="mb-2 flex flex-col gap-0.5 rounded-lg border border-border bg-muted/60 p-1">
                    {mentionMatches.map((m, i) => (
                      <button
                        key={m.name}
                        type="button"
                        role="option"
                        aria-selected={i === 0}
                        data-testid={`mention-${m.name.slice(1)}`}
                        onClick={() => completeMention(m.name)}
                        className="flex items-baseline gap-3 rounded-md px-2.5 py-1.5 text-left hover:bg-secondary aria-selected:bg-secondary/70"
                      >
                        <span className="font-mono text-[12.5px] text-foreground">{m.name}</span>
                        <span className="text-[12px] text-muted-foreground">{m.description}</span>
                        {i === 0 && <span className="ml-auto font-mono text-[10.5px] text-muted-foreground">Tab</span>}
                      </button>
                    ))}
                  </div>
                )}

                {commandMatches.length > 0 && (
                  <div role="listbox" aria-label="Commands" className="mb-2 flex flex-col gap-0.5 rounded-lg border border-border bg-muted/60 p-1">
                    {commandMatches.map((c) => (
                      <button
                        key={c.name}
                        type="button"
                        role="option"
                        aria-selected="false"
                        onClick={() => {
                          applyComposerText(c.name);
                          textareaRef.current?.focus();
                        }}
                        className="flex items-baseline gap-3 rounded-md px-2.5 py-1.5 text-left hover:bg-secondary"
                      >
                        <span className="font-mono text-[12.5px] text-foreground">{c.name}</span>
                        <span className="text-[12px] text-muted-foreground">{c.description}</span>
                        <span className="ml-auto font-mono text-[10.5px] text-muted-foreground">Tab</span>
                      </button>
                    ))}
                  </div>
                )}

                <div
                  ref={inputRowRef}
                  data-multiline={multiline}
                  className={cn("flex min-h-8 items-center", embedded ? "flex-wrap gap-x-2 gap-y-2" : "gap-3", multiline && "flex-wrap")}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    className="hidden"
                    data-testid="file-upload-input"
                    onChange={handleFileInputChange}
                  />
                  <DropdownMenu>
                    <DropdownMenuTrigger aria-label="Add to message" title="Add to message"
                      className={cn("grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent", embedded && "border border-border bg-background/40 text-foreground", composerStyle.attachOffset)}>
                      <Plus className="size-4" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent side="top" align="start" className="min-w-48">
                      <DropdownMenuItem data-testid="composer-attach-button" onSelect={() => handleAttachClick()}>
                        <Paperclip className="size-4" /> {t("composer.attach")}
                      </DropdownMenuItem>
                      {managerThread && activeSession && (
                        <DropdownMenuItem onSelect={() => setSecretSession(activeSession.id)}>
                          <KeyRound className="size-4" /> Give secret
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuItem disabled={voiceStatus !== "idle"} onSelect={() => void toggleVoiceRecording()}>
                        <Mic className="size-4" /> {t("composer.voice")}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>

                  {activeSession && secretSession === activeSession.id && (
                    <ManagerSecret id={activeSession.id} title={displayTitle(activeSession, t)}
                      busy={isGenerating} close={() => setSecretSession(null)} />
                  )}
                  <ChatInput
                    ref={textareaRef}
                    id="chat-composer"
                    aria-label={t("composer.promptLabel")}
                    placeholder={composerPlaceholder ?? t("composer.placeholder")}
                    value={inputPrompt}
                    onChange={handleComposerChange}
                    onKeyDown={handleComposerKeyDown}
                    onPaste={handleComposerPaste}
                    className={embedded ? "order-first basis-full px-1.5 text-[15px] placeholder:text-muted-foreground placeholder:opacity-100" : multiline ? "order-2 basis-full" : ""}
                  />

                  <div
                    className={`flex shrink-0 items-center ${composerStyle.tools} ${multiline ? "order-1 ml-auto" : ""}`}
                  >
                    {renderAgentPicker(embedded)}
                    {embedded && <span aria-hidden="true" className="flex-1" />}

                    {voiceStatus !== "idle" && (
                      <IconButton
                        data-testid="composer-voice-button"
                        label={t("composer.voice")}
                        size={composerStyle.buttonSize}
                        onClick={() => void toggleVoiceRecording()}
                        className={cn(composerStyle.buttonRadius, "opacity-100", voiceStatus === "recording" && "animate-pulse text-destructive")}
                      >
                        {voiceStatus === "recording" ? <Square className={composerStyle.icon} /> : <Spinner size={composerStyle.iconSpinnerSize} />}
                      </IconButton>
                    )}

                    {isGenerating ? (
                      <>
                        {/* Stopping is a round trip: `cancel_session` signals the cancellation
                          token and the agent process then takes its own time to die, so between
                          the press and the turn ending there is a window in which nothing had
                          changed on screen and people pressed again. The store marks the session
                          cancelling before it awaits anything, and the button spends itself here -
                          spinner, "Stopping agent", disabled - until the turn actually ends. A
                          failed stop puts it back, because then pressing again is the right move.
                          V1 needs none of this: `ChatWidget.handleCancelStream` clears its own
                          `optimisticStreaming` synchronously and the button is gone that tick. */}
                        <IconButton
                          data-testid="composer-stop-button"
                          label={isCancelling ? t("composer.stopping") : t("composer.stop")}
                          tooltip={
                            isCancelling ? t("composer.stoppingTooltip") : t("composer.stopTooltip")
                          }
                          size={composerStyle.buttonSize}
                          variant="outline"
                          disabled={isCancelling}
                          onClick={() => void store.cancelGeneration()}
                          className={composerStyle.buttonRadius}
                        >
                          {isCancelling ? (
                            <Spinner
                              data-testid="composer-stop-spinner"
                              size={composerStyle.iconSpinnerSize}
                            />
                          ) : (
                            <Square className="size-3 fill-current" />
                          )}
                        </IconButton>
                        {hasComposerContent && (
                          <IconButton
                            data-testid="composer-steer-button"
                            label="Steer now"
                            tooltip="Interrupt the current reply and send now · ⌘/Ctrl + Enter to queue"
                            disabled={steering || isCancelling}
                            size={composerStyle.buttonSize}
                            variant="solid"
                            onClick={() => void handleSendMessage()}
                            className={composerStyle.buttonRadius}
                          >
                            {steering ? <Spinner size={composerStyle.iconSpinnerSize}/> : <SendHorizontal className="size-4" />}
                          </IconButton>
                        )}
                      </>
                    ) : (
                      <IconButton
                        label={t("composer.send")}
                        size={composerStyle.buttonSize}
                        variant="solid"
                        disabled={!hasComposerContent || steering}
                        onClick={() => void handleSendMessage()}
                        className={composerStyle.buttonRadius}
                      >
                        <SendHorizontal className="size-4" />
                      </IconButton>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>

          <ImageLightbox image={activeLightboxImage} onClose={() => setActiveLightboxImage(null)} />

          {/* `Apps/Chat/Dialogs/DeleteSessionDialog`, with V1's wording. On the app's confirmation
            contract rather than a bare `AlertDialog`: `AlertDialogAction` renders the *primary*
            treatment, so deleting a chat looked like the safe choice, and a rejected delete had
            nowhere to report itself. The dialog stays open on a refusal and shows why. */}
          <DeleteChatSessionDialog
            isOpen={deletingSessionId !== null}
            onClose={() => {
              setDeletingSessionId(null);
              setDeleteSessionError(null);
            }}
            sessionTitle={sessionPendingDeletionTitle}
            onConfirm={() => void confirmDeleteSession()}
            isBusy={isDeletingSession}
            error={deleteSessionError}
          />

          {/* `Apps/Chat/Dialogs/ChatSearchDialog`: search over chat titles, opened from the Chats
            section's search icon, and picking a row selects that chat. It belongs to the chat app,
            not the shell - the shell's own search icon opens the *plan* search dialog, which is why
            the published list carries its own `onSearch`.

            Embedded there is no published list, so nothing can open this; it is also the wrong
            offer, since the panel follows the plan's session and cannot be pointed at another. */}
          {!embedded && (
            <ChatSearchDialog
              isOpen={isSearchOpen}
              onClose={() => setIsSearchOpen(false)}
              sessions={searchSessions}
              onSelectSession={(id) => void store.selectSession(id)}
            />
          )}
        </main>
      </div>
    </TooltipScope>
  );
};
