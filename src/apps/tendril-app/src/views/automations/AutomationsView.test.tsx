import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { AutomationsView, type AutomationsApi } from "./AutomationsView";
import { describeCron, toCron, DEFAULT_WHEN } from "./cron";

const projects = [
  { name: "Shop", repos: ["/workspace/shop"], verifications: [] },
  { name: "Blog", repos: ["/workspace/blog"], verifications: [] },
];

const existing = {
  id: "abc-1", project: "Shop", dueAt: "2026-12-30T09:00:00Z", note: "Check the open pull requests.", cron: "0 9 * * 1-5", utcOffsetMinutes: 0,
};

function makeApi() {
  return {
    list: vi.fn(async (project: string) => (project === "Shop" ? [existing] : [])),
    tabs: vi.fn(async (project: string) =>
      project === "Shop" ? [{ id: "t1", title: "Releases", sessionId: "shop-tab-t1", createdAt: "2026-12-01T00:00:00Z" }] : [],
    ),
    add: vi.fn(async () => existing),
    remove: vi.fn(async () => {}),
  } satisfies AutomationsApi;
}

test("lists what is scheduled across projects, in words", async () => {
  render(<AutomationsView projects={projects} api={makeApi()} />);
  const row = await screen.findByTestId("automation-row");
  expect(row.textContent).toContain("Shop");
  expect(row.textContent).toContain("Every weekday at 09:00");
  expect(row.textContent).toContain("Check the open pull requests.");
});

test("adds an automation with a cron, a prompt and a chosen tab", async () => {
  const api = makeApi();
  render(<AutomationsView projects={projects} api={api} />);
  await screen.findByTestId("automation-row");
  expect((screen.getByTestId("auto-add") as HTMLButtonElement).disabled).toBe(true);

  await waitFor(() => expect(screen.getByText("Tab: Releases")).toBeTruthy());
  fireEvent.change(screen.getByTestId("auto-target"), { target: { value: "shop-tab-t1" } });
  fireEvent.change(screen.getByTestId("auto-note"), { target: { value: "Summarise yesterday's deploys." } });
  fireEvent.change(screen.getByTestId("auto-frequency"), { target: { value: "weekly" } });
  fireEvent.change(screen.getByTestId("auto-weekday"), { target: { value: "5" } });
  fireEvent.change(screen.getByTestId("auto-time"), { target: { value: "16:30" } });
  expect(screen.getByTestId("auto-preview").textContent).toContain("Every Friday at 16:30");

  fireEvent.click(screen.getByTestId("auto-add"));
  await waitFor(() => expect(api.add).toHaveBeenCalledTimes(1));
  const [project, input] = api.add.mock.calls[0] as unknown as [string, { cron: string; note: string; session: string | null; utcOffsetMinutes: number }];
  expect(project).toBe("Shop");
  expect(input.cron).toBe("30 16 * * 5");
  expect(input.note).toBe("Summarise yesterday's deploys.");
  expect(input.session).toBe("shop-tab-t1");
  expect(input.utcOffsetMinutes).toBe(-new Date().getTimezoneOffset());
});

test("a custom cron must have five fields, and the server's refusal is shown", async () => {
  const api = makeApi();
  api.add.mockRejectedValueOnce(new Error("that runs every 5 minutes; the shortest allowed interval is 10"));
  render(<AutomationsView projects={projects} api={api} />);
  await screen.findByTestId("automation-row");
  fireEvent.change(screen.getByTestId("auto-note"), { target: { value: "Ping." } });
  fireEvent.change(screen.getByTestId("auto-frequency"), { target: { value: "custom" } });
  fireEvent.change(screen.getByTestId("auto-custom"), { target: { value: "*/5 *" } });
  expect((screen.getByTestId("auto-add") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByTestId("auto-custom"), { target: { value: "*/5 * * * *" } });
  fireEvent.click(screen.getByTestId("auto-add"));
  await waitFor(() => expect(screen.getByTestId("auto-form-error").textContent).toContain("shortest allowed interval"));
});

test("deleting asks first, then removes the schedule", async () => {
  const api = makeApi();
  render(<AutomationsView projects={projects} api={api} />);
  fireEvent.click(await screen.findByTestId("automation-delete"));
  expect(api.remove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("automation-confirm-delete"));
  await waitFor(() => expect(api.remove).toHaveBeenCalledWith("Shop", "abc-1"));
});

test("cron text for the form's choices", () => {
  expect(toCron(DEFAULT_WHEN)).toBe("0 9 * * *");
  expect(toCron({ ...DEFAULT_WHEN, frequency: "hourly", minute: 15 })).toBe("15 * * * *");
  expect(toCron({ ...DEFAULT_WHEN, frequency: "monthly", day: 1, time: "03:05" })).toBe("5 3 1 * *");
  expect(describeCron("5 3 1 * *")).toBe("On day 1 of every month at 03:05");
  expect(describeCron("15 * * * *")).toBe("Every hour, at 15 past");
  expect(describeCron("0 9,17 * * *")).toBe("Cron 0 9,17 * * *");
});
