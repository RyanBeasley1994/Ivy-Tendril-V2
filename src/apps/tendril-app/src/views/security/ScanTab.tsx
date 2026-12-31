import React from "react";
import { Button, Input, Label, Spinner } from "@ivy-interactive/components/ui";
import { Bug, CheckCircle2, ExternalLink, FileDown, FolderGit2, Gauge, Globe, LayoutDashboard, Play, Send, Square, Trash2 } from "lucide-react";
import type { ScanDetail, ScanMode, SecurityApi, SecurityStatus, SecurityTarget } from "../../api/securityApi";
import { describeBridgeError, type ProjectSummary } from "../../types/api";
import { openUrl } from "../../utils/opener";
import { diagnose, exportReportAsMarkdown, exportReportAsPdf, FINISHED, FixCard, stripAnsi } from "./parts";
import { scanReportMarkdown, scanReportName } from "./scanReport";

/** Strix's live dashboard runs on this port in the scanner's container; the app forwards it. */
const VIEWER_PORT = 8089;

const stateStyle: Record<string, string> = {
  queued: "bg-muted text-muted-foreground",
  running: "bg-primary/15 text-primary",
  done: "bg-success/15 text-success",
  failed: "bg-destructive/15 text-destructive",
  stopped: "bg-warning/15 text-warning",
};

export const StateChip: React.FC<{ state: string; issues?: boolean }> = ({ state, issues }) => (
  <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${stateStyle[state] ?? stateStyle.queued}`}>
    {state === "running" && <span className="size-1.5 animate-pulse rounded-full bg-primary" aria-hidden />}
    {state === "done" && issues ? "done, issues found" : state}
  </span>
);

/** A small dashboard-style stat, matching the tiles used on project cards. */
const Stat: React.FC<{ label: string; value: React.ReactNode }> = ({ label, value }) => (
  <div className="flex min-w-0 flex-col gap-0.5">
    <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">{label}</span>
    <span className="truncate font-mono text-[13px] text-foreground">{value}</span>
  </div>
);

const clock = (seconds: number) => `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;

/** First markdown heading of a report, else its file name. */
const reportTitle = (r: { name: string; text: string }) => /^#+\s+(.+)$/m.exec(r.text)?.[1]?.trim() || r.name;

/** What the project manager is asked to do with a finding, sent straight to its chat. */
export const managerDraft = (detail: ScanDetail, reports: { name: string; text: string }[]): string => {
  const where = (detail.targets ?? []).map((t) => t.label || t.value).join(", ");
  const body = reports.map((r) => `### ${reportTitle(r)}\n\n${r.text.slice(0, 6000)}`).join("\n\n---\n\n");
  return (
    `A Strix security scan${where ? ` of ${where}` : ""} reported ${reports.length === 1 ? "this issue" : `${reports.length} issues`}. ` +
    `Please triage ${reports.length === 1 ? "it" : "them"}: confirm each is real, find the code responsible in this project, and fix it with a worker task. ` +
    `Don't push, and don't touch production data. Then tell me what you changed.\n\n${body}`
  );
};

type SentRecord = { project: string; at: number };

const SENT_KEY = "security.sentReports";
const sentMapKey = (scanId: string, reportName: string) => `${scanId}:${reportName}`;

/** Which findings have already been sent to a manager, and where, so re-opening a scan still shows
 * it. Keyed by scan id + report file name (same file, so renamed reports just look unsent again). */
const loadSent = (): Record<string, SentRecord> => {
  try {
    return JSON.parse(localStorage.getItem(SENT_KEY) ?? "{}") as Record<string, SentRecord>;
  } catch {
    return {};
  }
};

const saveSent = (scanId: string, reportNames: string[], project: string): Record<string, SentRecord> => {
  const all = loadSent();
  const at = Date.now();
  for (const name of reportNames) all[sentMapKey(scanId, name)] = { project, at };
  localStorage.setItem(SENT_KEY, JSON.stringify(all));
  return all;
};

/** The project the findings go to: the scanned project's own, else the last one used, else the first. */
export const defaultManagerProject = (detail: ScanDetail, projects: ProjectSummary[]): string => {
  const own = (detail.targets ?? []).map((t) => t.label).find((l) => l && projects.some((p) => p.name === l));
  const last = localStorage.getItem("security.managerProject");
  return own ?? (last && projects.some((p) => p.name === last) ? last : projects[0]?.name ?? "");
};

/** Hands the findings to a project's manager as a draft in its chat. Nothing is sent until the user sends it. */
const ManagerBar: React.FC<{ projects: ProjectSummary[]; value: string; onChange: (p: string) => void; count: number; allSent: boolean; onSendAll: () => void }> = ({
  projects, value, onChange, count, allSent, onSendAll,
}) => (
  <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-muted/40 p-2.5" data-testid="manager-bar">
    <span className="text-xs font-medium text-muted-foreground">Send to project manager</span>
    <select className="h-8 rounded-md border border-input bg-background px-2 text-sm" value={value} onChange={(e) => onChange(e.target.value)} aria-label="Project" data-testid="manager-project">
      {projects.map((p) => (
        <option key={p.name} value={p.name}>{p.name}</option>
      ))}
    </select>
    <Button type="button" size="sm" variant={allSent ? "outline" : "default"} onClick={onSendAll} data-testid="send-all">
      <Send className="size-3.5" aria-hidden /> {allSent ? "Resend all" : "Send all"} {count}
    </Button>
    {allSent ? (
      <span className="inline-flex items-center gap-1 text-xs text-success" data-testid="all-sent-badge">
        <CheckCircle2 className="size-3.5" aria-hidden /> All sent, being handled
      </span>
    ) : (
      <span className="text-xs text-muted-foreground">Sends straight to the manager's chat.</span>
    )}
  </div>
);

// ---------------------------------------------------------------------------------------------
// The live scan (also the detail of a past one)
// ---------------------------------------------------------------------------------------------

/** `bare` drops the state chip and target names, for a list row that already shows them. */
export const ScanPanel: React.FC<{ id: string; status: SecurityStatus; api: SecurityApi; onStopped: () => void; bare?: boolean; onResumed?: (id: string) => void; projects?: ProjectSummary[]; onSendToManager?: (project: string, text: string) => void }> = ({ id, status, api, onStopped, bare, onResumed, projects, onSendToManager }) => {
  const [detail, setDetail] = React.useState<ScanDetail | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const logRef = React.useRef<HTMLPreElement>(null);
  const [managerProject, setManagerProject] = React.useState<string | null>(null);
  const [sent, setSent] = React.useState<Record<string, SentRecord>>(() => loadSent());

  React.useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const d = await api.scan(id);
        if (!live) return;
        setDetail(d);
        if (!FINISHED.includes(d.state)) timer = setTimeout(() => void tick(), 2000);
      } catch (e) {
        if (live) setError(describeBridgeError(e));
      }
    };
    void tick();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [api, id]);

  const log = React.useMemo(() => stripAnsi(detail?.log ?? "").trim(), [detail?.log]);
  React.useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [log]);

  if (error) return <p className="text-xs text-destructive">{error}</p>;
  if (!detail) return <Spinner size="sm" aria-label="Loading the scan" />;

  const active = !FINISHED.includes(detail.state);
  const stop = async () => {
    try {
      await api.stopScan(id);
      onStopped();
    } catch (e) {
      setError(describeBridgeError(e));
    }
  };
  // The viewer is one process holding the access token; `run=` picks which scan's dashboard it shows, so an
  // old scan opens its own and not whichever one is running now.
  const strixRun = detail.status?.strixRun;
  const dashboard = status.viewer
    ? `http://localhost:${VIEWER_PORT}${status.viewer}${strixRun ? `${status.viewer.includes("?") ? "&" : "?"}run=${encodeURIComponent(strixRun)}` : ""}`
    : null;
  const started = detail.status?.startedAt;
  const secs = started ? Math.max(0, Math.floor(Date.now() / 1000) - started) : 0;
  const capSecs = (detail.status?.minutes ?? 0) * 60;
  const pct = capSecs > 0 ? Math.min(100, Math.round((secs / capSecs) * 100)) : 0;
  const fix = detail.state === "failed" ? diagnose(`${detail.status?.error ?? ""}\n${log}`) : null;
  const targets = (detail.targets ?? []).map((t) => t.label || t.value);
  const projectList = projects ?? [];
  const toProject = managerProject && projectList.some((p) => p.name === managerProject) ? managerProject : defaultManagerProject(detail, projectList);
  const canSend = Boolean(onSendToManager) && projectList.length > 0 && Boolean(toProject);
  const sendToManager = (reports: { name: string; text: string }[]) => {
    localStorage.setItem("security.managerProject", toProject);
    onSendToManager?.(toProject, managerDraft(detail, reports));
    setSent(saveSent(id, reports.map((r) => r.name), toProject));
  };
  const sentOf = (reportName: string): SentRecord | undefined => sent[sentMapKey(id, reportName)];
  const allSent = detail.reports.length > 0 && detail.reports.every((r) => sentOf(r.name));

  return (
    <div className="space-y-3" data-testid="scan-panel">
      <div className="flex flex-wrap items-center gap-2">
        {!bare && <StateChip state={detail.state} issues={detail.status?.foundIssues} />}
        <span className="min-w-0 flex-1 truncate text-sm font-medium" title={targets.join(", ")}>
          {bare ? "" : targets.join(", ") || id}
        </span>
        <div className="flex gap-2">
          {active && (
            <Button type="button" size="sm" variant="outline" onClick={() => void stop()} data-testid="stop-scan">
              <Square className="size-3.5" aria-hidden /> Stop
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap gap-5 rounded-lg border border-border/60 bg-muted/30 px-3.5 py-2.5">
        <Stat label="Mode" value={detail.mode} />
        <Stat label="Scope" value={detail.status?.web ? "code + urls" : "code only"} />
        {detail.status?.budget != null && <Stat label="Cap" value={`$${detail.status.budget}`} />}
        {detail.state === "running" && started && <Stat label="Elapsed" value={clock(secs)} />}
        <Stat label="Findings" value={detail.reports.length} />
      </div>

      {detail.state === "running" && capSecs > 0 && (
        <div className="h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Time used of the cap">
          <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pct}%` }} />
        </div>
      )}

      {active && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-primary/30 bg-primary/5 p-3.5" data-testid="dashboard-card">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary">
            <LayoutDashboard className="size-4" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">Watch it work</p>
            <p className="text-xs text-muted-foreground">
              {dashboard
                ? "Strix's live dashboard shows the agent team, what each agent is doing right now, and each finding as it is confirmed."
                : "The live dashboard opens once Strix has started its agents, usually within a minute of the scan starting. This button turns on by itself."}
            </p>
          </div>
          <Button type="button" size="sm" disabled={!dashboard} onClick={() => dashboard && void openUrl(dashboard)} data-testid="open-dashboard">
            {dashboard ? <ExternalLink className="size-3.5" aria-hidden /> : <Spinner size="sm" aria-hidden />} Open live dashboard
          </Button>
        </div>
      )}
      {!active && dashboard && (
        <Button type="button" size="sm" variant="outline" onClick={() => void openUrl(dashboard)} data-testid="open-dashboard">
          <ExternalLink className="size-3.5" aria-hidden /> Open dashboard
        </Button>
      )}

      {detail.status?.error && !fix && <p className="text-xs text-destructive">{detail.status.error}</p>}
      {fix && <FixCard fix={fix} />}

      <details open={!fix}>
        <summary className="cursor-pointer text-xs text-muted-foreground">Scanner output</summary>
        <pre
          ref={logRef}
          className="mt-2 h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-zinc-950 p-3 font-mono text-[11.5px] leading-relaxed text-zinc-200"
          data-testid="scan-log"
        >
          {log || (active ? "Waiting for the scanner to start…" : "No output.")}
        </pre>
      </details>

      {!active && detail.status?.strixRun && onResumed && (
        <ResumeBar scanId={id} previousBudget={detail.status.budget} previousMinutes={detail.status.minutes} api={api} onResumed={onResumed} />
      )}

      {active && detail.reports.length === 0 && (
        <p className="rounded-lg border border-dashed border-border/70 px-3 py-4 text-center text-xs text-muted-foreground">
          No findings yet. They appear here as Strix confirms them.
        </p>
      )}
      {FINISHED.includes(detail.state) && (detail.reports.length > 0 || (detail.findings?.length ?? 0) > 0) && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/80 bg-card/60 p-3" data-testid="full-export">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">Full scan report</p>
            <p className="text-xs text-muted-foreground">Every finding in full: evidence, proof of concept and exploitation, impact, fix and code changes, plus the scan's settings, outcome and log.</p>
          </div>
          <Button type="button" size="sm" onClick={() => void exportReportAsPdf(scanReportName(detail), scanReportMarkdown(detail))} data-testid="export-full-pdf">
            <FileDown className="size-3.5" aria-hidden /> PDF
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => void exportReportAsMarkdown(scanReportName(detail), scanReportMarkdown(detail))} data-testid="export-full-md">
            <FileDown className="size-3.5" aria-hidden /> Markdown
          </Button>
        </div>
      )}
      {detail.reports.length > 0 && (
        <div className="space-y-2.5" data-testid="scan-reports">
          <div className="flex items-center justify-between">
            <p className="flex items-center gap-1.5 text-sm font-semibold">
              <Bug className="size-4 text-destructive" aria-hidden /> Findings
              <span className="rounded-full bg-destructive/15 px-1.5 py-0.5 font-mono text-[11px] text-destructive">{detail.reports.length}</span>
            </p>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => exportReportAsPdf(targets.join(", ") || "Security scan report", detail.reports.map((r) => `# ${reportTitle(r)}\n\n${r.text}`).join("\n\n---\n\n"))}
              data-testid="export-all-pdf"
            >
              <FileDown className="size-3.5" aria-hidden /> Export all as PDF
            </Button>
          </div>
          {canSend && <ManagerBar projects={projectList} value={toProject} onChange={setManagerProject} count={detail.reports.length} allSent={allSent} onSendAll={() => sendToManager(detail.reports)} />}
          {detail.reports.map((r) => {
            const record = sentOf(r.name);
            return (
              <details key={r.name} className="group rounded-xl border border-border/80 bg-card/60 transition-colors open:bg-card">
                <summary className="flex cursor-pointer list-none items-center gap-2.5 p-3">
                  <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-destructive/10 text-destructive">
                    <Bug className="size-3.5" aria-hidden />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">{reportTitle(r)}</span>
                  {record && (
                    <span
                      className="inline-flex shrink-0 items-center gap-1 rounded-full bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success"
                      title={`Sent to ${record.project} ${new Date(record.at).toLocaleString()}`}
                      data-testid="sent-badge"
                    >
                      <CheckCircle2 className="size-3 shrink-0" aria-hidden /> Sent to {record.project}
                    </span>
                  )}
                </summary>
                <div className="border-t border-border/60 p-3 pt-2.5">
                  <pre className="max-h-96 overflow-auto whitespace-pre-wrap text-[12px] leading-relaxed">{r.text}</pre>
                  <div className="mt-2.5 flex items-center gap-2 border-t border-border/60 pt-2.5">
                    <p className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">{r.name}</p>
                    <Button type="button" size="sm" variant="ghost" onClick={() => exportReportAsPdf(reportTitle(r), r.text)} data-testid="export-pdf">
                      <FileDown className="size-3.5" aria-hidden /> PDF
                    </Button>
                    {canSend && (
                      <Button type="button" size="sm" variant="outline" onClick={() => sendToManager([r])} data-testid="send-one">
                        <Send className="size-3.5" aria-hidden /> {record ? `Resend to ${toProject}` : `Send to ${toProject}`}
                      </Button>
                    )}
                  </div>
                </div>
              </details>
            );
          })}
        </div>
      )}
    </div>
  );
};

/** Picks a stopped or failed scan back up where it was, with new caps. The cost so far counts against the new cap. */
const ResumeBar: React.FC<{ scanId: string; previousBudget?: number; previousMinutes?: number; api: SecurityApi; onResumed: (id: string) => void }> = ({
  scanId, previousBudget, previousMinutes, api, onResumed,
}) => {
  const [budget, setBudget] = React.useState(String(Math.max(5, (previousBudget ?? 5) * 2)));
  const [minutes, setMinutes] = React.useState(String(previousMinutes ?? 60));
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      const { id } = await api.startScan({ resumeOf: scanId, budget: Number(budget) || 5, minutes: Number(minutes) || 60 });
      onResumed(id);
    } catch (e) {
      setError(describeBridgeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2 rounded-xl border border-primary/30 bg-primary/5 p-3.5" data-testid="resume-bar">
      <p className="text-sm font-medium">Continue this scan</p>
      <p className="text-xs text-muted-foreground">
        Picks the same run back up with its agents and everything they found. Use it after a stop, a failure, or when the spend cap cut a scan short. Set the new totals: the money already spent counts against the new spend cap, so make it higher than that.
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <Label htmlFor={`resume-budget-${scanId}`}>New spend cap ($)</Label>
          <Input id={`resume-budget-${scanId}`} className="w-24" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} data-testid="resume-budget" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`resume-minutes-${scanId}`}>New time cap (min)</Label>
          <Input id={`resume-minutes-${scanId}`} className="w-24" inputMode="numeric" value={minutes} onChange={(e) => setMinutes(e.target.value)} />
        </div>
        <Button type="button" size="sm" disabled={busy} onClick={() => void go()} data-testid="resume-scan">
          {busy ? <Spinner size="sm" aria-hidden /> : <Play className="size-4" aria-hidden />} Resume scan
        </Button>
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
};

// ---------------------------------------------------------------------------------------------
// The scan form
// ---------------------------------------------------------------------------------------------

const targetKey = (t: SecurityTarget) => `${t.type}:${t.value}`;

const MODES: { id: ScanMode; title: string; blurb: string }[] = [
  { id: "quick", title: "Quick", blurb: "Minutes. Obvious problems." },
  { id: "standard", title: "Standard", blurb: "A balanced pass." },
  { id: "deep", title: "Deep", blurb: "Slow and thorough. Costs more." },
];

const Card: React.FC<{ title: string; hint?: string; children: React.ReactNode }> = ({ title, hint, children }) => (
  <section className="space-y-3 rounded-xl border border-border/80 p-4">
    <div>
      <h3 className="text-sm font-semibold">{title}</h3>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
    {children}
  </section>
);

export const ScanTab: React.FC<{
  status: SecurityStatus;
  projects: ProjectSummary[];
  api: SecurityApi;
  activeId: string | null;
  setActiveId: (id: string | null) => void;
  onChanged: () => void;
  onGoSetup: () => void;
  onSendToManager?: (project: string, text: string) => void;
  registerShortcuts: (run: () => void, stop: () => void) => void;
}> = ({ status, projects, api, activeId, setActiveId, onChanged, onGoSetup, onSendToManager, registerShortcuts }) => {
  const targets = React.useMemo(() => status.targets ?? [], [status.targets]);
  const [picked, setPicked] = React.useState<Set<string>>(new Set());
  const [mode, setMode] = React.useState<ScanMode>("quick");
  const [budget, setBudget] = React.useState("5");
  const [minutes, setMinutes] = React.useState("60");
  const [instruction, setInstruction] = React.useState("");
  const [owner, setOwner] = React.useState(false);
  const [addKind, setAddKind] = React.useState<"code" | "url">("code");
  const [newUrl, setNewUrl] = React.useState("");
  const [newCode, setNewCode] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const repoChoices = React.useMemo(() => projects.flatMap((p) => p.repos.map((r) => ({ project: p.name, path: r }))), [projects]);
  const chosen = targets.filter((t) => picked.has(targetKey(t)));
  const usesUrl = chosen.some((t) => t.type === "url");
  const scannerOk = Boolean(status.runnerUp);
  const modelOk = Boolean(status.model?.route) && (status.model?.route === "chatgpt" || Boolean(status.model?.hasKey));
  const ready = scannerOk && modelOk;
  const canRun = ready && chosen.length > 0 && (!usesUrl || owner) && !busy;

  const saveTargets = async (next: SecurityTarget[]) => {
    try {
      await api.saveTargets(next);
      onChanged();
    } catch (e) {
      setError(describeBridgeError(e));
    }
  };

  const run = React.useCallback(async () => {
    if (!canRun) return;
    setBusy(true);
    setError(null);
    try {
      const { id } = await api.startScan({
        targets: chosen,
        mode,
        budget: Number(budget) || 5,
        minutes: Number(minutes) || 60,
        instruction: instruction.trim() || undefined,
        confirmedOwner: usesUrl ? owner : undefined,
      });
      setActiveId(id);
      onChanged();
    } catch (e) {
      setError(describeBridgeError(e));
    } finally {
      setBusy(false);
    }
  }, [api, budget, canRun, chosen, instruction, minutes, mode, onChanged, owner, setActiveId, usesUrl]);

  const stop = React.useCallback(() => {
    if (activeId) void api.stopScan(activeId).then(onChanged).catch((e) => setError(describeBridgeError(e)));
  }, [activeId, api, onChanged]);

  React.useEffect(() => registerShortcuts(() => void run(), stop), [registerShortcuts, run, stop]);

  const toggle = (t: SecurityTarget) =>
    setPicked((prev) => {
      const next = new Set(prev);
      const key = targetKey(t);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const fixError = error ? diagnose(error) : null;
  const summary = chosen.length === 0 ? "Pick something to scan" : `${chosen.length} target${chosen.length === 1 ? "" : "s"} · ${mode} · up to $${Number(budget) || 5} · ${Number(minutes) || 60} min`;

  return (
    <div className="space-y-4" data-testid="security-scan">
      {!ready && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-warning/40 bg-warning/5 p-3.5">
          <div className="min-w-0 flex-1 text-sm">
            <p className="font-medium">Finish setup before the first scan</p>
            <p className="text-xs text-muted-foreground">
              {scannerOk ? "✓" : "○"} Scanner running · {modelOk ? "✓" : "○"} Model chosen
            </p>
          </div>
          <Button type="button" size="sm" onClick={onGoSetup} data-testid="go-setup">Open Setup</Button>
        </div>
      )}

      {activeId && (
        <Card title="Current scan">
          <ScanPanel id={activeId} status={status} api={api} onStopped={onChanged} onResumed={(id) => { setActiveId(id); onChanged(); }} projects={projects} onSendToManager={onSendToManager} />
        </Card>
      )}

      <div className="grid gap-4 lg:grid-cols-[1fr_300px] lg:items-start">
        <Card title="What to scan" hint="Tick one or more. Folders are code scans, URLs are live tests of a site or API.">
          {targets.length === 0 && <p className="text-sm text-muted-foreground">Nothing added yet. Add a project folder or a URL below.</p>}
          <div className="space-y-1.5">
            {targets.map((t) => {
              const on = picked.has(targetKey(t));
              return (
                <label
                  key={targetKey(t)}
                  className={`flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 text-sm transition-colors ${on ? "border-primary bg-primary/5" : "border-border/80 hover:bg-secondary/60"}`}
                >
                  <input type="checkbox" checked={on} onChange={() => toggle(t)} data-testid="target-pick" aria-label={`Scan ${t.label || t.value}`} />
                  <span className={`flex size-7 shrink-0 items-center justify-center rounded-lg ${t.type === "code" ? "bg-info/10 text-info" : "bg-violet/10 text-violet"}`}>
                    {t.type === "code" ? <FolderGit2 className="size-3.5" aria-hidden /> : <Globe className="size-3.5" aria-hidden />}
                  </span>
                  <span className="min-w-0 flex-1 truncate" title={t.value}>
                    {t.label && <span className="font-medium">{t.label} </span>}
                    <span className="font-mono text-xs text-muted-foreground">{t.value}</span>
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove ${t.value}`}
                    className="text-muted-foreground hover:text-destructive"
                    onClick={(e) => {
                      e.preventDefault();
                      void saveTargets(targets.filter((x) => targetKey(x) !== targetKey(t)));
                    }}
                  >
                    <Trash2 className="size-3.5" aria-hidden />
                  </button>
                </label>
              );
            })}
          </div>

          <div className="space-y-2 border-t border-border/60 pt-3">
            <div className="inline-flex rounded-lg bg-muted p-0.5 text-xs" role="tablist" aria-label="Kind of target to add">
              {(["code", "url"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={addKind === k}
                  onClick={() => setAddKind(k)}
                  className={`rounded-md px-3 py-1 ${addKind === k ? "bg-background font-medium shadow-sm" : "text-muted-foreground"}`}
                >
                  {k === "code" ? "Project folder" : "Website or API"}
                </button>
              ))}
            </div>
            {addKind === "code" ? (
              <div className="flex gap-2">
                <select className="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-sm" value={newCode} onChange={(e) => setNewCode(e.target.value)} aria-label="Project folder" data-testid="code-select">
                  <option value="">Choose one of your projects…</option>
                  {repoChoices.map((r) => (
                    <option key={`${r.project}:${r.path}`} value={`${r.project}|${r.path}`}>{r.project}: {r.path}</option>
                  ))}
                </select>
                <Button type="button" size="sm" variant="outline" disabled={!newCode} data-testid="code-add"
                  onClick={() => {
                    const [label, value] = newCode.split("|");
                    void saveTargets([...targets, { type: "code", value, label }]);
                    setNewCode("");
                  }}>Add</Button>
              </div>
            ) : (
              <div className="flex gap-2">
                <Input value={newUrl} placeholder="https://your-site.com or https://api.your-site.com" onChange={(e) => setNewUrl(e.target.value)} aria-label="URL" data-testid="url-input" />
                <Button type="button" size="sm" variant="outline" disabled={!/^https?:\/\/.+/.test(newUrl.trim())} data-testid="url-add"
                  onClick={() => {
                    void saveTargets([...targets, { type: "url", value: newUrl.trim() }]);
                    setNewUrl("");
                  }}>Add</Button>
              </div>
            )}
          </div>
        </Card>

        <div className="space-y-3 lg:sticky lg:top-4">
          <section className="space-y-3.5 rounded-xl border border-border/80 p-4">
            <div className="flex items-center gap-2">
              <Gauge className="size-4 text-muted-foreground" aria-hidden />
              <h3 className="text-sm font-semibold">Run settings</h3>
            </div>

            <div className="space-y-1.5">
              <div className="grid grid-cols-3 gap-1.5" role="radiogroup" aria-label="Depth">
                {MODES.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="radio"
                    aria-checked={mode === m.id}
                    data-testid={`mode-${m.id}`}
                    onClick={() => setMode(m.id)}
                    className={`rounded-lg border px-1 py-1.5 text-center text-xs font-medium transition-colors ${mode === m.id ? "border-primary bg-primary/5 text-foreground" : "border-border/80 text-muted-foreground hover:bg-secondary/60"}`}
                  >
                    {m.title}
                  </button>
                ))}
              </div>
              <p className="text-[11px] text-muted-foreground">{MODES.find((m) => m.id === mode)?.blurb}</p>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="sec-budget">Spend cap</Label>
                <div className="flex items-center gap-1.5">
                  <span className="text-sm text-muted-foreground">$</span>
                  <Input id="sec-budget" className="w-full" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} />
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="sec-minutes">Time cap</Label>
                <div className="flex items-center gap-1.5">
                  <Input id="sec-minutes" className="w-full" inputMode="numeric" value={minutes} onChange={(e) => setMinutes(e.target.value)} />
                  <span className="text-xs text-muted-foreground">min</span>
                </div>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="sec-instruction">Anything it should know</Label>
              <Input id="sec-instruction" value={instruction} placeholder="Focus on authentication. Do not test /admin." onChange={(e) => setInstruction(e.target.value)} />
            </div>

            {usesUrl && (
              <label className="flex items-start gap-2 text-xs text-muted-foreground" data-testid="owner-confirm">
                <input type="checkbox" className="mt-0.5" checked={owner} onChange={(e) => setOwner(e.target.checked)} />
                I own these URLs, or I am authorised to test them.
              </label>
            )}

            {error && (
              <div className="space-y-2" data-testid="security-error">
                <p className="text-xs text-destructive">{error}</p>
                {fixError && <FixCard fix={fixError} />}
              </div>
            )}

            <Button type="button" className="w-full" disabled={!canRun} onClick={() => void run()} data-testid="run-scan">
              {busy ? <Spinner size="sm" aria-hidden /> : <Play className="size-4" aria-hidden />} Run scan
            </Button>
            <p className="text-center text-[11px] text-muted-foreground">{summary}</p>
            <p className="hidden text-center text-[11px] text-muted-foreground sm:block">⌘↵ runs · ⌘. stops</p>
          </section>
        </div>
      </div>
    </div>
  );
};
