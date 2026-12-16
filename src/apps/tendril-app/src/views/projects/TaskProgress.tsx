import React from "react";
import type { Job } from "../../types/api";
import type { ManagerTask } from "../../types/projectAssets";
import { cn } from "@ivy-interactive/components/ui";

type Stage = { title: string; state: string };
export function taskStages(task: ManagerTask): Stage[] {
  const todos = task.todos ?? [];
  const current = todos.findIndex((t) => !t.done);
  if (todos.length)
    return todos.map((t, i) => ({
      title: t.title,
      state: t.done
        ? "Passed"
        : !task.finishedAt && !task.stopped && i === current
          ? "Executing"
          : "Pending",
    }));
  // Older servers only expose the worker lifecycle, not a checklist.
  return [
    { title: "Checkout ready", state: "Passed" },
    {
      title: task.title,
      state: task.stopped ? "Stopped" : task.finishedAt ? "Passed" : "Executing",
    },
    { title: "Worker finished", state: task.finishedAt && !task.stopped ? "Passed" : "Pending" },
  ];
}

export function jobStages(job: Job): Stage[] {
  const started = !!job.startedAt || job.status === "Running";
  return [
    { title: "Queued", state: started ? "Passed" : "Executing" },
    { title: job.statusMessage || job.type, state: started ? "Executing" : "Pending" },
    { title: "Finish", state: "Pending" },
  ];
}

export function StagePath({ stages, label = "settled" }: { stages: Stage[]; label?: string }) {
  if (!stages.length) return null;
  const done = stages.filter((s) => s.state === "Passed" || s.state === "Skipped").length;
  return (
    <span className="mt-1.5 flex items-center gap-2">
      <span className="flex min-w-0 max-w-56 flex-1 items-center" aria-hidden="true">
        {stages.map((s, i) => (
          <React.Fragment key={i}>
            {i > 0 && (
              <span
                className={cn(
                  "h-px flex-1",
                  stages[i - 1].state === "Passed" ? "bg-success/60" : "bg-border",
                )}
              />
            )}
            <span
              title={s.title + " · " + s.state}
              className={cn(
                "size-2 min-w-0 rounded-full border",
                s.state === "Passed"
                  ? "border-success bg-success"
                  : s.state === "Pending" || s.state === "Skipped"
                    ? "border-muted-foreground/60"
                    : s.state === "Stopped" || s.state === "Failed"
                      ? "border-destructive bg-destructive/30"
                      : "border-primary bg-primary/30 ring-2 ring-primary/15",
              )}
            />
          </React.Fragment>
        ))}
      </span>
      <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
        {done}/{stages.length} {label}
      </span>
    </span>
  );
}

export function TaskPath({ task }: { task: ManagerTask }) {
  return <StagePath stages={taskStages(task)} label={task.todos?.length ? "to-dos" : "stages"} />;
}

export function TaskChecklist({ task }: { task: ManagerTask }) {
  const stages = taskStages(task);
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <TaskPath task={task} />
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {stages.map((step, i) => (
          <li key={i} className="flex items-baseline gap-2 break-words text-[12px]">
            <span
              aria-hidden="true"
              className={cn(
                "w-3 shrink-0 text-center",
                step.state === "Passed"
                  ? "text-success"
                  : step.state === "Executing"
                    ? "text-primary"
                    : "text-muted-foreground",
              )}
            >
              {step.state === "Passed" ? "✓" : step.state === "Executing" ? "●" : "○"}
            </span>
            <span className={cn("min-w-0", step.state !== "Executing" && "text-muted-foreground")}>
              <span className="sr-only">{step.state} </span>
              {step.title}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
