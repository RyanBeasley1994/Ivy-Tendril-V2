import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import type { Job, Mission } from "../../types/api";
import type { ManagerTask } from "../../types/projectAssets";
import { projectStatus } from "../../utils/projectStatus";
import { projectUsage } from "../../utils/projectUsage";
import { ProjectSummaryStrip } from "./ProjectSummaryStrip";
import { taskStages } from "./TaskProgress";

test("a task without a mission has its own progress and unpriced usage", () => {
  const task = {
    title: "Login",
    todos: [
      { title: "Trace login", done: true },
      { title: "Test login", done: false },
    ],
  } as ManagerTask;
  render(
    <ProjectSummaryStrip
      status={projectStatus("Demo", [], [], true)}
      tasks={[task]}
      usage={{ cost: 0, tokens: 420, estimated: false, unpriced: true }}
    />,
  );
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
  screen.getByText("Test login");
  screen.getByText("420 tokens");
  expect(screen.queryByText(/\$0.00/)).toBeNull();
  expect(taskStages({ ...task, finishedAt: "now", stopped: "timeout" })[1].state).toBe("Pending");
});

test("manager usage and independent jobs add to missions without billing settled jobs twice", () => {
  const totals = projectUsage(
    [{ cost: 2, jobs: [{ jobId: "a" }] }] as Mission[],
    [
      { id: "a", cost: 2 },
      { id: "b", cost: 1 },
    ] as Job[],
    { cost: 0.25, tokens: 800, estimated: true, unpriced: false },
  );
  expect(totals.amount).toBe("≈$3.25");
});

test("a scheduled check is distinct from an active manager or idle", () => {
  const status = projectStatus("Shop", [], [], false, {
    working: false,
    updatedAt: null,
    nextWakeAt: "2026-12-17T00:11:00Z",
  });
  expect(status.busy).toBe(false);
  expect(status.headline).toContain("Next check");
  const active = projectStatus("Shop", [], [], false, {
    working: false,
    updatedAt: null,
    otherChats: 1,
  });
  expect(active.busy).toBe(true);
  expect(active.managerWorking).toBe(false);
});
