import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import type { Mission } from "../../types/api";
import { missionHold } from "../../utils/missionHold";
import { setProjectIntent, takeProjectIntent } from "../../state/projectIntent";
import { MissionHold } from "./MissionHold";

vi.mock("../../state/chatStore", () => ({ chatStore: { composerDraft: () => "" } }));

const example = {
  id: "00045", title: "Staging provider", project: "Demo", state: "Paused",
  pauseReason: "Operator Q2 intentional hold at M10.1: awaiting explicit approval of db5ff78 and private staging setup. Resume with tendril mission resume 00045 plus a readiness confirmation message.",
  messages: [{ id: "Q2", text: "Review setup", reply: "See Verification/Checks.md" }],
  milestones: [{ id: "M10", plan: "00513-Staging", tasks: [{ id: "M10.1", title: "Check private setup" }] }],
} as Mission;

test("a hold links to its plan and drafts a question only for its project", () => {
  const plan = vi.fn();
  render(<MissionHold mission={example} onPlan={plan} onDraft={draft=>setProjectIntent({project: example.project,draft})}/>);
  screen.getByText("Check private setup");
  screen.getByText(/Verification\/Checks.md/, {selector:"p.text-muted-foreground"});
  expect(screen.queryByRole("button", {name:"Resume"})).toBeNull();
  fireEvent.click(screen.getByText("Open plan 00513"));
  expect(plan).toHaveBeenCalledWith("00513");
  fireEvent.click(screen.getByText("Draft a question"));
  expect(takeProjectIntent("Other")).toBeNull();
  const draft = takeProjectIntent("Demo")?.draft;
  expect(draft).toContain("Keep mission 00045 paused");
  expect(draft).toContain("db5ff78");
  expect(draft).toContain("This is not approval");
  expect(takeProjectIntent("Demo")).toBeNull();
});

test("ordinary pauses and resumed missions do not request approval", () => {
  expect(missionHold({...example, pauseReason:"Provider timed out"})).toBeNull();
  expect(missionHold({...example, state:"Running"})).toBeNull();
});
