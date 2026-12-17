import { recoveryReport } from "../../utils/managerReports";
import { useState } from "react";
import { AlertCircle, ChevronDown, History } from "lucide-react";
import type { ChatMessage } from "../../types/chat";
import type { Job } from "../../types/api";

type Phase = "Recovering" | "Recovered" | "Needs attention" | "Manager update";
interface Incident {
  id: string;
  type: string;
  reason: string;
  phase: Phase;
  update: string;
  live?: boolean;
}

// Only correlate an implicit response to the immediately preceding failure.
// A later turn can change it only by naming that exact job in a recovery report.
export function recoveryRows(history: ChatMessage[], jobs: Job[], generating: boolean) {
  const rows = new Map<string, Incident>();
  const current = new Map(jobs.map(job => [job.id, job]));
  // A failed job may precede the loaded conversation window or miss its wake.
  for (const job of jobs) {
    if (!rows.has(job.id) && (job.status === "Failed" || job.status === "Timeout")) {
      rows.set(job.id, { id: job.id, type: job.type, phase: "Needs attention",
        reason: job.statusMessage || job.status, update: "No recovery report in the loaded conversation." });
    }
  }
  for (const [i, message] of history.entries()) {
    if (message.role === "system") {
      const events = message.content.split("\n\nAlso, while you were busy:\n");
      for (const event of events) {
        const match = /^\[System Event\] Job ([a-z0-9-]+) \(([^)]+)\) for '.*?' has finished with status: (Failed|Timeout)(?: \((.*?)\))?\./is.exec(event);
        if (!match) continue;
        const [, id, type, status, reason] = match;
        const job = current.get(id);
        if (job && job.status !== "Failed" && job.status !== "Timeout") continue;
        const reply = history[i + 1];
        const adjacent = reply?.role === "assistant" && events.length === 1;
        const live = generating && adjacent && i + 2 === history.length;
        const summary = adjacent ? reply.content.trim().replace(/^`?\[quiet\]`?\s*/i, "") : "";
        rows.set(id, {
          id, type, reason: reason || job?.statusMessage || status,
          phase: live ? "Recovering" : summary ? "Manager update" : "Needs attention",
          update: summary || (live ? "Manager is checking the failure…" : "No recovery report yet."),
          live,
        });
      }
    }
    if (message.role !== "assistant" || (generating && i === history.length - 1)) continue;
    if (!message.content.includes(" · ")) continue;
    for (const line of message.content.split("\n")) {
      const { jobs: reported, detail } = recoveryReport(line);
      for (const { id, phase } of reported) {
        const row = rows.get(id);
        if (row && detail) {
          row.phase = phase;
          row.update = detail;
        }
      }
    }
  }
  return Array.from(rows.values()).sort((a,b) => b.id.localeCompare(a.id, "en", { numeric: true }));
}

export function ManagerRecovery({ rows: incidents, draft, sessionId }: { rows: Incident[]; draft: (text: string) => void; sessionId?: string }) {
  const storageKey = "forge.dismissed-jobs." + sessionId;
  const [dismissed, setDismissed] = useState<string[]>(() => {
    if (!sessionId) return [];
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
      return Array.isArray(saved) ? saved.filter(id => typeof id === "string") : [];
    } catch { return []; }
  });
  const dismiss = (id: string) => {
    const next = [...dismissed, id].slice(-200);
    setDismissed(next);
    try {
      if (sessionId) localStorage.setItem(storageKey, JSON.stringify(next));
    } catch { /* Still hidden for this visit. */ }
  };
  // Routine retries stay in Activity. Keep actionable failures and unclassified reports dismissible.
  const rows = incidents.filter(row => !dismissed.includes(row.id) && row.phase !== "Recovering" && row.phase !== "Recovered");
  if (!rows.length) return null;
  const [latest] = rows;
  const olderBlocked = rows.slice(1).filter(r => r.phase === "Needs attention").length;
  const Icon = latest.phase === "Needs attention" ? AlertCircle : History;
  const color = latest.phase === "Needs attention" ? "text-destructive" : "text-primary";
  return (
    <details className="group mx-4 my-2 shrink-0 overflow-hidden rounded-xl border border-border bg-card text-xs">
      <summary className="flex cursor-pointer list-none items-center gap-2.5 px-3 py-2.5">
        <Icon aria-hidden className={`size-4 shrink-0 ${color}`} />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2">
            <strong className={color}>{latest.phase}</strong>
            <span className="text-muted-foreground">{latest.type} #{latest.id} failed</span>
          </span>
          <span className="mt-1 block truncate group-open:hidden">{latest.update}</span>
        </span>
        {rows.length > 1 && <span className="text-muted-foreground">{olderBlocked ? `${olderBlocked} blocked` : `+${rows.length - 1}`}</span>}
        <ChevronDown aria-hidden className="size-4 shrink-0 group-open:rotate-180" />
      </summary>
      <div className="max-h-[25vh] overflow-y-auto">
        {rows.map(row => <section key={row.id} className="space-y-1.5 break-words border-t border-border px-3 py-2.5">
          {row !== latest && <strong>{row.type} #{row.id} · {row.phase}</strong>}
          <p className="text-muted-foreground">{row.reason}</p>
          <p className="whitespace-pre-wrap leading-relaxed">{row.update}</p>
          <div className="flex flex-wrap items-center gap-2 pt-1">
          {!row.live && row.phase !== "Recovered" && <button type="button" className="rounded-lg border border-primary/30 bg-primary/10 px-3 py-1.5 font-medium text-primary hover:bg-primary/20"
            onClick={() => draft(`Check job ${row.id} and any replacement work. Report what is verified and take the next safe step without duplicating work.`)}>
            Draft follow-up
          </button>}
          <button type="button" className="ml-auto rounded-lg px-3 py-1.5 font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label={`Dismiss job ${row.id}`} title="Hide this alert on this device. The job and recovery are unchanged."
            onClick={() => dismiss(row.id)}>Dismiss</button>
          </div>
        </section>)}
      </div>
    </details>
  );
}
