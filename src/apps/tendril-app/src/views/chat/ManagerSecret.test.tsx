import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ManagerSecret } from "./ManagerSecret";

const send = vi.hoisted(() => vi.fn());
vi.mock("../../api/bridge", () => ({ bridge: { managerPrivateInput: send } }));
afterEach(() => { cleanup(); send.mockReset(); });
const id = "manager-demo";

test("uses a masked single-use field and keeps the instruction separate", async () => {
  send.mockResolvedValue([]);
  const close = vi.fn();
  render(<ManagerSecret id={id} title="Demo" busy={false} close={close} />);
  const secret = await screen.findByLabelText("Secret value") as HTMLInputElement;
  expect(secret.type).toBe("password");
  fireEvent.change(secret, { target: { value: "fake-secret" } });
  fireEvent.change(screen.getByLabelText(/Instruction/), { target: { value: "Check staging" } });
  fireEvent.click(screen.getByText("Use once"));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(send).toHaveBeenLastCalledWith(id, { action: "once", value: "fake-secret", instruction: "Check staging" });
  expect(secret.value).toBe("");
});

test("saved secrets can be selected and removed while a manager is busy", async () => {
  send.mockResolvedValueOnce([]).mockResolvedValueOnce(["Staging"]).mockResolvedValueOnce([]);
  render(<ManagerSecret id={id} title="Demo" busy close={vi.fn()} />);
  fireEvent.change(await screen.findByLabelText("Secret value"), { target: { value: "fake-secret" } });
  fireEvent.click(screen.getByText("Keep for this manager"));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Staging" } });
  fireEvent.click(screen.getByText("Save secret"));
  await screen.findByText("Staging");
  expect(send).toHaveBeenLastCalledWith(id, { action: "save", name: "Staging", value: "fake-secret" });
  expect(screen.queryByLabelText("Secret value")).toBeNull();
  expect((screen.getByText("Use secret") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByLabelText("Remove secret"));
  fireEvent.click(screen.getByText("Remove"));
  await screen.findByLabelText("Secret value");
  expect(send).toHaveBeenLastCalledWith(id, { action: "remove", name: "Staging" });
});
