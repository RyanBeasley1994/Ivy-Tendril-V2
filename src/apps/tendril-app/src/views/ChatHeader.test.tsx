import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { ChatHeader } from "./ChatHeader";

vi.mock("../state/chatLauncher", () => ({ useChatMode: () => "chat" }));
vi.mock("../i18n", async (original) => ({ ...await original<object>(), useTranslation: () => ({ t: (key: string) => key }) }));

test("the chat menu supports keyboard navigation and leaves focus in rename", async () => {
  const create = vi.fn();
  const rename = vi.fn();
  render(<ChatHeader title="Inbox" editable onNewChat={create} onRename={rename} />);
  fireEvent.click(screen.getByTestId("new-chat-default"));
  expect(create).toHaveBeenCalledWith();
  const menu = screen.getByRole("button", { name: "chatHeader.optionsLabel" });
  fireEvent.keyDown(menu, { key: "Enter" });
  const alternate = await screen.findByTestId("new-chat-override");
  expect(alternate).toHaveAttribute("data-mode", "terminal");
  alternate.focus();
  fireEvent.keyDown(alternate, { key: "ArrowDown" });
  const edit = screen.getByText("chatHeader.editName");
  await waitFor(() => expect(edit).toHaveFocus());
  fireEvent.keyDown(edit, { key: "Enter" });
  const field = await screen.findByTestId("chat-title-input");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(field).toHaveFocus();
  fireEvent.change(field, { target: { value: "Notes" } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(rename).toHaveBeenCalledWith("Notes");
});
