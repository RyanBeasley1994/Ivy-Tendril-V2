import React from "react";
import { Button, Callout, Input, Label, Spinner } from "@ivy-interactive/components/ui";
import { Check, Copy, ExternalLink, Play, ShieldAlert, Square, Trash2 } from "lucide-react";
import {
  securityApi as defaultApi,
  type ModelRoute,
  type ScanDetail,
  type ScanMode,
  type SecurityApi,
  type SecurityStatus,
  type SecurityTarget,
} from "../../api/securityApi";
import { describeBridgeError, type ProjectSummary } from "../../types/api";
import { openUrl } from "../../utils/opener";

type Tab = "setup" | "scan" | "results" | "guide";

/** Strix's live dashboard runs on this port in the scanner's container; the app forwards it. */
const VIEWER_PORT = 8089;
const FINISHED = ["done", "failed", "stopped"];

export interface SecurityViewProps {
  projects: ProjectSummary[];
  /** Injectable for tests. */
  api?: SecurityApi;
}

const stateStyle: Record<string, string> = {
  queued: "bg-muted text-muted-foreground",
  running: "bg-primary/15 text-primary",
  done: "bg-success/15 text-success",
  failed: "bg-destructive/15 text-destructive",
  stopped: "bg-warning/15 text-warning",
};

const StateChip: React.FC<{ state: string; issues?: boolean }> = ({ state, issues }) => (
  <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${stateStyle[state] ?? stateStyle.queued}`}>
    {state === "done" && issues ? "done, issues found" : state}
  </span>
);

const CopyBlock: React.FC<{ text: string; testId?: string }> = ({ text, testId }) => {
  const [copied, setCopied] = React.useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* The command is on screen to select by hand. */
    }
  };
  return (
    <div className="space-y-2">
      <code className="block select-all break-all rounded-md bg-muted px-2.5 py-2 font-mono text-[12px]" data-testid={testId}>
        {text}
      </code>
      <Button type="button" variant="outline" size="sm" onClick={() => void copy()}>
        {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
};

const Step: React.FC<{ n: number; title: string; done?: boolean; children: React.ReactNode }> = ({ n, title, done, children }) => (
  <section className="space-y-3 rounded-xl border border-border/80 p-4">
    <h3 className="flex items-center gap-2 text-sm font-semibold">
      <span className={`flex size-5 items-center justify-center rounded-full text-[11px] ${done ? "bg-success text-white" : "bg-muted text-muted-foreground"}`}>
        {done ? <Check className="size-3" aria-hidden /> : n}
      </span>
      {title}
    </h3>
    {children}
  </section>
);

// ---------------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------------

const SetupTab: React.FC<{ status: SecurityStatus; api: SecurityApi; onChanged: () => void }> = ({ status, api, onChanged }) => {
  const saved = status.model;
  const [route, setRoute] = React.useState<ModelRoute>(saved?.route ?? "chatgpt");
  const [model, setModel] = React.useState(saved?.model ?? "");
  const [baseUrl, setBaseUrl] = React.useState(saved?.baseUrl ?? "");
  const [apiKey, setApiKey] = React.useState("");
  const [chat, setChat] = React.useState(saved?.chatCompletions ?? true);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [fwDone, setFwDone] = React.useState(() => localStorage.getItem("security.firewallDone") === "1");

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      onChanged();
    } catch (e) {
      setError(describeBridgeError(e));
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    run(async () => {
      await api.saveModel({ route, model: model || undefined, baseUrl: baseUrl || undefined, apiKey: apiKey || undefined, chatCompletions: chat });
      setApiKey("");
    });

  const routeButton = (id: ModelRoute, label: string) => (
    <Button type="button" size="sm" variant={route === id ? "default" : "outline"} onClick={() => setRoute(id)} data-testid={`route-${id}`}>
      {label}
    </Button>
  );

  const modelReady = Boolean(saved?.route) && (saved?.route === "chatgpt" || saved?.hasKey);

  return (
    <div className="space-y-4" data-testid="security-setup">
      <Step n={1} title="Start the scanner on the server" done={Boolean(status.runnerUp)}>
        {status.runnerUp ? (
          <p className="text-sm text-muted-foreground">Running{status.version ? ` (${status.version})` : ""}. Code scans are isolated in their own network.</p>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              {status.enabled
                ? "The scanner container is not answering. Start or refresh it on the server:"
                : "The scanner is not set up on this server yet. On the server, run this and answer y to the Strix question:"}
            </p>
            <CopyBlock text={status.enabled ? "./scripts/update.sh" : "./scripts/configure.sh"} testId="setup-command" />
          </>
        )}
      </Step>

      <Step n={2} title="Choose the AI model" done={modelReady}>
        <div className="flex flex-wrap gap-2">
          {routeButton("chatgpt", "ChatGPT / Codex subscription")}
          {routeButton("anthropic", "Anthropic key")}
          {routeButton("custom", "Custom API")}
        </div>

        {route === "chatgpt" && (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Runs on your ChatGPT Plus or Pro plan, with no per-token bill. Sign in once: the sign-in page and code appear below.
            </p>
            <div className="flex flex-wrap items-end gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="sec-model">Model</Label>
                <Input id="sec-model" value={model} placeholder="gpt-5.4" onChange={(e) => setModel(e.target.value)} />
              </div>
              <Button type="button" disabled={busy || !status.runnerUp} onClick={() => void run(() => api.chatgptLogin())} data-testid="chatgpt-login">
                Sign in with ChatGPT
              </Button>
              <Button type="button" variant="outline" disabled={busy} onClick={() => void save()} data-testid="save-model">
                Use this model
              </Button>
            </div>
            {status.login?.output && (
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2.5 font-mono text-[11.5px]" data-testid="login-output">
                {status.login.output}
              </pre>
            )}
            {status.auth && <p className="text-xs text-muted-foreground">Sign-in status: {status.auth}</p>}
            <Callout.Info>
              OpenAI models refuse most offensive-security tasks unless the account has OpenAI's Trusted Access for Cyber. If scans stop with refusals,
              request that access, or use another model.
            </Callout.Info>
          </div>
        )}

        {route !== "chatgpt" && (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="sec-model">Model name</Label>
              <Input id="sec-model" value={model} placeholder={route === "anthropic" ? "claude-sonnet-5-5" : "your-provider's model name"} onChange={(e) => setModel(e.target.value)} data-testid="model-name" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sec-key">API key {saved?.hasKey && <span className="text-xs text-muted-foreground">(saved, leave blank to keep)</span>}</Label>
              <Input id="sec-key" type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} data-testid="model-key" />
            </div>
            {route === "custom" && (
              <>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="sec-base">API base URL (OpenAI-compatible)</Label>
                  <Input id="sec-base" value={baseUrl} placeholder="https://api.your-provider.com/v1" onChange={(e) => setBaseUrl(e.target.value)} data-testid="model-base" />
                </div>
                <label className="flex items-center gap-2 text-xs text-muted-foreground sm:col-span-2">
                  <input type="checkbox" checked={chat} onChange={(e) => setChat(e.target.checked)} />
                  Use the chat-completions format (most compatible providers need this)
                </label>
              </>
            )}
            <div className="sm:col-span-2">
              <Button type="button" disabled={busy} onClick={() => void save()} data-testid="save-model">
                {busy && <Spinner size="sm" aria-hidden />} Save model
              </Button>
            </div>
          </div>
        )}
        {error && <p className="text-xs text-destructive" data-testid="security-error">{error}</p>}
      </Step>

      <Step n={3} title="Protect your network (once, only for scanning URLs)" done={fwDone}>
        <p className="text-sm text-muted-foreground">
          Scanning a website or API needs the scanner to reach the internet. Docker cannot limit that to your sites alone, so run this one command
          on the server host. It blocks the scanner's network from your LAN, your tailnet and cloud metadata, leaving the public internet only.
          Code scans do not need it: they have no network at all.
        </p>
        <CopyBlock text={status.firewall?.command ?? ""} testId="firewall-command" />
        <p className="text-sm text-muted-foreground">Then check it worked. The answer should be "blocked":</p>
        <CopyBlock text={status.firewall?.testCommand ?? ""} />
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={fwDone}
            data-testid="firewall-done"
            onChange={(e) => {
              setFwDone(e.target.checked);
              localStorage.setItem("security.firewallDone", e.target.checked ? "1" : "0");
            }}
          />
          I ran it, and the check said blocked
        </label>
        <p className="text-xs text-muted-foreground">The rule lasts until the host's firewall is reset (a reboot can do it). Run the same command again to restore it.</p>
      </Step>
    </div>
  );
};

// ---------------------------------------------------------------------------------------------
// Live scan panel (also the detail of a past scan)
// ---------------------------------------------------------------------------------------------

const elapsed = (from?: number) => {
  if (!from) return "";
  const s = Math.max(0, Math.floor(Date.now() / 1000) - from);
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
};

const ScanPanel: React.FC<{ id: string; status: SecurityStatus; api: SecurityApi; onStopped: () => void }> = ({ id, status, api, onStopped }) => {
  const [detail, setDetail] = React.useState<ScanDetail | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const logRef = React.useRef<HTMLPreElement>(null);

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

  React.useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [detail?.log]);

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
  const dashboard = status.viewer ? `http://localhost:${VIEWER_PORT}${status.viewer}` : null;

  return (
    <div className="space-y-3" data-testid="scan-panel">
      <div className="flex flex-wrap items-center gap-2">
        <StateChip state={detail.state} issues={detail.status?.foundIssues} />
        <span className="text-xs text-muted-foreground">
          {detail.mode} scan{detail.status?.web ? ", with URLs" : ", code only"}
          {detail.status?.budget ? `, up to $${detail.status.budget}` : ""}
          {active && detail.state === "running" ? `, ${elapsed(detail.status?.startedAt)}` : ""}
        </span>
        <div className="ml-auto flex gap-2">
          {dashboard && (
            <Button type="button" size="sm" variant="outline" onClick={() => void openUrl(dashboard)} data-testid="open-dashboard">
              <ExternalLink className="size-3.5" aria-hidden /> Live dashboard
            </Button>
          )}
          {active && (
            <Button type="button" size="sm" variant="outline" onClick={() => void stop()} data-testid="stop-scan">
              <Square className="size-3.5" aria-hidden /> Stop
            </Button>
          )}
        </div>
      </div>
      {detail.status?.error && <p className="text-xs text-destructive">{detail.status.error}</p>}
      <pre ref={logRef} className="h-56 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2.5 font-mono text-[11.5px]" data-testid="scan-log">
        {detail.log || (active ? "Waiting for the scanner to start…" : "No output.")}
      </pre>
      {detail.reports.length > 0 && (
        <div className="space-y-2" data-testid="scan-reports">
          <p className="text-sm font-medium">Findings ({detail.reports.length})</p>
          {detail.reports.map((r) => (
            <details key={r.name} className="rounded-md border border-border/80 p-2.5">
              <summary className="cursor-pointer text-sm">{r.name}</summary>
              <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap text-[12px]">{r.text}</pre>
            </details>
          ))}
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------------------------

const targetKey = (t: SecurityTarget) => `${t.type}:${t.value}`;

const ScanTab: React.FC<{
  status: SecurityStatus;
  projects: ProjectSummary[];
  api: SecurityApi;
  activeId: string | null;
  setActiveId: (id: string | null) => void;
  onChanged: () => void;
  registerShortcuts: (run: () => void, stop: () => void) => void;
}> = ({ status, projects, api, activeId, setActiveId, onChanged, registerShortcuts }) => {
  const targets = React.useMemo(() => status.targets ?? [], [status.targets]);
  const [picked, setPicked] = React.useState<Set<string>>(new Set());
  const [mode, setMode] = React.useState<ScanMode>("quick");
  const [budget, setBudget] = React.useState("5");
  const [minutes, setMinutes] = React.useState("60");
  const [instruction, setInstruction] = React.useState("");
  const [owner, setOwner] = React.useState(false);
  const [newUrl, setNewUrl] = React.useState("");
  const [newCode, setNewCode] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const repoChoices = React.useMemo(() => projects.flatMap((p) => p.repos.map((r) => ({ project: p.name, path: r }))), [projects]);
  const chosen = targets.filter((t) => picked.has(targetKey(t)));
  const usesUrl = chosen.some((t) => t.type === "url");
  const ready = Boolean(status.runnerUp) && Boolean(status.model?.route) && (status.model?.route === "chatgpt" || status.model?.hasKey);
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

  return (
    <div className="space-y-4" data-testid="security-scan">
      {!ready && (
        <Callout.Info>
          {!status.runnerUp ? "The scanner is not running yet." : "No model is set up yet."} Finish the Setup tab first.
        </Callout.Info>
      )}

      <section className="space-y-3 rounded-xl border border-border/80 p-4">
        <h3 className="text-sm font-semibold">Targets</h3>
        {targets.length === 0 && <p className="text-sm text-muted-foreground">Add a project folder or a URL you own below, then tick it.</p>}
        {targets.map((t) => (
          <div key={targetKey(t)} className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={picked.has(targetKey(t))} onChange={() => toggle(t)} data-testid="target-pick" aria-label={`Scan ${t.label || t.value}`} />
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10.5px] uppercase text-muted-foreground">{t.type}</span>
            <span className="min-w-0 flex-1 truncate font-mono text-xs" title={t.value}>{t.label ? `${t.label} · ` : ""}{t.value}</span>
            <button type="button" aria-label={`Remove ${t.value}`} className="text-muted-foreground hover:text-destructive"
              onClick={() => void saveTargets(targets.filter((x) => targetKey(x) !== targetKey(t)))}>
              <Trash2 className="size-3.5" aria-hidden />
            </button>
          </div>
        ))}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex gap-2">
            <select className="min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-sm" value={newCode} onChange={(e) => setNewCode(e.target.value)} aria-label="Project folder" data-testid="code-select">
              <option value="">Add a project folder…</option>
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
          <div className="flex gap-2">
            <Input value={newUrl} placeholder="https://your-site.com or an API address" onChange={(e) => setNewUrl(e.target.value)} aria-label="URL" data-testid="url-input" />
            <Button type="button" size="sm" variant="outline" disabled={!/^https?:\/\/.+/.test(newUrl.trim())} data-testid="url-add"
              onClick={() => {
                void saveTargets([...targets, { type: "url", value: newUrl.trim() }]);
                setNewUrl("");
              }}>Add</Button>
          </div>
        </div>
      </section>

      <section className="space-y-3 rounded-xl border border-border/80 p-4">
        <h3 className="text-sm font-semibold">Options</h3>
        <div className="flex flex-wrap items-end gap-4">
          <div className="space-y-1.5">
            <Label htmlFor="sec-mode">Depth</Label>
            <select id="sec-mode" className="h-9 rounded-md border border-input bg-background px-2 text-sm" value={mode} onChange={(e) => setMode(e.target.value as ScanMode)}>
              <option value="quick">Quick</option>
              <option value="standard">Standard</option>
              <option value="deep">Deep</option>
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="sec-budget">Spend cap ($)</Label>
            <Input id="sec-budget" className="w-24" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="sec-minutes">Time cap (min)</Label>
            <Input id="sec-minutes" className="w-24" inputMode="numeric" value={minutes} onChange={(e) => setMinutes(e.target.value)} />
          </div>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="sec-instruction">Instructions (optional)</Label>
          <Input id="sec-instruction" value={instruction} placeholder="Focus on authentication. Do not test /admin." onChange={(e) => setInstruction(e.target.value)} />
        </div>
        {usesUrl && (
          <label className="flex items-start gap-2 text-sm" data-testid="owner-confirm">
            <input type="checkbox" className="mt-1" checked={owner} onChange={(e) => setOwner(e.target.checked)} />
            I own these URLs, or I am authorised to test them.
          </label>
        )}
        {error && <p className="text-xs text-destructive" data-testid="security-error">{error}</p>}
        <div className="flex items-center gap-3">
          <Button type="button" disabled={!canRun} onClick={() => void run()} data-testid="run-scan">
            {busy ? <Spinner size="sm" aria-hidden /> : <Play className="size-4" aria-hidden />} Run scan
          </Button>
          <span className="text-xs text-muted-foreground">⌘↵ runs · ⌘. stops</span>
        </div>
      </section>

      {activeId && (
        <section className="space-y-3 rounded-xl border border-border/80 p-4">
          <h3 className="text-sm font-semibold">Live</h3>
          <ScanPanel id={activeId} status={status} api={api} onStopped={onChanged} />
        </section>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------------------------
// Results and guide
// ---------------------------------------------------------------------------------------------

const ResultsTab: React.FC<{ status: SecurityStatus; api: SecurityApi; onChanged: () => void }> = ({ status, api, onChanged }) => {
  const scans = status.scans ?? [];
  const [open, setOpen] = React.useState<string | null>(null);
  if (scans.length === 0) return <p className="text-sm text-muted-foreground" data-testid="no-scans">No scans yet. Run one from the Scan tab.</p>;
  return (
    <div className="space-y-2" data-testid="security-results">
      {scans.map((s) => (
        <div key={s.id} className="rounded-xl border border-border/80 p-3">
          <button type="button" className="flex w-full items-center gap-2 text-left text-sm" onClick={() => setOpen(open === s.id ? null : s.id)} data-testid="scan-row">
            <StateChip state={s.state} issues={s.status?.foundIssues} />
            <span className="min-w-0 flex-1 truncate">{(s.targets ?? []).map((t) => t.value).join(", ") || s.id}</span>
            <span className="text-xs text-muted-foreground">{s.createdAt ? new Date(s.createdAt * 1000).toLocaleString() : ""}</span>
          </button>
          {open === s.id && (
            <div className="mt-3">
              <ScanPanel id={s.id} status={status} api={api} onStopped={onChanged} />
            </div>
          )}
        </div>
      ))}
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

export const SecurityView: React.FC<SecurityViewProps> = ({ projects, api = defaultApi }) => {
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
    if (tab === null && status) setTab(status.runnerUp && status.model?.route ? "scan" : "setup");
  }, [status, tab]);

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

  return (
    <div className="mx-auto flex h-full w-full max-w-4xl flex-col gap-4 overflow-y-auto p-6" data-testid="security-view">
      <header className="flex items-center gap-3">
        <ShieldAlert className="size-6 text-primary" aria-hidden />
        <div className="min-w-0 flex-1">
          <h1 className="text-lg font-semibold">Security</h1>
          <p className="text-xs text-muted-foreground">AI penetration testing of your own code and sites, with Strix, in an isolated container.</p>
        </div>
        {status?.enabled && (
          <span className={`rounded-full px-2 py-0.5 text-[11px] ${status.runnerUp ? "bg-success/15 text-success" : "bg-warning/15 text-warning"}`} data-testid="runner-chip">
            {status.runnerUp ? "scanner running" : "scanner offline"}
          </span>
        )}
      </header>

      <nav className="flex gap-1 border-b border-border/80" role="tablist">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            data-testid={`tab-${id}`}
            onClick={() => setTab(id)}
            className={`-mb-px border-b-2 px-3 py-2 text-sm ${tab === id ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}
          >
            {label}
          </button>
        ))}
      </nav>

      {error && <p className="text-xs text-destructive" data-testid="security-error">{error}</p>}
      {!status && !error && <Spinner size="sm" aria-label="Loading" />}
      {status && tab === "setup" && <SetupTab status={status} api={api} onChanged={() => void refresh()} />}
      {status && tab === "scan" && (
        <ScanTab status={status} projects={projects} api={api} activeId={activeId} setActiveId={setActiveId} onChanged={() => void refresh()} registerShortcuts={registerShortcuts} />
      )}
      {status && tab === "results" && <ResultsTab status={status} api={api} onChanged={() => void refresh()} />}
      {tab === "guide" && <GuideTab />}
    </div>
  );
};
