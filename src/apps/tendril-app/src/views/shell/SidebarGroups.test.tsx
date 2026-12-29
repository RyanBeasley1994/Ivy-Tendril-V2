import { render, screen, fireEvent } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { SidebarGroups } from "./SidebarGroups";
import type { ProjectSummary } from "../../types/api";

vi.mock("../../api/bridge", () => ({
  bridge: {
    loadUiState: async () =>
      JSON.stringify({
        groups: [{ id: "one", name: "Clients", projects: ["Atlas", "Atlas"], collapsed: true }],
      }),
    saveUiState: vi.fn(async () => {}),
  },
}));
vi.mock("../projects/ProjectsHomeView", () => ({ useMissions: () => [] }));
vi.mock("../../state/managerActivity", () => ({
  useManagerActivity: () => ({ Atlas: { working: true }, Shop: { asked: true, needsYou: 1 } }),
}));
const projects = ["Atlas", "Shop"].map((name) => ({
  name,
  repos: [],
  verifications: [],
})) as ProjectSummary[];
test("the compact sidebar keeps saved project groups without a search field", async () => {
  const open = vi.fn();
  render(<SidebarGroups projects={projects} jobs={[]} activeProject={null} onOpenProject={open} />);
  const clients = await screen.findByText("Clients");
  expect(screen.queryByLabelText("Find a project")).toBeNull();
  expect(screen.queryByText("Atlas")).toBeNull();
  fireEvent.click(clients);
  fireEvent.click(screen.getByText("Atlas"));
  expect(open).toHaveBeenCalledWith("Atlas");
});
test("focus filter surfaces questions even in collapsed groups", async () => {
  render(
    <SidebarGroups projects={projects} jobs={[]} activeProject={null} onOpenProject={vi.fn()} />,
  );
  fireEvent.keyDown(await screen.findByLabelText("Filter projects"), { key: "Enter" });
  fireEvent.click(await screen.findByText("Needs you"));
  expect(await screen.findByText("Shop")).toBeVisible();
  expect(screen.queryByText("Atlas")).toBeNull();
});

test("global chat and the overview stay accessible above filtered projects", async () => {
  const navigate = vi.fn();
  render(<SidebarGroups projects={projects} jobs={[]} activeProject="Shop" onOpenProject={vi.fn()} onNavigate={navigate} />);
  fireEvent.keyDown(await screen.findByLabelText("Filter projects"), { key: "Enter" });
  fireEvent.click(await screen.findByText("Needs you"));
  fireEvent.click(screen.getByRole("button", {name:"Global chat"}));
  expect(navigate).toHaveBeenCalledWith("global-chat");
});

test("the All and Unread tabs switch what the list shows", async () => {
  render(<SidebarGroups projects={projects} jobs={[]} activeProject={null} onOpenProject={vi.fn()} />);
  const all = await screen.findByTestId("sidebar-tab-all");
  expect(all.getAttribute("aria-selected")).toBe("true");
  fireEvent.click(screen.getByTestId("sidebar-tab-unread"));
  expect(screen.getByTestId("sidebar-tab-unread").getAttribute("aria-selected")).toBe("true");
  expect(screen.getByTestId("sidebar-tab-all").getAttribute("aria-selected")).toBe("false");
  fireEvent.click(screen.getByTestId("sidebar-tab-all"));
  expect(screen.getByTestId("sidebar-tab-all").getAttribute("aria-selected")).toBe("true");
});
