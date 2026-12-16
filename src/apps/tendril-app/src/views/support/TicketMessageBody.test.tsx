import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { TicketMessageBody } from "./TicketMessageBody";
import { supportApi } from "../../api/support";

vi.mock("../../api/support", () => ({
  supportApi: { editMessage: vi.fn(), deleteMessage: vi.fn() },
}));
const message = {
  id: "msg",
  authorName: "Operator",
  authorType: "SUPPORT",
  canManage: true,
  content: "Original",
  isInternal: false,
  createdAt: "",
};
const act = async (run: () => Promise<unknown>) => {
  await run();
};
test("only authorized messages have controls", () => {
  const { rerender } = render(
    <TicketMessageBody message={{ ...message, canManage: false }} ticketId="t" act={act} />,
  );
  expect(screen.queryByRole("button")).toBeNull();
  rerender(
    <TicketMessageBody message={{ ...message, authorType: "PARTNER" }} ticketId="t" act={act} />,
  );
  expect(screen.queryByRole("button")).toBeNull();
});
test("edit validates input and preserves the draft after failure", async () => {
  vi.mocked(supportApi.editMessage)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({});
  render(<TicketMessageBody message={message} ticketId="t" act={act} />);
  fireEvent.click(screen.getByText("Edit"));
  const field = screen.getByRole("textbox");
  const save = screen.getByText("Save changes");
  expect(save).toBeDisabled();
  fireEvent.change(field, { target: { value: "  " } });
  expect(save).toBeDisabled();
  fireEvent.change(field, { target: { value: "Updated" } });
  fireEvent.click(save);
  await waitFor(() => expect(save).toBeEnabled());
  expect(field).toHaveValue("Updated");
  fireEvent.click(save);
  await screen.findByText("Edit");
  expect(supportApi.editMessage).toHaveBeenCalledWith("t", "msg", "Updated");
});
test("deletion requires explicit confirmation", async () => {
  render(<TicketMessageBody message={message} ticketId="t" act={act} />);
  fireEvent.click(screen.getByText("Delete"));
  fireEvent.click(screen.getByText("Cancel"));
  expect(supportApi.deleteMessage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Delete"));
  fireEvent.click(screen.getByText("Confirm delete"));
  await waitFor(() => expect(supportApi.deleteMessage).toHaveBeenCalledExactlyOnceWith("t", "msg"));
});
