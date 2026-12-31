import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { isStructuredMessage, LongMessage, messageTitle } from "./LongMessage";

const finding = "### Unauthenticated Veriff webhook\n\n**ID:** vuln-0008\n\n" + Array.from({ length: 40 }, (_, i) => `- point ${i}`).join("\n");

test("short plain text stays a plain bubble; long or markdown text becomes a card", () => {
  expect(isStructuredMessage("hello there")).toBe(false);
  expect(isStructuredMessage("one\ntwo\nthree")).toBe(false);
  expect(isStructuredMessage("# A heading\nbody")).toBe(true);
  expect(isStructuredMessage("x".repeat(401))).toBe(true);
  expect(isStructuredMessage(finding)).toBe(true);
});

test("the title is the first heading, or first line, without markdown", () => {
  expect(messageTitle(finding)).toBe("Unauthenticated Veriff webhook");
  expect(messageTitle("**Please** fix `this`\nmore")).toBe("Please fix this");
  expect(messageTitle("x".repeat(200))).toHaveLength(110);
});

test("a long message shows collapsed with a line count, and expands", () => {
  render(<LongMessage content={finding} renderMarkdown={(c) => <pre>{c}</pre>} />);
  expect(screen.getByText("Unauthenticated Veriff webhook")).toBeInTheDocument();
  expect(screen.getByText(/lines/)).toBeInTheDocument();
  expect(screen.getByTestId("long-message-body").className).toContain("max-h-72");
  fireEvent.click(screen.getByTestId("long-message-toggle"));
  expect(screen.getByTestId("long-message-body").className).not.toContain("max-h-72");
});

test("a medium message has no collapse toggle", () => {
  render(<LongMessage content={"# Note\n\nsome text\n- a\n- b"} renderMarkdown={(c) => <pre>{c}</pre>} />);
  expect(screen.queryByTestId("long-message-toggle")).toBeNull();
});
