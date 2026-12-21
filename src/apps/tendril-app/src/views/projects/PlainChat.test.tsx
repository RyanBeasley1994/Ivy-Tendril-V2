import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import type { ProjectSummary } from "../../types/api";

const api = vi.hoisted(() => ({
  session: (id: string) => ({ id, title: id, agentId: "claude", modelId: "default", createdAt: "2026-12-21T00:00:00Z", updatedAt: "2026-12-21T00:00:00Z", messages: [], totalMessages: 0 }),
}));
vi.mock("../../api/bridge", () => ({
  bridge: {
    getConfig: async () => ({}),
    getProjectManager: async () => ({ id: "manager-shop" }),
    listManagerTabs: async () => [{ id: "ab12", title: "Chat", sessionId: "manager-shop--tab-ab12", createdAt: "2026-12-21T00:00:00Z", plain: true }],
    openManagerTab: vi.fn(),
    updateManagerTab: vi.fn(),
  },
}));
vi.mock("../../api/agentsApi", () => ({ agentsApi: { listAgents: async () => [] } }));
vi.mock("../../api/chatApi", async (original) => ({
  ...(await original<object>()),
  onChatEvent: vi.fn(async () => () => {}),
  chatApi: {
    listSessions: vi.fn(async () => { await new Promise((r) => setTimeout(r, 120)); return [api.session("0d1f-latest-chat"), api.session("manager-shop"), api.session("manager-shop--tab-ab12")]; }),
    getSession: vi.fn(async (id: string) => api.session(id)),
    getQueue: vi.fn(async () => []),
    getGenerating: vi.fn(async () => []),
    generatingSessions: vi.fn(async () => []),
    deleteSession: vi.fn(async () => {}),
  },
}));
vi.mock("./Workspace", () => ({ usePreview: () => {}, PreviewPane: () => <div>Loading</div> }));
vi.mock("./ProjectsHomeView", () => ({ useMissions: () => [] }));

import { ManagerChat } from "./ProjectView";
import { rememberTab } from "./managerChat";
import { bridge } from "../../api/bridge";

test("a plain chat with no messages opens without an error and shows the hand-over bar", async () => {
  rememberTab("Shop", "ab12");
  render(<ManagerChat project={{ name: "Shop" } as ProjectSummary} onOpenPlan={() => {}} activity={null} />);
  await waitFor(() => expect(screen.queryByTestId("plain-handoff")).not.toBeNull(), { timeout: 4000 });
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a chat that will not open can still be closed from the menu", async () => {
  rememberTab("Shop", "ab12");
  vi.mocked(bridge.updateManagerTab).mockResolvedValue({ id: "ab12", title: "Chat", sessionId: "manager-shop--tab-ab12", createdAt: "2026-12-21T00:00:00Z", closedAt: "2026-12-21T01:00:00Z", plain: true });
  render(<ManagerChat project={{ name: "Shop" } as ProjectSummary} onOpenPlan={() => {}} activity={null} />);
  await screen.findByTestId("plain-handoff");
  fireEvent.keyDown(screen.getByText("Chat").closest("button")!, { key: "Enter" });
  fireEvent.click(await screen.findByLabelText("Close Chat"));
  await waitFor(() => expect(bridge.updateManagerTab).toHaveBeenCalledWith("Shop", "ab12", "close"));
});
