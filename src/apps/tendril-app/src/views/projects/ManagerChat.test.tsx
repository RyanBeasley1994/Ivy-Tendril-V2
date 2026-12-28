import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import type { ProjectSummary } from "../../types/api";
import { ManagerChat } from "./ProjectView";
import { rememberedTab, rememberTab } from "./managerChat";

const mock = vi.hoisted(() => ({
  active: "",
  main: vi.fn(async () => ({ id: "manager-main" })),
  tab: { id: "other", title: "Other", sessionId: "manager-other" },
  select: vi.fn(),
  create: vi.fn(),
}));
vi.mock("../../api/bridge", () => ({
  bridge: { getProjectManager: mock.main, listManagerTabs: async () => [mock.tab], openManagerTab: mock.create },
}));
vi.mock("../../state/chatStore", () => ({
  chatStore: {
    subscribe: () => () => {},
    isSessionGenerating: () => false,
    init: async () => {},
    connect: async () => {},
    fetchSessions: async () => [],
    hasOpened: () => false,
    selectSession: mock.select,
    getState: () => ({ activeSessionId: mock.active, activeSession: { id: mock.active } }),
  },
}));
vi.mock("../ChatView", () => ({ ChatView: () => <div>Chat {mock.active}</div> }));
vi.mock("./Workspace", () => ({ usePreview: () => {}, PreviewPane: () => <div>Loading</div> }));
vi.mock("./ProjectsHomeView", () => ({ useMissions: () => [] }));

function openProject(name: string) {
  mock.active = "";
  mock.select.mockImplementation(async (id: string) => {
    if (id === "manager-other") throw new Error("Unavailable conversation");
    mock.active = id;
  });
  return render(<ManagerChat project={{ name } as ProjectSummary} onOpenPlan={() => {}} activity={null} />);
}

test("recovers a broken remembered conversation and keeps the menu accessible", async () => {
  rememberTab("Recovery", "other");
  openProject("Recovery");
  expect(await screen.findByText("Chat manager-main")).toBeVisible();
  expect(screen.getByRole("alert")).toHaveTextContent("Unavailable conversation");
  expect(rememberedTab("Recovery")).toBe("main");
  fireEvent.click(screen.getByLabelText("Dismiss manager error"));
  expect(screen.getByText("Main conversation")).toBeVisible();
});

test("the initial manager request can be retried in place", async () => {
  mock.main.mockRejectedValueOnce(new Error("Offline"));
  openProject("Retry");
  fireEvent.click(await screen.findByText("Retry main conversation"));
  await waitFor(() => expect(screen.getByText("Chat manager-main")).toBeVisible());
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a rejected new conversation leaves the existing manager usable", async () => {
  mock.create.mockRejectedValueOnce(new Error("Creation failed"));
  openProject("Create");
  await screen.findByText("Chat manager-main");
  const trigger = screen.getByText("Main conversation").closest("button")!;
  fireEvent.keyDown(trigger, { key: "Enter" });
  fireEvent.click(await screen.findByTestId("manager-tab-new"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Creation failed");
  expect(screen.getByText("Chat manager-main")).toBeVisible();
  expect(rememberedTab("Create")).toBe("main");
});

test("a new manager opens and the conversation menu returns to the original", async () => {
  mock.create.mockResolvedValueOnce({ id: "new", title: "Manager 3", sessionId: "manager-new" });
  openProject("Switch");
  await screen.findByText("Chat manager-main");
  const menu = (title: string) =>
    fireEvent.keyDown(screen.getByText(title).closest("button")!, { key: "Enter" });
  menu("Main conversation");
  fireEvent.click(await screen.findByTestId("manager-tab-new"));
  expect(await screen.findByText("Chat manager-new")).toBeVisible();
  expect(rememberedTab("Switch")).toBe("new");
  menu("Manager 3");
  fireEvent.click(await screen.findByTestId("manager-tab-main"));
  expect(await screen.findByText("Chat manager-main")).toBeVisible();
  expect(rememberedTab("Switch")).toBe("main");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("the manager's tasks are chips in the chat that open their thread", async () => {
  mock.active = "";
  const open = vi.fn();
  const task = { id: "t1", project: "Chips", title: "Fix login", sessionId: "worker-1", createdAt: "2026-01-01T00:00:00Z", needsInput: true } as never;
  render(<ManagerChat project={{ name: "Chips" } as ProjectSummary} onOpenPlan={() => {}} activity={null} tasks={[task]} onWorker={open} />);
  fireEvent.click(await screen.findByTestId("task-chip-t1"));
  expect(open).toHaveBeenCalledWith("worker-1");
  expect(screen.getByTestId("task-chip-t1")).toHaveTextContent("needs input");
});
