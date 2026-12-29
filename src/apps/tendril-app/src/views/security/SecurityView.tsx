import React from "react";
import { Spinner } from "@ivy-interactive/components/ui";
import { ShieldAlert } from "lucide-react";
import { securityApi as defaultApi, type SecurityApi, type SecurityStatus } from "../../api/securityApi";
import { describeBridgeError, type ProjectSummary } from "../../types/api";
import { ScanPanel, ScanTab, StateChip } from "./ScanTab";
import { SetupTab } from "./SetupTab";

type Tab = "setup" | "scan" | "results" | "guide";

export interface SecurityViewProps {
  projects: ProjectSummary[];
  /** Opens a project's manager chat with the text as an unsent draft. */
  onSendToManager?: (project: string, text: string) => void;
  /** Injectable for tests. */
  api?: SecurityApi;
}

// ---------------------------------------------------------------------------------------------
// Results and guide
// ---------------------------------------------------------------------------------------------

const ResultsTab: React.FC<{ status: SecurityStatus; api: SecurityApi; onChanged: () => void; onResumed: (id: string) => void; projects: ProjectSummary[]; onSendToManager?: (project: string, text: string) => void }> = ({ status, api, onChanged, onResumed, projects, onSendToManager }) => {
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
              <ScanPanel id={s.id} status={status} api={api} onStopped={onChanged} onResumed={onResumed} projects={projects} onSendToManager={onSendToManager} bare />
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
      {status && tab === "setup" && <SetupTab status={status} api={api} onChanged={() => void refresh()} onDone={() => setTab("scan")} />}
      {status && tab === "scan" && (
        <ScanTab status={status} projects={projects} api={api} activeId={activeId} setActiveId={setActiveId} onChanged={() => void refresh()} onGoSetup={() => setTab("setup")} onSendToManager={onSendToManager} registerShortcuts={registerShortcuts} />
      )}
      {status && tab === "results" && <ResultsTab status={status} api={api} projects={projects} onSendToManager={onSendToManager} onChanged={() => void refresh()} onResumed={(id) => { setActiveId(id); setTab("scan"); void refresh(); }} />}
      {tab === "guide" && <GuideTab />}
    </div>
  );
};
