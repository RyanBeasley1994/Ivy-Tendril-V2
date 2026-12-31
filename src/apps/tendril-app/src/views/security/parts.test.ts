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
