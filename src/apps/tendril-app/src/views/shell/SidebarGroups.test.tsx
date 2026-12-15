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
    saveUiState: vi.fn(),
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
test("search reaches collapsed groups, selects a single match, and preserves the saved layout", async () => {
  const open = vi.fn();
  render(<SidebarGroups projects={projects} jobs={[]} activeProject={null} onOpenProject={open} />);
  const input = await screen.findByLabelText("Find a project");
  expect(screen.queryByText("Atlas")).toBeNull();
  fireEvent.change(input, { target: { value: "atl" } });
  expect(screen.getAllByText("Atlas")).toHaveLength(1);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(open).toHaveBeenCalledWith("Atlas");
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByText("Atlas")).toBeNull();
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
  fireEvent.change(await screen.findByLabelText("Find a project"), { target: {value:"missing"} });
  fireEvent.click(screen.getByRole("button", {name:"Global chat"}));
  expect(navigate).toHaveBeenCalledWith("global-chat");
  fireEvent.click(screen.getByRole("button", {name:"Projects"}));
  expect(navigate).toHaveBeenCalledWith("projects");
});
