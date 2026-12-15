import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { ManagerMap } from "./ManagerMap";
import { projectStatus } from "../../utils/projectStatus";
import type { Job, Mission } from "../../types/api";
import { bridge } from "../../api/bridge";

test("links active work once and shows what needs attention", () => {
  const missions = [
    {
      project: "P",
      id: "1",
      state: "Running",
      title: "Login",
      currentJob: { jobId: "j", step: "Execute", agent: "Worker A" },
      milestones: [
        {
          id: "M1",
          state: "Executing",
          title: "Form",
          tasks: [{ title: "Check validation", done: false }],
        },
      ],
    },
    {
      project: "P",
      id: "2",
      state: "Paused",
      title: "Search",
      pauseReason: "Budget reached",
      milestones: [],
    },
  ] as Mission[];
  const jobs = [{ id: "j", project: "P", status: "Running", type: "ExecutePlan" }] as Job[];
  const open = vi.fn();
  render(
    <ManagerMap
      project="P"
      status={projectStatus("P", missions, jobs)}
      tasks={[]}
      onMission={open}
      onJob={vi.fn()}
    />,
  );
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(screen.getAllByRole("listitem")[0]).toHaveTextContent("Budget reached");
  fireEvent.click(screen.getByText(/Check validation/));
  expect(open).toHaveBeenCalledWith("1");
  fireEvent.click(screen.getByText("Project activity"));
  expect(screen.queryByRole("list")).toBeNull();
});

test("screenshots load only when requested and open in the full viewer", async () => {
  const show = vi.fn(function (this: HTMLDialogElement) {
    this.open = true;
  });
  const get = vi.spyOn(bridge, "getProjectEvidence").mockResolvedValue({
    groups: [
      {
        title: "Checkout",
        planFolder: "task-12345678",
        milestoneId: null,
        items: [
          {
            kind: "image",
            path: "/tmp/test.png",
            file: "test.png",
            caption: "Order placed",
            step: "Submit",
          },
        ],
      },
    ],
  });
  vi.spyOn(bridge, "getLocalFilePreview").mockResolvedValue("data:image/png;base64,AA==");
  try {
    render(
      <ManagerMap
        project="Shop"
        status={projectStatus("Shop", [], [])}
        tasks={[]}
        onMission={vi.fn()}
        onJob={vi.fn()}
      />,
    );
    const dialog = screen.getByRole("dialog", { hidden: true });
    Object.defineProperty(dialog, "showModal", { value: show });
    expect(get).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Screenshots"));
    expect(show).toHaveBeenCalled();
    fireEvent.click(await screen.findByText("Order placed"));
    expect(get).toHaveBeenCalledWith("Shop");
    expect(screen.getByRole("dialog", { name: "Evidence" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Evidence" })).toBeNull();
  } finally {
    vi.restoreAllMocks();
  }
});
