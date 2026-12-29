import { render, screen, fireEvent } from "@testing-library/react";
import { expect, test, vi } from "vitest";

vi.mock("../../api/support", () => ({ supportApi: { warmInbox: vi.fn() } }));
const toggle = vi.fn();
vi.mock("@ivy-interactive/components/tendril", () => ({ useShell: () => ({ collapsed: false, toggle }) }));

import { ShellRail } from "./ShellRail";

test("the rail goes to each place, shows the unread support count and folds the list", () => {
  const go = vi.fn();
  render(<ShellRail activeNav="project-Shop" supportUnread={3} supportLabel="Support" insightsLabel="Insights" onSelectNav={go} footer={<span>settings</span>} />);
  expect(screen.getByTestId("rail-projects").getAttribute("aria-current")).toBe("page");
  expect(screen.getByTestId("rail-support").textContent).toContain("3");
  fireEvent.click(screen.getByTestId("rail-security"));
  expect(go).toHaveBeenCalledWith("security");
  fireEvent.click(screen.getByTestId("rail-global-chat"));
  expect(go).toHaveBeenCalledWith("global-chat");
  fireEvent.click(screen.getByTestId("rail-fold"));
  expect(toggle).toHaveBeenCalled();
  expect(screen.getByText("settings")).toBeTruthy();
});
