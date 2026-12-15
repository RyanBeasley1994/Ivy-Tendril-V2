import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { test, expect, vi } from "vitest";
import { Chief } from "./Chief";
import { difference } from "./Compare";
import { bridge } from "../../api/bridge";
import type { ProjectSummary } from "../../types/api";
import { Splitter } from "./Workspace";

vi.mock("../../api/bridge", () => ({
  bridge: { chief: vi.fn(async () => ({ orders: [], limits: {} })) },
}));
vi.mock("../../state/managerUnread", () => ({ useManagerUnread: () => new Set<string>() }));
vi.mock("../../state/chatStore", () => ({ chatStore: {} }));

test("highlights changed pixels without marking tiny colour differences", () => {
  const before = new Uint8ClampedArray([0, 0, 0, 255, 40, 40, 40, 255]);
  const after = new Uint8ClampedArray([5, 5, 5, 255, 90, 40, 40, 255]);
  expect(difference(before, after)).toBe(1);
  expect(Array.from(after.subarray(4))).toEqual([255, 65, 115, 255]);
});

test("assignments are explicit and urgent projects are queued first", async () => {
  const projects = [{ name: "Shop" }, { name: "API" }] as ProjectSummary[];
  render(
    <Chief
      projects={projects}
      jobs={[]}
      missions={[]}
      activity={{ API: { updatedAt: null, working: false, asked: true } }}
      open={() => {}}
    />,
  );
  expect(bridge.chief).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Chief of Staff"));
  fireEvent.click(screen.getByText("Select available"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Review checks" } });
  const button = screen.getByText("Assign to 2 managers");
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await waitFor(() =>
    expect(bridge.chief).toHaveBeenCalledWith({
      action: "dispatch",
      projects: ["API", "Shop"],
      instruction: "Review checks",
    }),
  );
});

test("workspace supports keyboard resizing and reset", () => {
  const resize = vi.fn();
  render(<Splitter width={44} resize={resize} />);
  const bar = screen.getByRole("separator");
  fireEvent.keyDown(bar, { key: "ArrowRight" });
  expect(resize).toHaveBeenCalledWith(46);
  fireEvent.doubleClick(bar);
  expect(resize).toHaveBeenCalledWith(50);
});
