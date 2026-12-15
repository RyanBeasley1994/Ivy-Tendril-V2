import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { ManagerReply } from "./ManagerReply";
import { parseTurnStream } from "./TurnActivity";

const renderText = (text: string) => <div>{text}</div>;
test("only a finished suggestion drafts the visible request on click", () => {
  const draft = vi.fn();
  const props = {
    draft,
    content: "Ready.\nNext actions:\n- Show the changes\n- Check mobile",
    turn: null,
    renderText,
  };
  const { rerender } = render(<ManagerReply {...props} live />);
  expect(screen.queryByRole("button")).toBeNull();
  rerender(<ManagerReply {...props} live={false} />);
  expect(draft).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Check mobile" }));
  expect(draft).toHaveBeenCalledWith("Check mobile");
});

test("a live tool replaces the thinking label and a question gets its own card", () => {
  const turn = parseTurnStream(
    '{"kind":"tool_call","tool_name":"Read","tool_use_id":"r","input":{}}',
  );
  const props = { draft: vi.fn(), content: "", turn, renderText };
  const { rerender } = render(<ManagerReply {...props} live />);
  expect(screen.getByRole("status")).toHaveTextContent("Reading");
  const content = "```questions\nquestions:\n  - id: scope\n    title: Choose scope\n```";
  rerender(<ManagerReply {...props} content={content} live={false} />);
  expect(screen.getByRole("region", { name: "Manager question" })).toHaveTextContent(
    "Choose scope",
  );
});
