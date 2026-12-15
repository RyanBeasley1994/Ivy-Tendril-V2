import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { LiveActivity } from "./LiveActivity";
import { parseTurnStream } from "./TurnActivity";

test("shows the current task and recent outcomes without command arguments or tool output", () => {
  const turn = parseTurnStream(
    [
      {
        kind: "tool_call",
        tool_use_id: "a",
        tool_name: "Read",
        input: { file_path: "/private/src/header.tsx" },
      },
      { kind: "tool_result", tool_use_id: "a", output: "secret-output" },
      {
        kind: "tool_call",
        tool_use_id: "b",
        tool_name: "bash",
        input: { command: "cargo test -- secret-option" },
      },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n"),
  );
  render(<LiveActivity turn={turn} />);
  expect(screen.getByRole("status")).toHaveTextContent("Running tests");
  expect(screen.getByText("Reading header.tsx")).toBeVisible();
  expect(screen.queryByText(/secret|private/)).toBeNull();
});
test("idle streams report no invented task and update with actual status", () => {
  const { rerender } = render(<LiveActivity turn={null} />);
  expect(screen.getByRole("status")).toHaveTextContent("Waiting for the first update");
  rerender(
    <LiveActivity turn={parseTurnStream('{"kind":"status","text":"Validating checkout"}')} />,
  );
  expect(screen.getByRole("status")).toHaveTextContent("Validating checkout");
});
