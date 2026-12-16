import type { ProjectStatus } from "../../utils/projectStatus";
import type { ManagerTask, ManagerUsage } from "../../types/projectAssets";
import { projectUsage } from "../../utils/projectUsage";

export function ProjectSummaryStrip({
  status,
  tasks,
  usage,
}: {
  status: ProjectStatus;
  tasks: ManagerTask[];
  usage?: ManagerUsage;
}) {
  const workers = tasks.filter((t) => !t.finishedAt);
  const todos = workers.flatMap((t) => t.todos ?? []);
  const milestones = status.live.flatMap((m) => m.milestones);
  const done =
    milestones.filter((m) => m.state === "Passed" || m.state === "Skipped").length +
    todos.filter((t) => t.done).length;
  const total = todos.length + milestones.length;
  const percent = total ? Math.round((100 * done) / total) : null;
  const taskCount =
    workers.length +
    status.runningJobs.filter((j) => !status.live.some((m) => m.currentJob?.jobId === j.id)).length;
  const current =
    todos.find((todo) => !todo.done)?.title || workers[0]?.title || status.currentTask;
  const { amount, tokenText, unpriced } = projectUsage(status.missions, status.jobs, usage);
  return (
    <div className="flex shrink-0 flex-col gap-3 border-b border-border/70 px-4 py-4">
      <div className="flex items-center gap-3">
        <span
          className="min-w-0 flex-1 truncate text-[13px] font-medium"
          title={current || status.headline}
        >
          {current || status.headline}
        </span>
        {percent !== null && (
          <span className="shrink-0 font-mono text-xs text-primary">{percent}%</span>
        )}
      </div>
      {percent !== null && (
        <div
          role="progressbar"
          aria-label="Active steps completed"
          aria-valuenow={percent}
          className="h-1.5 overflow-hidden rounded-full bg-muted"
        >
          <div
            className="h-full rounded-full bg-primary transition-[width]"
            style={{ width: percent + "%" }}
          />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
        {!!status.live.length && (
          <span>
            {status.live.length} {status.live.length === 1 ? "mission" : "missions"}
          </span>
        )}
        {!!taskCount && (
          <span>
            {taskCount} {taskCount === 1 ? "task" : "tasks"}
          </span>
        )}
        {!!total && (
          <span>
            {done}/{total}{" "}
            {todos.length && milestones.length ? "steps" : todos.length ? "to-dos" : "milestones"}
          </span>
        )}
        <span
          className="ml-auto flex flex-wrap justify-end gap-x-2 tabular-nums"
          title={
            "Recorded missions and jobs" +
            (usage ? ", retained manager chats and worker usage" : "") +
            ". ≈ indicates estimated cost." +
            (unpriced ? " Some usage has no price." : "")
          }
        >
          {tokenText && <span>{tokenText}</span>}
          {amount ? (
            <span className="font-medium text-foreground">
              {amount} {unpriced ? "priced" : "recorded"}
            </span>
          ) : tokenText ? (
            "No price"
          ) : (
            "Usage unavailable"
          )}
        </span>
      </div>
    </div>
  );
}
