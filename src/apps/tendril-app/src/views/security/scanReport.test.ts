import { expect, test } from "vitest";
import type { ScanDetail } from "../../api/securityApi";
import { markdownToPdf } from "./pdf";
import { scanReportMarkdown, scanReportName } from "./scanReport";

const detail: ScanDetail = {
  id: "1700000000-ab12", state: "done", createdAt: 1700000000, mode: "deep",
  targets: [{ type: "url", value: "https://shop.example.com", label: "Shop" }],
  status: { strixRun: "shop_1234", foundIssues: true, budget: 20, minutes: 90, startedAt: 1700000100 },
  log: "\u001b[32mscanning\u001b[0m the target", reports: [],
  executiveReport: "# Penetration test report\n\nThe site has two serious problems.",
  run: { end_time: "2026-12-31T01:00:00Z" },
  findings: [
    { id: "vuln-2", title: "Verbose errors", severity: "low", description: "Stack traces leak." },
    {
      id: "vuln-1", title: "SQL injection in search", severity: "high", cvss: 8.1, cwe: ["CWE-89"], method: "GET", endpoint: "/search",
      description: "The q parameter reaches the query.", impact: "Read any table.", evidence: "Returned 3,000 rows.",
      poc_description: "Send a quote.", poc_script_code: "curl 'https://x/search?q=%27'",
      remediation_steps: "Use parameters.",
      code_locations: [{ file: "src/search.ts", start_line: 10, end_line: 12, fix_before: "db.q(`.. ${q}`)", fix_after: "db.q('..', [q])" }],
    },
  ],
  managerRequests: [{ finding_id: "vuln-1", message: "m", status: "sent", project: "Shop", sent_at: 1700000500 }],
};

test("the full report holds the scan, every finding in detail worst first, and the hand-off", () => {
  const md = scanReportMarkdown(detail);
  expect(md).toContain("# Security scan report: Shop");
  expect(md).toContain("- **Spend cap:** $20");
  expect(md).toContain("2 findings: 1 high, 1 low.");
  expect(md).toContain("The site has two serious problems.");
  expect(md).not.toContain("# Penetration test report");
  expect(md.indexOf("SQL injection in search")).toBeLessThan(md.indexOf("Verbose errors"));
  for (const part of ["Impact", "Evidence", "Proof of concept and exploitation", "Remediation", "Code locations and suggested changes"]) expect(md).toContain(`#### ${part}`);
  expect(md).toContain("curl 'https://x/search?q=%27'");
  expect(md).toContain("**src/search.ts:10-12**");
  expect(md).toContain("**Project manager:** Sent to Shop");
  expect(md).toContain("scanning the target");
  expect(md).not.toContain("\u001b");
});

test("a scan with no structured record falls back to its reports; names are file-safe", () => {
  const old = { ...detail, findings: undefined, reports: [{ name: "r.md", text: "# Old finding\n\nbody" }] };
  expect(scanReportMarkdown(old)).toContain("# Old finding");
  expect(scanReportName(detail)).toBe("security-scan-Shop-1700000000");
  expect(scanReportName({ ...detail, targets: [{ type: "url", value: "https://a.b/c?d=1" }] })).toBe("security-scan-a.b-c-d-1-1700000000");
});

test("the report builds a PDF", () => {
  const bytes = markdownToPdf(scanReportMarkdown(detail));
  expect(new TextDecoder("latin1").decode(bytes).startsWith("%PDF")).toBe(true);
});
