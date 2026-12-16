import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import type { ChatMessage } from "../../types/chat";
import { ManagerRecovery, recoveryRows } from "./ManagerRecovery";

const msg = (role: ChatMessage["role"], content: string): ChatMessage => ({ id: content, timestamp: "", role, content });
const failed = msg("system", "[System Event] Job 00946 (CreatePlan) for 'CreatePlan' has finished with status: Failed (no plan revision was written). Diagnose the failure and advise on next steps.");

test("the old quiet Tradopay update is visible without claiming recovery", () => {
  const rows = recoveryRows([failed, msg("assistant", "[quiet] Opened PR 6."), msg("user", "other"), msg("assistant", "")], [], true);
  expect(rows[0]).toMatchObject({ phase: "Manager update", update: "Opened PR 6.", live: false });
  const draft = vi.fn();
  render(<ManagerRecovery rows={rows} draft={draft}/>);
  fireEvent.click(screen.getByText("Manager update"));
  screen.getByText("no plan revision was written");
  fireEvent.click(screen.getByText("Draft follow-up"));
  expect(draft).toHaveBeenCalledWith(expect.stringContaining("00946"));
});

test("only an active response to that job indicates live recovery", () => {
  expect(recoveryRows([failed, msg("assistant","")], [], true)[0].live).toBe(true);
  expect(recoveryRows([failed, msg("assistant","")], [], false)[0].phase).toBe("Needs attention");
  expect(recoveryRows([failed, msg("user","Job 00946 · Recovered · fake")], [], true)[0].phase).toBe("Needs attention");
});

test("updates each failed job in a batch by exact ID", () => {
  const batch = msg("system", failed.content+"\n\nAlso, while you were busy:\n"+failed.content.replace("00946","00947").replace("Failed","Timeout"));
  const start = msg("assistant","Job 00946 · Recovering · Worker started\nJob 00947 · Needs attention · Missing access");
  const done = msg("assistant","Job 00946 · Recovered · Verified PR 6");
  expect(recoveryRows([batch,start],[],false)[1].phase).toBe("Recovering");
  expect(recoveryRows([batch,start,done],[],false).map(r=>[r.id,r.phase])).toEqual([["00947","Needs attention"],["00946","Recovered"]]);
  expect(recoveryRows([failed], [{id:"00946",type:"CreatePlan",project:"Demo",status:"Completed"}],false)).toEqual([]);
});

test("dismissal persists for a single manager and never sends a recovery request", () => {
  const draft = vi.fn();
  const rows = recoveryRows([failed], [], false);
  const first = render(<ManagerRecovery sessionId="manager-one" rows={rows} draft={draft}/>);
  fireEvent.click(screen.getByText("Needs attention"));
  fireEvent.click(screen.getByRole("button", {name:"Dismiss job 00946"}));
  expect(first.container).toBeEmptyDOMElement();
  first.unmount();
  const second = render(<ManagerRecovery sessionId="manager-one" rows={rows} draft={draft}/>);
  expect(second.container).toBeEmptyDOMElement();
  second.unmount();
  render(<ManagerRecovery sessionId="manager-two" rows={rows} draft={draft}/>);
  screen.getByText("Needs attention");
  expect(draft).not.toHaveBeenCalled();
  localStorage.removeItem("forge.dismissed-jobs.manager-one");
});
