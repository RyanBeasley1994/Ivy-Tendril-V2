import { useManagerActivity } from "../../state/managerActivity";
import { WorkerSteps } from "../projects/Operations";
import React from "react";
import { Bot, Maximize2, Minus, X } from "lucide-react";
import { cn } from "@ivy-interactive/components/ui";
import type { ProjectSummary } from "../../types/api";
import { supportApi } from "../../api/support";
import { ChatStore } from "../../state/chatStore";
import { isManager, supportDock, useSupportDock, type DockedManager, type DockItem } from "../../state/supportDock";
import { IconButton } from "../../components/page/kit";
import { ChatView } from "../ChatView";
import { isManagerNote, MANAGER_PROMPTS } from "../projects/managerChat";
import { TicketPanel } from "./SupportView";

/**
 * What is minimised, on every page: a row of bubbles at the bottom right, and the one that is open as
 * a small floating window above them. A bubble is a support ticket or a manager (a project's main
 * manager or one of its tabs). Minimise sends the window back to its bubble; the cross on a bubble
 * undocks it.
 */
export const SupportDock: React.FC<{
  projects: ProjectSummary[];
  onOpenOnSupportPage: (ticketId: string) => void;
  /** Opens a manager on its project page: "main" or the tab's id. */
  onOpenManager: (project: string, tab: string) => void;
}> = ({ projects, onOpenOnSupportPage, onOpenManager }) => {
  const { docked, openId } = useSupportDock();
  const [monitor,showMonitor]=React.useState(false);
  const managers=docked.filter(isManager);

  const { unread, refresh } = useDockedTickets(docked);
  if (docked.length === 0) return null;
  const open = docked.find((t) => t.id === openId) ?? null;
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-40 flex flex-col items-end gap-3" data-testid="support-dock">
      {monitor && !open && managers.length>0 && <Monitor managers={managers} close={()=>showMonitor(false)}/>}
      {open && (
        <div className="pointer-events-auto h-[min(620px,calc(100dvh-7rem))] w-[min(440px,calc(100vw-2rem))]">
          {isManager(open) ? (
            <FloatingManager
              key={open.id}
              item={open}
              onExpand={() => {
                supportDock.remove(open.id);
                onOpenManager(open.project, open.tab);
              }}
            />
          ) : (
            <TicketPanel
              key={open.id}
              id={open.id}
              projects={projects}
              variant="floating"
              initialView={open.view}
              onViewChange={(view) => supportDock.setTicketView(open.id, view)}
              onChanged={refresh}
              onClose={() => supportDock.remove(open.id)}
              onMinimize={() => supportDock.collapse()}
              onExpand={() => {
                supportDock.remove(open.id);
                onOpenOnSupportPage(open.id);
              }}
            />
          )}
        </div>
      )}
      <div className="pointer-events-auto flex max-w-[95vw] flex-row-reverse flex-wrap items-center gap-2">
        {managers.length>0&&<button className="rounded-full border border-input bg-popover px-3 py-2 text-xs shadow-lg hover:bg-accent" aria-expanded={monitor&&!open} onClick={()=>{supportDock.collapse();showMonitor(!monitor||!!open)}}>Monitor · {managers.length}</button>}
        {docked.map((t) => (
          <Bubble key={t.id} item={t} open={openId === t.id} unread={unread[t.id] ?? false} />
        ))}
      </div>
    </div>
  );
};

/** A manager's conversation in the floating window, on a store of its own so it never swaps out the chat on the page behind it. */
const FloatingManager: React.FC<{ item: DockedManager; onExpand: () => void }> = ({ item, onExpand }) => {
  const [ready, setReady] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const storeRef = React.useRef<ChatStore | null>(null);
  if (storeRef.current === null) {
    storeRef.current = new ChatStore({ planId: `dock-${item.id}`, folderName: `dock-${item.id}`, sessionTitle: item.title });
  }
  const store = storeRef.current;
  React.useEffect(() => () => store.destroy(), [store]);
  React.useEffect(() => {
    let live = true;
    void (async () => {
      try {
        await store.init();
        await store.selectSession(item.id);
        if (live) setReady(true);
      } catch (e) {
        if (live) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [item.id, store]);

  return (
    <aside
      className="flex h-full w-full flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-[0_18px_60px_rgba(0,0,0,0.55)]"
      aria-label={`Manager · ${item.project}`}
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-border/70 px-4 py-2.5">
        <Bot className="size-4 shrink-0 text-violet" aria-hidden="true" />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[13.5px] font-semibold text-foreground">{item.project}</span>
          <span className="truncate text-[11px] text-muted-foreground">{item.tab === "main" ? "Main manager" : item.title}</span>
        </div>
        <IconButton label="Minimise to a bubble" onClick={() => supportDock.collapse()}>
          <Minus className="size-4" aria-hidden="true" />
        </IconButton>
        <IconButton label="Open on its project page" onClick={onExpand}>
          <Maximize2 className="size-3.5" aria-hidden="true" />
        </IconButton>
        <IconButton label="Close" onClick={() => supportDock.remove(item.id)}>
          <X className="size-4" aria-hidden="true" />
        </IconButton>
      </header>
      {error ? (
        <div className="p-4 text-[12.5px] text-destructive">Could not open the manager: {error}</div>
      ) : !ready ? (
        <div className="p-4 text-[12.5px] text-muted-foreground">Opening the manager…</div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <ChatView
            embedded
            store={store}
            greeting={`Manager · ${item.project}`}
            headline="What should we build?"
            hideMessage={isManagerNote}
            samplePrompts={MANAGER_PROMPTS}
          />
        </div>
      )}
    </aside>
  );
};

const initials = (item: DockItem) =>
  (isManager(item) ? item.project : item.partner || item.subject)
    .split(/[\s\-_]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join("") || "?";

const describe = (item: DockItem) =>
  isManager(item)
    ? `${item.project} · ${item.tab === "main" ? "main manager" : item.title}`
    : `${item.subject}${item.partner ? ` · ${item.partner}` : ""}`;

const Bubble: React.FC<{ item: DockItem; open: boolean; unread: boolean }> = ({ item, open, unread }) => (
  <div className="group/bubble relative">
    <button
      type="button"
      onClick={() => supportDock.open(item.id)}
      title={describe(item)}
      aria-label={isManager(item) ? `Manager: ${describe(item)}` : `Ticket: ${describe(item)}`}
      aria-pressed={open}
      className={cn(
        "flex size-12 items-center justify-center rounded-full border-2 text-[13px] font-semibold shadow-[0_8px_24px_rgba(0,0,0,0.45)] transition-transform hover:scale-105",
        open
          ? "border-primary bg-primary text-primary-foreground"
          : isManager(item)
            ? "border-violet/70 bg-card text-foreground hover:border-violet"
            : "border-primary/60 bg-card text-foreground hover:border-primary",
      )}
    >
      {initials(item)}
    </button>
    {isManager(item) && (
      <span
        className="pointer-events-none absolute -bottom-0.5 -right-0.5 grid size-5 place-items-center rounded-full border-2 border-background bg-violet text-white"
        aria-hidden="true"
      >
        <Bot className="size-2.5" />
      </span>
    )}
    {unread && !open && (
      <span className="absolute right-0 top-0 size-3 rounded-full border-2 border-background bg-primary" aria-label="New reply" />
    )}
    <button
      type="button"
      onClick={() => supportDock.remove(item.id)}
      aria-label={`Close ${describe(item)}`}
      className="absolute -left-1 -top-1 hidden size-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground hover:text-foreground group-hover/bubble:inline-flex"
    >
      <X className="size-3" aria-hidden="true" />
    </button>
  </div>
);

/** A ticket that is done: its bubble goes away by itself. */
const DONE = new Set(["RESOLVED", "CLOSED"]);

/**
 * Keeps the docked tickets in step with the board: which have a partner reply waiting (the board's
 * own `hasUnread`), and any that were resolved or closed, here or anywhere else, are undocked.
 * `refresh` checks at once, for a change made in the floating window itself.
 */
const useDockedTickets = (docked: DockItem[]): { unread: Record<string, boolean>; refresh: () => void } => {
  const [unread, setUnread] = React.useState<Record<string, boolean>>({});
  const [tick, setTick] = React.useState(0);
  const key = docked
    .filter((t) => !isManager(t))
    .map((t) => t.id)
    .join(",");
  React.useEffect(() => {
    if (!key) return;
    let live = true;
    const ids = new Set(key.split(","));
    const load = () =>
      supportApi
        .list(true)
        .then((res) => {
          if (!live) return;
          const mine = res.tickets.filter((t) => ids.has(t.id));
          for (const t of mine) {
            if (DONE.has(t.status)) supportDock.remove(t.id);
          }
          setUnread(Object.fromEntries(mine.map((t) => [t.id, !!t.hasUnread])));
        })
        .catch(() => undefined);
    void load();
    const timer = window.setInterval(load, 30_000);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [key, tick]);
  return { unread, refresh: React.useCallback(() => setTick((n) => n + 1), []) };
};

function Monitor({managers,close}:{managers:DockedManager[];close:()=>void}){
  const activity=useManagerActivity();
  return <aside aria-label="Live manager monitor" className="pointer-events-auto max-h-[65vh] w-[min(460px,94vw)] resize overflow-auto rounded-xl border border-input bg-popover p-3 text-xs shadow-xl">
    <div className="mb-2 flex items-center justify-between"><strong>Live managers</strong><button aria-label="Collapse monitor" onClick={close}><Minus className="size-4"/></button></div>
    {managers.map(m=><article key={m.id} className="border-t border-border py-2">
      <button className="flex w-full items-center gap-2 text-left hover:text-primary" onClick={()=>supportDock.open(m.id)}>
        <Bot className="size-4"/><span className="min-w-0 flex-1 truncate">{m.project} · {m.title}</span>
        {m.tab==="main"&&activity[m.project]&&<span className="text-muted-foreground">{activity[m.project].working?"Active":activity[m.project].needsYou?"Needs you":"Idle"}</span>}
      </button>
      <WorkerSteps id={m.id} finished={false}/>
    </article>)}
  </aside>
}
