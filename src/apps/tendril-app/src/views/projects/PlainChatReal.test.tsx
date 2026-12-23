import { render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import type { ProjectSummary } from "../../types/api";

// Exactly what a real daemon sent for an empty plain chat (captured from the route test).
const SESSION = { id: "manager-shop--tab-5c93454f", title: "Chat · Shop · Chat", createdAt: "2026-12-21T20:09:43.253034Z", updatedAt: "2026-12-21T20:09:43.253034Z", agentId: "claude", modelId: "default", messages: [], spawnedJobIds: [] };
const MAIN = { ...SESSION, id: "manager-shop", title: "Manager · Shop", messages: [{ id: "b", role: "system", content: "# You are the Factory Manager", timestamp: "2026-12-21T20:00:00Z" }] };

vi.mock("../../api/bridge", () => ({
  bridge: {
    getConfig: async () => ({}),
    getProjectManager: async () => ({ id: "manager-shop" }),
    listManagerTabs: async () => [{ id: "5c93454f", title: "Chat", sessionId: SESSION.id, createdAt: SESSION.createdAt, plain: true }],
    openManagerTab: vi.fn(),
    updateManagerTab: vi.fn(),
  },
}));
vi.mock("../../api/agentsApi", () => ({ agentsApi: { listAgents: async () => [] } }));
vi.mock("./Workspace", () => ({ usePreview: () => {}, PreviewPane: () => <div>Loading</div> }));
vi.mock("./ProjectsHomeView", () => ({ useMissions: () => [] }));

const calls: string[] = [];
vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  calls.push(url);
  const path = url.replace(/^https?:\/\/[^/]+/, "");
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
  if (path.startsWith("/api/chat/sessions?")) return json([MAIN, SESSION]);
  if (path.startsWith(`/api/chat/sessions/${SESSION.id}/queue`) || path.endsWith("/queue")) return json([]);
  if (path.startsWith(`/api/chat/sessions/${SESSION.id}`)) return json(SESSION);
  if (path.startsWith("/api/chat/sessions/manager-shop")) return json(MAIN);
  if (path.startsWith("/api/chat/generating")) return json({ sessions: [] });
  return json({});
}));

import { ManagerChat } from "./ProjectView";
import { rememberTab } from "./managerChat";

test("with the real chat client and a real daemon's answers, a plain chat opens", async () => {
  rememberTab("Shop", "5c93454f");
  render(<ManagerChat project={{ name: "Shop" } as ProjectSummary} onOpenPlan={() => {}} activity={null} />);
  await new Promise((r) => setTimeout(r, 1500));
  const alert = screen.queryByRole("alert")?.textContent ?? null;
  expect({ alert, bar: !!screen.queryByTestId("plain-handoff"), calls: calls.filter((c) => c.includes("tab-5c93454f")) }).toEqual({ alert: null, bar: true, calls: expect.anything() });
});
