import { fireEvent, render, screen } from "@testing-library/react";
import { test, vi, expect } from "vitest";
import { GlobalManager } from "./GlobalManager";

const mock = vi.hoisted(() => ({
  session: "manager-_global",
  open: vi.fn(),
  back: vi.fn(),
  select: vi.fn(async (_:string) => {}),
  project: vi.fn(),
}));
vi.mock("../../api/bridge", () => ({
  bridge: {
    globalManager: mock.open,
    chief: async () => ({orders:[{id:"1",project:"Shop",state:"queued",instruction:"Review checkout"}]}),
  },
}));
vi.mock("../../state/chatStore", () => ({
  chatStore: {
    subscribe: () => () => {},
    init: async () => {},
    selectSession: mock.select,
    getState: () => ({activeSessionId:mock.session,activeSession:{id:mock.session}}),
  },
}));
vi.mock("../ChatView", () => ({ ChatView: () => <div>Global conversation</div> }));

test("a server upgrade error keeps navigation available and retry opens one global chat", async () => {
  mock.open.mockRejectedValueOnce(new Error("Unsupported")).mockResolvedValueOnce({id:mock.session});
  render(<GlobalManager count={2} back={mock.back} openProject={mock.project}/>);
  expect(await screen.findByRole("alert")).toHaveTextContent("Unsupported");
  expect(mock.select).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Retry"));
  expect(await screen.findByText("Global conversation")).toBeVisible();
  expect(mock.select).toHaveBeenCalledExactlyOnceWith(mock.session);
  fireEvent.click(await screen.findByText(/Recent assignments/));
  fireEvent.click(screen.getByText("Review checkout"));
  expect(mock.project).toHaveBeenCalledWith("Shop");
  fireEvent.click(screen.getByLabelText("Back to projects"));
  expect(mock.back).toHaveBeenCalledOnce();
});
