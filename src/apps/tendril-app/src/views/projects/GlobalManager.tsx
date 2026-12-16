import React from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  ChevronDown,
  ClipboardList,
  CircleHelp,
  History,
  Orbit,
  RefreshCw,
  Search,
  LoaderCircle,
} from "lucide-react";
import { bridge, type ChiefBoard } from "../../api/bridge";
import { chatStore } from "../../state/chatStore";
import { describeBridgeError } from "../../types/api";
import { isTauri } from "../../utils/tauri";
import { ChatView } from "../ChatView";
import { isManagerNote } from "./managerChat";
import { VoiceMode } from "./VoiceMode";

const prompts = [
  {
    icon: CircleHelp,
    label: "What needs me?",
    detail: "Blockers and decisions",
    prompt: "Check all project managers for blockers and decisions. Group them by project.",
  },
  {
    icon: Search,
    label: "Find a decision",
    detail: "Search project memory",
    prompt: "Search project memories for the last decision about ",
  },
  {
    icon: ClipboardList,
    label: "Check handoffs",
    detail: "Progress and verification",
    prompt: "Check the latest project assignments. Which are verified, in progress or waiting?",
  },
];

function GlobalWelcome({ draft }: { draft: (text: string) => void }) {
  return (
    <div className="@container mx-auto flex h-full max-w-3xl flex-col overflow-y-auto px-5 py-6">
      <div className="my-auto shrink-0 text-center">
        <Orbit aria-hidden className="mx-auto mb-4 size-10 text-primary" />
        <h2 className="text-2xl font-semibold tracking-tight @lg:text-3xl">
          What should we coordinate?
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
          Ask across projects, review manager reports or look up a past decision.
        </p>
        <div data-testid="sample-prompts" className="mt-6 grid gap-2 @xl:grid-cols-3 @xl:gap-3">
          {prompts.map(({ icon: Icon, label, detail, prompt }) => (
            <button
              key={label}
              type="button"
              onClick={() => draft(prompt)}
              title={prompt}
              className="group flex items-center gap-3 rounded-xl border border-border bg-card p-3 text-left transition-colors hover:border-primary/50 hover:bg-primary/5 focus-visible:ring-2 focus-visible:ring-ring @xl:flex-wrap @xl:p-4"
            >
              <Icon aria-hidden className="size-4 text-primary" />
              <ArrowUpRight
                aria-hidden
                className="order-last ml-auto size-4 text-muted-foreground group-hover:text-primary @xl:order-none"
              />
              <span className="@xl:w-full">
                <span className="block text-sm font-semibold">{label}</span>
                <span className="mt-0.5 block text-xs text-muted-foreground">{detail}</span>
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export function GlobalManager({
  back,
  openProject,
  count,
}: {
  back: () => void;
  openProject: (name: string) => void;
  count: number;
}) {
  const [attempt, retry] = React.useReducer((n: number) => n + 1, 0);
  const [id, setId] = React.useState("");
  const [error, setError] = React.useState("");
  const [orders, setOrders] = React.useState<ChiefBoard["orders"]>([]);
  const selected = React.useSyncExternalStore(
    React.useCallback((fn: () => void) => chatStore.subscribe(fn), []),
    () => chatStore.getState().activeSessionId,
  );
  React.useEffect(() => {
    let live = true;
    setError("");
    setId("");
    void (async () => {
      try {
        const { id } = await bridge.globalManager();
        if (!live) return;
        if (!id || id !== "manager-_global")
          throw new Error("Update the Forge server to enable the global manager.");
        void chatStore.init().catch(() => {});
        await chatStore.selectSession(id);
        if (!live) return;
        const state = chatStore.getState();
        if (state.activeSessionId !== id || state.activeSession?.id !== id)
          throw new Error(state.error || "The global manager could not open.");
        setId(id);
      } catch (e) {
        if (live) setError(describeBridgeError(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [attempt]);

  React.useEffect(() => {
    if (!id) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const update = async () => {
      try {
        const board = await bridge.chief();
        if (live) setOrders(board.orders.slice(-6).reverse());
      } catch {
        if (live) setOrders([]);
      } finally {
        if (live) timer = setTimeout(update, 12000);
      }
    };
    void update();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [id]);
  const ready = id && selected === id;
  const problem = error || (id && !ready ? "Another conversation is active." : "");
  const [showOrders, setShowOrders] = React.useState(false);
  const assignmentsId = React.useId();
  return (
    <div className="@container flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2.5 @lg:px-5">
        <button
          type="button"
          className="rounded-lg p-2 text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label="Back to projects"
          onClick={back}
        >
          <ArrowLeft className="size-4" />
        </button>
        <Orbit aria-hidden className="size-5 text-primary" />
        <h1 className="text-sm font-semibold">Global chat</h1>
        <span className="mr-auto border-l border-border pl-2 text-xs text-muted-foreground">
          {count} {count === 1 ? "project" : "projects"}
        </span>
        {ready && orders.length > 0 && (
          <button
            type="button"
            aria-controls={assignmentsId}
            aria-expanded={showOrders}
            onClick={() => setShowOrders(!showOrders)}
            className="flex items-center gap-2 rounded-lg px-2 py-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground aria-expanded:bg-muted"
          >
            <History className="size-4" aria-hidden />
            <span className="sr-only @lg:not-sr-only">Recent assignments</span>
            <ChevronDown aria-hidden className={showOrders ? "size-3 rotate-180" : "size-3"} />
          </button>
        )}
        {ready && isTauri() && /Mac/.test(navigator.platform) && <VoiceMode session={id} />}
      </header>
      {ready && orders.length > 0 && (
        <div
          id={assignmentsId}
          hidden={!showOrders}
          className="max-h-[30vh] shrink-0 overflow-auto border-b border-border bg-muted/25 px-4"
        >
          <div className="mx-auto max-w-3xl divide-y divide-border">
            {orders.map((o) => (
              <button
                type="button"
                key={o.id}
                onClick={() => openProject(o.project)}
                className="grid w-full grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-1 px-2 py-3 text-left text-xs hover:bg-muted"
              >
                <strong className="truncate text-sm">{o.project}</strong>
                <span className="rounded-md bg-secondary px-2 py-1 capitalize">{o.state}</span>
                <ArrowUpRight className="size-4 text-muted-foreground" aria-hidden />
                <span className="col-span-full line-clamp-2 break-words text-muted-foreground">
                  {o.note || o.instruction}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
      {problem ? (
        <div role="alert" className="m-auto max-w-md space-y-3 p-6 text-center text-sm">
          <p className="font-medium">{problem}</p>
          <p className="text-muted-foreground">You can still open individual project managers.</p>
          <button
            type="button"
            onClick={retry}
            className="mx-auto flex items-center gap-2 rounded-lg border border-border px-4 py-2 hover:bg-secondary"
          >
            <RefreshCw className="size-4" />
            Retry
          </button>
        </div>
      ) : ready ? (
        <ChatView
          embedded
          hostOwnsStore
          renderEmptyState={(draft) => <GlobalWelcome draft={draft} />}
          composerPlaceholder="Ask about any project or assign work…"
          hideMessage={isManagerNote}
        />
      ) : (
        <p
          role="status"
          className="m-auto flex items-center gap-2 p-6 text-sm text-muted-foreground"
        >
          <LoaderCircle className="size-4 motion-safe:animate-spin" />
          Opening global chat…
        </p>
      )}
    </div>
  );
}
