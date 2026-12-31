import React from "react";
import { Spinner } from "@ivy-interactive/components/ui";
import { Check, ChevronRight, ShieldAlert } from "lucide-react";
import { securityApi as defaultApi, type ScanSummary, type SecurityApi, type SecurityStatus } from "../../api/securityApi";
import { describeBridgeError, type ProjectSummary } from "../../types/api";
import { defaultManagerProject, ScanPanel, ScanTab, StateChip } from "./ScanTab";
import { SetupTab } from "./SetupTab";

type Tab = "setup" | "scan" | "results" | "guide";

const FINISHED_STATES = ["done", "failed", "stopped"];

type Outcome = "clean" | "flagged" | "failed" | "stopped" | "running" | "queued";

/** One word for how a scan ended: what the sweep strip and result rails colour by. */
const outcomeOf = (s: ScanSummary): Outcome => {
  if (s.state === "done") return s.status?.foundIssues ? "flagged" : "clean";
  if (s.state === "failed" || s.state === "stopped" || s.state === "running") return s.state;
  return "queued";
};

const outcomeColor: Record<Outcome, string> = {
  clean: "bg-success",
  flagged: "bg-destructive",
  failed: "bg-destructive/40",
  stopped: "bg-warning",
  running: "bg-primary",
  queued: "bg-muted-foreground/40",
};

const outcomeLabel: Record<Outcome, string> = {
  clean: "clean",
  flagged: "issues found",
  failed: "failed",
  stopped: "stopped",
  running: "running",
  queued: "queued",
};

const ago = (epochSeconds?: number): string => {
  if (!epochSeconds) return "";
  const m = Math.max(0, Math.round((Date.now() / 1000 - epochSeconds) / 60));
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  if (m < 60 * 24) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
};

/** The signature: one tick per recent scan, oldest to newest, so the perimeter's history reads at a glance. */
const SweepStrip: React.FC<{ scans: ScanSummary[] }> = ({ scans }) => {
  const recent = [...scans].sort((a, b) => a.createdAt - b.createdAt).slice(-28);
  if (recent.length === 0) return null;
  return (
    <div data-testid="sweep-strip" aria-label="Recent scans, oldest to newest" role="img">
      <div className="flex h-7 items-end gap-[3px]">
        {recent.map((s) => {
          const o = outcomeOf(s);
          return (
            <span
              key={s.id}
              title={`${(s.targets ?? []).map((t) => t.label || t.value).join(", ") || s.id}: ${outcomeLabel[o]}, ${ago(s.createdAt)}`}
              className={`w-full max-w-2 flex-1 rounded-[2px] ${outcomeColor[o]} ${o === "running" ? "h-full animate-pulse" : o === "flagged" ? "h-full" : o === "clean" ? "h-3/5" : "h-2/5"}`}
            />
          );
        })}
      </div>
      <div className="mt-1.5 flex justify-between font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
        <span>{recent.length === 1 ? "1 scan" : `last ${recent.length} scans`}</span>
        <span className="flex gap-3">
          {(["clean", "flagged", "stopped"] as const).map((o) => (
            <span key={o} className="inline-flex items-center gap-1">
              <span className={`size-1.5 rounded-full ${outcomeColor[o]}`} aria-hidden />
              {outcomeLabel[o]}
            </span>
          ))}
        </span>
      </div>
    </div>
  );
};

/** One of the three things that must be true before a scan can run. */
const Gate: React.FC<{ ok: boolean; label: string; detail: string; onClick?: () => void }> = ({ ok, label, detail, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    className="flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted/60"
  >
    <span className={`flex size-5 shrink-0 items-center justify-center rounded-full ${ok ? "bg-success/15 text-success" : "border border-dashed border-warning/70 text-warning"}`}>
      {ok ? <Check className="size-3" aria-hidden /> : <span className="size-1 rounded-full bg-warning" aria-hidden />}
    </span>
    <span className="min-w-0 flex-1">
      <span className="block text-[13px] font-medium leading-tight">{label}</span>
      <span className="block truncate text-xs text-muted-foreground">{detail}</span>
    </span>
  </button>
);

export interface SecurityViewProps {
  projects: ProjectSummary[];
  /** Sends the text straight to a project's manager chat. Resolves true once it is in the chat. */
  onSendToManager?: (project: string, text: string) => void | Promise<boolean>;
  /** Injectable for tests. */
  api?: SecurityApi;
}

// ---------------------------------------------------------------------------------------------
// Results and guide
// ---------------------------------------------------------------------------------------------

// Scans you are done with. Kept on this device (like which findings were sent), not on the server.
const DONE_KEY = "security.finishedScans";
const loadDone = (): Set<string> => {
  try {
    return new Set(JSON.parse(localStorage.getItem(DONE_KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
};

type Filter = "review" | "issues" | "clean" | "problems" | "finished";
const PAGE_SIZE = 8;

const ResultsTab: React.FC<{ status: SecurityStatus; api: SecurityApi; onChanged: () => void; onResumed: (id: string) => void; projects: ProjectSummary[]; onSendToManager?: (project: string, text: string) => void | Promise<boolean> }> = ({ status, api, onChanged, onResumed, projects, onSendToManager }) => {
  const scans = status.scans ?? [];
  const [open, setOpen] = React.useState<string | null>(null);
  const [done, setDone] = React.useState<Set<string>>(() => loadDone());
  const [filter, setFilter] = React.useState<Filter>("review");
  const [page, setPage] = React.useState(0);

  const setFinished = (id: string, finished: boolean) => {
    setDone((current) => {
      const next = new Set(current);
      if (finished) next.add(id);
      else next.delete(id);
      localStorage.setItem(DONE_KEY, JSON.stringify([...next]));
      return next;
    });
    if (finished && open === id) setOpen(null);
  };

  const matches: Record<Filter, (s: ScanSummary) => boolean> = {
    review: (s) => !done.has(s.id),
    issues: (s) => !done.has(s.id) && outcomeOf(s) === "flagged",
    clean: (s) => !done.has(s.id) && outcomeOf(s) === "clean",
    problems: (s) => !done.has(s.id) && ["failed", "stopped"].includes(outcomeOf(s)),
    finished: (s) => done.has(s.id),
  };
  const counts = Object.fromEntries((Object.keys(matches) as Filter[]).map((f) => [f, scans.filter(matches[f]).length])) as Record<Filter, number>;
  const shown = scans.filter(matches[filter]);
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const at = Math.min(page, pages - 1);
  const visible = shown.slice(at * PAGE_SIZE, at * PAGE_SIZE + PAGE_SIZE);

  if (scans.length === 0) return <p className="rounded-xl border border-dashed border-border/70 px-3 py-6 text-center text-sm text-muted-foreground" data-testid="no-scans">No scans yet. Run one from the Scan tab.</p>;

  const filters: [Filter, string][] = [["review", "To review"], ["issues", "Issues found"], ["clean", "Clean"], ["problems", "Failed or stopped"], ["finished", "Finished"]];
  return (
    <div className="space-y-3" data-testid="security-results">
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter scans">
        {filters.map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={filter === id}
            data-testid={`filter-${id}`}
            onClick={() => { setFilter(id); setPage(0); }}
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors ${filter === id ? "border-primary/50 bg-primary/10 font-medium text-foreground" : "border-border/70 text-muted-foreground hover:text-foreground"}`}
          >
            {label}
            <span className="font-mono text-[10px] text-muted-foreground">{counts[id]}</span>
          </button>
        ))}
      </div>

      {visible.length === 0 && (
        <p className="rounded-xl border border-dashed border-border/70 px-3 py-6 text-center text-sm text-muted-foreground" data-testid="no-matching-scans">
          {filter === "review" ? "Nothing left to review. Finished scans are under Finished." : "No scans here."}
        </p>
      )}

      {visible.map((s) => {
        const isOpen = open === s.id;
        const o = outcomeOf(s);
        const isDone = done.has(s.id);
        return (
          <div key={s.id} className={`relative overflow-hidden rounded-xl border transition-colors ${isOpen ? "border-border bg-card" : "border-border/70 bg-card/50 hover:bg-card"} ${isDone ? "opacity-75" : ""}`}>
            <span className={`absolute inset-y-0 left-0 w-[3px] ${outcomeColor[o]}`} aria-hidden />
            <div className="flex items-center">
              <button type="button" className="flex min-w-0 flex-1 items-center gap-3 py-3 pl-4 pr-2 text-left text-sm" onClick={() => setOpen(isOpen ? null : s.id)} data-testid="scan-row">
                <ChevronRight className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${isOpen ? "rotate-90" : ""}`} aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{(s.targets ?? []).map((t) => t.label || t.value).join(", ") || s.id}</span>
                  <span className="mt-0.5 block font-mono text-[11px] text-muted-foreground">
                    {s.mode ?? "standard"} · {s.createdAt ? `${ago(s.createdAt)} · ${new Date(s.createdAt * 1000).toLocaleString()}` : ""}
                  </span>
                </span>
                {!!s.managerPending && (
                  <span className="rounded-full bg-warning/15 px-2 py-0.5 font-mono text-[10px] text-warning" data-testid="manager-pending">
                    {s.managerPending} to manager
                  </span>
                )}
                <StateChip state={s.state} issues={s.status?.foundIssues} />
              </button>
              {FINISHED_STATES.includes(s.state) && (
                <button
                  type="button"
                  onClick={() => setFinished(s.id, !isDone)}
                  data-testid={isDone ? "reopen-scan" : "finish-scan"}
                  title={isDone ? "Move back to the review list" : "Mark as finished: moves it off the review list"}
                  className="mr-3 inline-flex shrink-0 items-center gap-1 rounded-md border border-border/70 px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <Check className="size-3" aria-hidden /> {isDone ? "Reopen" : "Finish"}
                </button>
              )}
            </div>
            {isOpen && (
              <div className="border-t border-border/60 p-3">
                <ScanPanel id={s.id} status={status} api={api} onStopped={onChanged} onResumed={onResumed} projects={projects} onSendToManager={onSendToManager} bare />
              </div>
            )}
          </div>
        );
      })}

      {shown.length > PAGE_SIZE && (
        <div className="flex items-center justify-between text-xs text-muted-foreground" data-testid="results-pager">
          <span className="font-mono">{at * PAGE_SIZE + 1}-{Math.min(shown.length, (at + 1) * PAGE_SIZE)} of {shown.length}</span>
          <div className="flex gap-1.5">
            <button type="button" disabled={at === 0} onClick={() => setPage(at - 1)} data-testid="page-prev" className="rounded-md border border-border/70 px-2.5 py-1 hover:bg-muted disabled:opacity-40">Previous</button>
            <button type="button" disabled={at >= pages - 1} onClick={() => setPage(at + 1)} data-testid="page-next" className="rounded-md border border-border/70 px-2.5 py-1 hover:bg-muted disabled:opacity-40">Next</button>
          </div>
        </div>
      )}
    </div>
  );
};

const GuideTab: React.FC = () => (
  <div className="space-y-4 text-sm" data-testid="security-guide">
    <section className="space-y-2">
      <h3 className="font-semibold">How to use it</h3>
      <ol className="list-decimal space-y-1.5 pl-5">
        <li><b>Setup:</b> start the scanner on the server, choose a model, and (for URL scans) run the one firewall command.</li>
        <li><b>Scan:</b> add a project folder or a URL you own, tick it, pick a depth and a spend cap, and press Run.</li>
        <li><b>Watch it live:</b> the log updates as it runs. <b>Live dashboard</b> opens Strix's own view of the agent team and each finding as it is validated.</li>
        <li><b>Results:</b> past scans keep their log and findings. Fix what it found, then run again to confirm.</li>
      </ol>
    </section>
    <section className="space-y-2">
      <h3 className="font-semibold">Which model</h3>
      <ul className="list-disc space-y-1.5 pl-5">
        <li><b>ChatGPT / Codex subscription:</b> no per-token cost. Sign in once. Needs OpenAI's Trusted Access for Cyber, or the model may refuse.</li>
        <li><b>Anthropic key:</b> paste an API key. Pay per token, so keep the spend cap low.</li>
        <li><b>Custom API:</b> any OpenAI-compatible provider: its base URL, key and model name.</li>
      </ul>
    </section>
    <section className="space-y-2">
      <h3 className="font-semibold">Staying safe</h3>
      <ul className="list-disc space-y-1.5 pl-5">
        <li>Only scan code and sites you own or are authorised to test.</li>
        <li>Code scans run in a network with no route out. URL scans reach only the public internet, once the firewall rule is in place.</li>
        <li>Every scan has a spend cap and a time cap, and stops itself at either.</li>
        <li>The scanner has no access to your home folder, keys or Tendril.</li>
      </ul>
    </section>
    <section className="space-y-2">
      <h3 className="font-semibold">Shortcuts</h3>
      <table className="text-sm">
        <tbody>
          {[
            ["⌘⇧S", "Open the Security view from anywhere"],
            ["⌘↵", "Run the scan (Scan tab)"],
            ["⌘.", "Stop the running scan"],
          ].map(([k, d]) => (
            <tr key={k}>
              <td className="pr-4 font-mono text-xs">{k}</td>
              <td>{d}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  </div>
);

// ---------------------------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------------------------

export const SecurityView: React.FC<SecurityViewProps> = ({ projects, api = defaultApi, onSendToManager }) => {
  const [status, setStatus] = React.useState<SecurityStatus | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [tab, setTab] = React.useState<Tab | null>(null);
  const [activeId, setActiveId] = React.useState<string | null>(null);
  const shortcuts = React.useRef<{ run: () => void; stop: () => void }>({ run: () => {}, stop: () => {} });

  const refresh = React.useCallback(async () => {
    try {
      setStatus(await api.status());
      setError(null);
    } catch (e) {
      setError(describeBridgeError(e));
    }
  }, [api]);

  React.useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => clearInterval(timer);
  }, [refresh]);

  // Pick the first tab sensibly once: Setup until a model is chosen, then Scan.
  React.useEffect(() => {
    // Functional, so a tab the user clicked in the same instant is kept, not overwritten by this default.
    if (status) setTab((current) => current ?? (status.runnerUp && status.model?.route ? "scan" : "setup"));
  }, [status]);

  // Findings sent from the Strix dashboard's "Send to Tendril manager" button wait in the scan's run
  // folder. While this view is open, hand each one to its project's manager, then mark it sent.
  const handedOver = React.useRef(new Set<string>());
  React.useEffect(() => {
    if (!status || !onSendToManager || projects.length === 0) return;
    for (const scan of status.scans ?? []) {
      if (!scan.managerPending) continue;
      void (async () => {
        let detail;
        try {
          detail = await api.scan(scan.id);
        } catch {
          return;
        }
        for (const req of detail.managerRequests ?? []) {
          const key = `${scan.id}:${req.finding_id}`;
          if (req.status === "sent" || handedOver.current.has(key)) continue;
          handedOver.current.add(key);
          const project = defaultManagerProject(detail, projects);
          if (!project) continue;
          const ok = await onSendToManager(project, req.message);
          // A send that failed is left queued; the user was already told, and a reload tries again.
          if (ok === false) continue;
          try {
            await api.managerAck(scan.id, req.finding_id, project);
          } catch {
            /* It reached the manager; the dashboard will keep showing it as queued until the next ack. */
          }
          void refresh();
        }
      })();
    }
  }, [status, projects, onSendToManager, api, refresh]);

  const registerShortcuts = React.useCallback((run: () => void, stop: () => void) => {
    shortcuts.current = { run, stop };
  }, []);

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      if (e.key === "Enter" && tab === "scan") {
        e.preventDefault();
        shortcuts.current.run();
      } else if (e.key === ".") {
        e.preventDefault();
        shortcuts.current.stop();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tab]);

  const tabs: [Tab, string][] = [["setup", "Setup"], ["scan", "Scan"], ["results", "Results"], ["guide", "Guide"]];
  const scans = status?.scans ?? [];
  const flagged = scans.filter((s) => s.status?.foundIssues).length;
  const running = scans.filter((s) => s.state === "running").length;
  const latest = [...scans].sort((a, b) => b.createdAt - a.createdAt)[0];
  const modelReady = !!status?.model?.route;
  const modelLabel = !modelReady ? "not chosen" : status?.model?.route === "chatgpt" ? "ChatGPT" : status?.model?.route === "anthropic" ? "Anthropic" : "Custom";
  const ready = !!status?.runnerUp && modelReady;
  const targetCount = status?.targets?.length ?? 0;

  // The headline answers the one question this page exists for: is my perimeter OK?
  const headline = !status?.enabled
    ? "Scanner not installed"
    : !ready
      ? "Not ready to scan"
      : scans.length === 0
        ? "Ready for a first sweep"
        : running > 0
          ? `Sweeping now${running > 1 ? `, ${running} scans` : ""}`
          : flagged > 0
            ? `${flagged} of ${scans.length} scans found issues`
            : `Clean across ${scans.length} ${scans.length === 1 ? "scan" : "scans"}`;
  const headlineTone = !ready ? "text-warning" : running > 0 ? "text-primary" : flagged > 0 ? "text-destructive" : "text-success";

  return (
    <div className="mx-auto flex h-full w-full max-w-5xl flex-col gap-5 overflow-y-auto p-6" data-testid="security-view">
      <header className="overflow-hidden rounded-2xl border border-border/70 bg-card/50">
        <div className="grid gap-px bg-border/50 md:grid-cols-[1.6fr_1fr]">
          <div className="flex flex-col gap-5 bg-card p-5">
            <div className="flex items-center gap-2.5">
              <ShieldAlert className="size-4 text-muted-foreground" aria-hidden />
              <span className="font-mono text-[11px] uppercase tracking-[0.1em] text-muted-foreground">Security · Strix pentest</span>
              {status?.enabled && (
                <span className={`ml-auto inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ${status.runnerUp ? "bg-success/15 text-success" : "bg-warning/15 text-warning"}`} data-testid="runner-chip">
                  <span className={`size-1.5 rounded-full ${status.runnerUp ? "bg-success animate-pulse" : "bg-warning"}`} aria-hidden />
                  {status.runnerUp ? "Scanner running" : "Scanner offline"}
                </span>
              )}
            </div>
            <div className="space-y-1.5">
              <h1 className={`text-2xl font-semibold leading-tight tracking-tight ${status ? headlineTone : "text-foreground"}`}>{status ? headline : "Security"}</h1>
              <p className="max-w-prose text-[13px] leading-relaxed text-muted-foreground">
                {latest
                  ? `Last scan ${ago(latest.createdAt)}: ${(latest.targets ?? []).map((t) => t.label || t.value).join(", ") || latest.id}. Scans run in an isolated container against code and sites you own.`
                  : "AI penetration testing of your own code and sites, run in an isolated container."}
              </p>
            </div>
            <SweepStrip scans={scans} />
          </div>

          <div className="flex flex-col justify-center gap-0.5 bg-card p-3">
            <span className="px-2.5 pb-1 pt-2 font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground">Before you scan</span>
            <Gate ok={!!status?.runnerUp} label="Scanner" detail={status?.runnerUp ? `Running${status.version ? `, v${status.version}` : ""}` : "Start it on the server"} onClick={() => setTab("setup")} />
            <Gate ok={modelReady} label="Model" detail={modelReady ? `${modelLabel}${status?.model?.model ? `, ${status.model.model}` : ""}` : "Choose how Strix thinks"} onClick={() => setTab("setup")} />
            <Gate ok={targetCount > 0} label="Targets" detail={targetCount > 0 ? `${targetCount} saved` : "Add a folder or a URL you own"} onClick={() => setTab("scan")} />
          </div>
        </div>
      </header>

      <nav className="flex gap-6 border-b border-border/70" role="tablist">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            data-testid={`tab-${id}`}
            onClick={() => setTab(id)}
            className={`-mb-px inline-flex items-center gap-2 border-b-2 pb-2.5 pt-1 text-sm transition-colors ${tab === id ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}
          >
            {label}
            {id === "results" && scans.length > 0 && (
              <span className={`rounded-full px-1.5 font-mono text-[10px] leading-4 ${flagged > 0 ? "bg-destructive/15 text-destructive" : "bg-muted text-muted-foreground"}`}>{scans.length}</span>
            )}
          </button>
        ))}
      </nav>

      {error && <p className="text-xs text-destructive" data-testid="security-error">{error}</p>}
      {!status && !error && <Spinner size="sm" aria-label="Loading" />}
      {status && tab === "setup" && <SetupTab status={status} api={api} onChanged={() => void refresh()} onDone={() => setTab("scan")} />}
      {status && tab === "scan" && (
        <ScanTab status={status} projects={projects} api={api} activeId={activeId} setActiveId={setActiveId} onChanged={() => void refresh()} onGoSetup={() => setTab("setup")} onSendToManager={onSendToManager} registerShortcuts={registerShortcuts} />
      )}
      {status && tab === "results" && <ResultsTab status={status} api={api} projects={projects} onSendToManager={onSendToManager} onChanged={() => void refresh()} onResumed={(id) => { setActiveId(id); setTab("scan"); void refresh(); }} />}
      {tab === "guide" && <GuideTab />}
    </div>
  );
};
