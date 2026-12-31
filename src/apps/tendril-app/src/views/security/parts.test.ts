import { expect, test } from "vitest";
import { markdownToHtml } from "./parts";

test("renders headings, lists, code fences and inline styles", () => {
  const html = markdownToHtml(
    [
      "# SQL injection",
      "",
      "The `id` parameter is **not** sanitised.",
      "",
      "- Step one",
      "- Step two",
      "",
      "```sql",
      "SELECT * FROM users WHERE id = 1 OR 1=1",
      "```",
    ].join("\n"),
  );
  expect(html).toContain("<h1>SQL injection</h1>");
  expect(html).toContain("<code>id</code>");
  expect(html).toContain("<strong>not</strong>");
  expect(html).toContain("<ul>\n<li>Step one</li>\n<li>Step two</li>\n</ul>");
  expect(html).toContain("<pre><code>SELECT * FROM users WHERE id = 1 OR 1=1</code></pre>");
});

test("escapes HTML so a finding cannot inject markup into the printed page", () => {
  const html = markdownToHtml("<script>alert(1)</script> and a <b>tag</b>");
  expect(html).not.toContain("<script>");
  expect(html).toContain("&lt;script&gt;");
});

import { markdownToPdf } from "./pdf";

test("a report becomes a well-formed PDF holding its text, across pages", () => {
  const long = Array.from({ length: 160 }, (_, i) => `- finding line ${i} with (parens) and a \\ slash`).join("\n");
  const bytes = markdownToPdf(`# SQL injection\n\nUser input reaches **the query**.\n\n\`\`\`\nSELECT * FROM t\n\`\`\`\n\n${long}`);
  const text = new TextDecoder("latin1").decode(bytes);
  expect(text.startsWith("%PDF-1.4")).toBe(true);
  expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
  expect(text).toContain("(SQL injection) Tj");
  expect(text).toContain("SELECT * FROM t");
  expect(text).toContain("\\(parens\\)");
  expect(/\/Count (\d+)/.exec(text)![1]).not.toBe("1");
  // The xref offset points at the table.
  const start = Number(/startxref\n(\d+)/.exec(text)![1]);
  expect(text.slice(start, start + 4)).toBe("xref");
});
