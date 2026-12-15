import React from "react";
import { Camera, ChevronDown, GitFork, LoaderCircle, Clock3, X } from "lucide-react";
import { cn } from "@ivy-interactive/components/ui";
import type { Job, Mission } from "../../types/api";
import type { ManagerTask } from "../../types/projectAssets";
import type { ProjectStatus } from "../../utils/projectStatus";
import { ArtifactsPanel } from "./ArtifactsPanel";
import { when } from "./EvidenceViewer";

interface Props {
  project: string;
  status: ProjectStatus;
  tasks: ManagerTask[];
  onMission: (id: string) => void;
  onJob: (id: string) => void;
  onWorker?: (id: string) => void;
}

function missionState(m: Mission, job?: Job) {
  if (m.state === "Paused") return "Paused";
  if (m.state === "AwaitingApproval") return "Approval";
  if (m.rateLimit) return "Waiting";
  if (job && ["Queued", "Pending", "Blocked"].includes(job.status)) return job.status;
  return m.state;
}

function missionDetail(m: Mission) {
  if (m.state === "Paused") return m.pauseReason || "Paused";
  if (m.state === "AwaitingApproval") return "Waiting for milestone approval";
  if (m.rateLimit) return "Rate limited until " + new Date(m.rateLimit.until).toLocaleString();
  const stage = m.milestones.find((s) => s.state === "Executing" || s.state === "Judging");
  const step = stage?.tasks?.find((t) => !t.done);
  const actor = [m.currentJob?.step, m.currentJob?.agent].filter(Boolean).join(" · ");
  const work = stage
    ? [stage.title, step?.title].filter(Boolean).join(" → ")
    : m.log?.at(-1)?.message;
  return [actor, work].filter(Boolean).join(" · ") || m.state;
}

function MilestonePath({ mission }: { mission: Mission }) {
  const stages = mission.milestones;
  if (!stages.length) return null;
  const done = stages.filter((s) => s.state === "Passed" || s.state === "Skipped").length;
  return (
    <span className="mt-1 flex items-center gap-2">
      <span className="flex min-w-0 max-w-56 flex-1 items-center" aria-hidden="true">
        {stages.map((s, i) => (
          <React.Fragment key={s.id}>
            {i > 0 && <span className="h-px flex-1 bg-border" />}
            <span
              title={s.title + " · " + s.state}
              className={cn(
                "size-2 min-w-0 rounded-full border",
                s.state === "Passed"
                  ? "border-emerald-500 bg-emerald-500"
                  : s.state === "Pending" || s.state === "Skipped"
                    ? "border-muted-foreground/60"
                    : "border-primary bg-primary/30 ring-2 ring-primary/15",
              )}
            />
          </React.Fragment>
        ))}
      </span>
      <span className="font-mono text-[10px] text-muted-foreground">
        {done}/{stages.length} settled
      </span>
    </span>
  );
}

export function ManagerMap({ project, status, tasks, onMission, onJob, onWorker }: Props) {
  const [expanded, setExpanded] = React.useState(true);
  const [gallery, setGallery] = React.useState(false);
  const dialog = React.useRef<HTMLDialogElement>(null);
  const workers = tasks.filter((t) => !t.finishedAt);
  const byId = new Map(status.jobs.map((j) => [j.id, j]));
  const linked = new Set(status.live.map((m) => m.currentJob?.jobId));
  const jobs = status.jobs.filter(
    (j) => !linked.has(j.id) && ["Running", "Queued", "Pending", "Blocked"].includes(j.status),
  );
  const rows = [
    ...status.live.map((m) => ({
      key: "m" + m.id,
      title: m.title,
      detail: missionDetail(m),
      time: m.updated,
      state: missionState(m, m.currentJob && byId.get(m.currentJob.jobId)),
      open: () => onMission(m.id),
      path: <MilestonePath mission={m} />,
    })),
    ...workers.map((t) => ({
      key: "w" + t.id,
      title: t.title,
      detail: t.branch || "Working in existing checkout",
      time: t.createdAt,
      state: "Worker",
      open: onWorker && (() => onWorker(t.sessionId)),
      path: null,
    })),
    ...jobs.map((j) => ({
      key: "j" + j.id,
      title: j.planTitle || j.type,
      detail: j.statusMessage || j.type,
      time: j.lastOutputAt ?? j.startedAt,
      state: j.status,
      open: () => onJob(j.id),
      path: null,
    })),
  ];
  const waiting = (state: string) => ["Approval", "Paused", "Blocked", "Waiting"].includes(state);
  rows.sort((a, b) => Number(waiting(b.state)) - Number(waiting(a.state)));
  const count = rows.filter((r) => waiting(r.state)).length;
  const busy = status.busy || workers.length > 0;
  return (
    <div className="shrink-0 border-b border-border/70 bg-muted/20 text-xs">
      <div className="flex items-center gap-2 px-3 py-1.5">
        <button
          type="button"
          aria-expanded={expanded && !!rows.length}
          disabled={!rows.length}
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left enabled:hover:text-primary"
        >
          <GitFork className="size-3.5 shrink-0" />
          <span className="truncate font-medium">
            {status.managerWorking ? "Manager active" : "Project activity"}
          </span>
          {rows.length > 0 && (
            <span className="font-mono text-muted-foreground">{rows.length}</span>
          )}
          {count > 0 && (
            <span className="whitespace-nowrap text-amber-700 dark:text-amber-400">
              {count} waiting
            </span>
          )}
          {rows.length > 0 && (
            <ChevronDown className={cn("size-3 shrink-0", !expanded && "-rotate-90")} />
          )}
        </button>
        <button
          type="button"
          aria-label="Screenshots"
          title="Browser test screenshots"
          className="flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => {
            setGallery(true);
            dialog.current?.showModal();
          }}
        >
          <Camera className="size-3.5" />
          <span className="hidden xl:inline">Screenshots</span>
        </button>
      </div>
      {expanded && rows.length > 0 && (
        <ol aria-label="Project work" className="max-h-[24vh] overflow-auto px-3 pb-1.5">
          {rows.map((r, i) => (
            <li key={r.key} className="relative pl-6">
              <svg
                aria-hidden="true"
                className="absolute left-0 top-0 h-full w-6 text-muted-foreground/50"
                fill="none"
                stroke="currentColor"
              >
                {i < rows.length - 1 && <line x1="7" x2="7" y2="100%" />}
                <path d="M7 0v8q0 8 8 8h5" />
                <circle
                  cx="20"
                  cy="16"
                  r="2.5"
                  className={waiting(r.state) ? "fill-amber-500" : "fill-primary"}
                />
              </svg>
              <button
                type="button"
                disabled={!r.open}
                onClick={r.open}
                title={r.detail}
                className="block w-full rounded-md px-2 py-1.5 text-left enabled:hover:bg-muted"
              >
                <span className="flex items-center gap-2">
                  {["Worker", "Running", "Planning", "Validating"].includes(r.state) && (
                    <LoaderCircle
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-emerald-600 motion-safe:animate-spin"
                    />
                  )}
                  {["Pending", "Queued"].includes(r.state) && (
                    <Clock3
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-muted-foreground"
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate font-medium">{r.title}</span>
                  <span
                    className={cn(
                      "text-[11px]",
                      waiting(r.state)
                        ? "text-amber-700 dark:text-amber-400"
                        : "text-emerald-700 dark:text-emerald-400",
                    )}
                  >
                    {r.state}
                  </span>
                  {r.time && (
                    <time dateTime={r.time} className="text-[10px] text-muted-foreground">
                      {when(r.time)}
                    </time>
                  )}
                </span>
                <span className="line-clamp-2 break-words text-[11px] text-muted-foreground">
                  {r.detail}
                </span>
                {r.path}
              </button>
            </li>
          ))}
        </ol>
      )}
      <dialog
        ref={dialog}
        aria-label="Browser test screenshots"
        onClose={() => setGallery(false)}
        onCancel={(e) => {
          if (dialog.current?.querySelector('[role="dialog"]')) e.preventDefault();
        }}
        className="m-auto max-h-[85vh] w-[min(92vw,960px)] overflow-auto rounded-xl border border-border bg-background text-foreground backdrop:bg-black/50"
      >
        <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-border bg-background px-5 py-3">
          <Camera className="size-4" />
          <strong className="truncate">{project} · Browser tests</strong>
          <button
            type="button"
            aria-label="Close gallery"
            className="ml-auto rounded-md p-1 hover:bg-muted"
            onClick={() => dialog.current?.close()}
          >
            <X className="size-4" />
          </button>
        </div>
        {gallery && (
          <ArtifactsPanel
            project={project}
            busy={busy}
            initialFilter="image"
            onOpenMission={(id) => {
              dialog.current?.close();
              onMission(id);
            }}
          />
        )}
      </dialog>
    </div>
  );
}
