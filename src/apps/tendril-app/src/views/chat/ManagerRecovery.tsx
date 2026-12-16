import { AlertCircle, CheckCircle2, ChevronDown, History, LoaderCircle } from "lucide-react";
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
        const match = /^\[System Event\] Job (\d+) \(([^)]+)\) for '.*?' has finished with status: (Failed|Timeout)(?: \((.*?)\))?\./is.exec(event);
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
      const report = /^Job #?(\d+) · (Recovering|Recovered|Needs attention) · (.+)$/.exec(line.trim());
      if (!report) continue;
      const row = rows.get(report[1]);
      if (row && report[3].trim()) {
        row.phase = report[2] as Phase;
        row.update = report[3];
      }
    }
  }
  return Array.from(rows.values()).sort((a,b) => Number(b.id) - Number(a.id));
}

export function ManagerRecovery({ rows, draft }: { rows: Incident[]; draft: (text: string) => void }) {
  if (!rows.length) return null;
  const [latest] = rows;
  const olderBlocked = rows.slice(1).filter(r => r.phase === "Needs attention").length;
  const Icon = latest.live ? LoaderCircle : latest.phase === "Recovered" ? CheckCircle2 :
    latest.phase === "Needs attention" ? AlertCircle : History;
  const color = latest.phase === "Needs attention" ? "text-destructive" :
    latest.phase === "Recovered" ? "text-emerald-500" : "text-primary";
  return (
    <details className="group mx-4 mb-2 shrink-0 overflow-hidden rounded-xl border border-border bg-card text-xs">
      <summary className="flex cursor-pointer list-none items-center gap-2.5 px-3 py-2.5">
        <Icon aria-hidden className={`size-4 shrink-0 ${color} ${latest.live ? "animate-spin" : ""}`} />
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
          {!row.live && row.phase !== "Recovered" && <button type="button" className="font-medium text-primary hover:underline"
            onClick={() => draft(`Check job ${row.id} and any replacement work. Report what is verified and take the next safe step without duplicating work.`)}>
            Draft follow-up
          </button>}
        </section>)}
      </div>
    </details>
  );
}
