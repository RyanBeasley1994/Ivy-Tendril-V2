import type { Finding, ScanDetail } from "../../api/securityApi";

/**
 * The full export of one scan, written by us from everything the scan recorded rather than from
 * Strix's own report: the scan's settings and outcome, the executive summary, then every finding with
 * all of its detail (description, impact, technical analysis, evidence, proof of concept, how it was
 * exploited, fix and code changes) and whether it was handed to a project manager. Markdown, so it is
 * readable as it is and also feeds the PDF.
 */

const ORDER = ["critical", "high", "medium", "low", "info"];
const rank = (s?: string) => {
  const i = ORDER.indexOf((s ?? "").toLowerCase());
  return i === -1 ? ORDER.length : i;
};
const label = (s?: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : "Unrated");

const when = (v?: string | number | null): string => {
  if (v == null || v === "") return "";
  const d = typeof v === "number" ? new Date(v < 1e12 ? v * 1000 : v) : new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toISOString().replace("T", " ").slice(0, 19) + " UTC";
};

const section = (title: string, body?: string | null) => (body && body.trim() ? `\n#### ${title}\n\n${body.trim()}\n` : "");
const fence = (code: string) => "```\n" + code.replace(/```/g, "'''").trimEnd() + "\n```";

/** Findings, worst first, in the order Strix found them within a severity. */
export const sortedFindings = (detail: ScanDetail): Finding[] =>
  [...(detail.findings ?? [])].sort((a, b) => rank(a.severity) - rank(b.severity));

function findingMarkdown(f: Finding, index: number, sent?: { project?: string; sent_at?: number; status: string }): string {
  const cwe = Array.isArray(f.cwe) ? f.cwe.join(", ") : f.cwe;
  const facts: [string, string | null | undefined][] = [
    ["ID", f.id],
    ["Severity", f.severity ? `${label(f.severity)}${f.cvss != null ? ` (CVSS ${f.cvss})` : ""}` : null],
    ["CWE", cwe],
    ["CVE", f.cve],
    ["Target", f.target],
    ["Endpoint", [f.method, f.endpoint].filter(Boolean).join(" ") || null],
    ["Found", when(f.timestamp)],
    ["Fix effort", f.fix_effort],
    ["Project manager", sent ? (sent.status === "sent" ? `Sent${sent.project ? ` to ${sent.project}` : ""}${sent.sent_at ? ` on ${when(sent.sent_at)}` : ""}` : "Queued, not yet sent") : null],
  ];
  const poc = [f.poc_description?.trim(), f.poc_script_code?.trim() ? fence(f.poc_script_code) : ""].filter(Boolean).join("\n\n");
  const fixes = (f.code_locations ?? [])
    .map((l) => {
      const where = `${l.file}${l.start_line ? `:${l.start_line}${l.end_line && l.end_line !== l.start_line ? `-${l.end_line}` : ""}` : ""}`;
      return l.fix_before && l.fix_after ? `**${where}**\n\nBefore:\n\n${fence(l.fix_before)}\n\nAfter:\n\n${fence(l.fix_after)}` : `- ${where}`;
    })
    .join("\n\n");
  return (
    `\n### ${index}. ${f.title?.trim() || "Untitled finding"}\n\n` +
    facts.filter(([, v]) => v).map(([k, v]) => `- **${k}:** ${v}`).join("\n") +
    "\n" +
    section("Description", f.description) +
    section("Impact", f.impact) +
    section("Technical analysis", f.technical_analysis) +
    section("Assumptions", f.assumptions) +
    section("Evidence", f.evidence) +
    section("Proof of concept and exploitation", poc) +
    section("Remediation", f.remediation_steps) +
    section("Code locations and suggested changes", fixes)
  );
}

export function scanReportMarkdown(detail: ScanDetail): string {
  const targets = (detail.targets ?? []).map((t) => t.label || t.value);
  const findings = sortedFindings(detail);
  const handedOver = new Map((detail.managerRequests ?? []).map((r) => [r.finding_id, r]));
  const counts = ORDER.map((s) => [s, findings.filter((f) => (f.severity ?? "").toLowerCase() === s).length] as const).filter(([, n]) => n > 0);
  const unrated = findings.filter((f) => rank(f.severity) === ORDER.length).length;
  const status = detail.status;
  const run = detail.run ?? {};
  const started = status?.startedAt ?? undefined;

  const facts: [string, string | null | undefined][] = [
    ["Targets", targets.join(", ")],
    ["Scan", detail.id],
    ["Strix run", status?.strixRun ?? undefined],
    ["Queued", detail.createdAt ? when(detail.createdAt) : null],
    ["Started", started ? when(started) : (run.start_time as string | undefined)],
    ["Finished", run.end_time as string | undefined],
    ["Mode", detail.mode],
    ["Outcome", detail.state + (status?.foundIssues ? ", issues found" : "")],
    ["Spend cap", status?.budget != null ? `$${status.budget}` : null],
    ["Time cap", status?.minutes != null ? `${status.minutes} minutes` : null],
    ["Error", status?.error ?? undefined],
  ];

  let md = `# Security scan report: ${targets.join(", ") || detail.id}\n\n`;
  md += facts.filter(([, v]) => v).map(([k, v]) => `- **${k}:** ${v}`).join("\n") + "\n";

  md += `\n## Summary\n\n`;
  md += findings.length
    ? `${findings.length} ${findings.length === 1 ? "finding" : "findings"}: ${[...counts.map(([s, n]) => `${n} ${s}`), ...(unrated ? [`${unrated} unrated`] : [])].join(", ")}.\n`
    : "No findings were recorded.\n";
  if (detail.executiveReport?.trim()) md += `\n${detail.executiveReport.trim().replace(/^#\s+.*\n+/, "")}\n`;

  if (findings.length) {
    md += `\n## Findings at a glance\n\n`;
    md += findings.map((f, i) => `${i + 1}. **${label(f.severity)}** ${f.title?.trim() || "Untitled finding"}${f.endpoint ? ` (${[f.method, f.endpoint].filter(Boolean).join(" ")})` : ""}`).join("\n") + "\n";
    md += `\n## Findings in full\n`;
    md += findings.map((f, i) => findingMarkdown(f, i + 1, f.id ? handedOver.get(f.id) : undefined)).join("\n---\n");
  } else if (detail.reports.length) {
    // An older scan, or one that stopped before Strix wrote its record: fall back to the reports it did write.
    md += `\n## Findings in full\n\n` + detail.reports.map((r) => r.text.trim()).join("\n\n---\n\n") + "\n";
  }

  if (detail.log?.trim()) {
    md += `\n## Appendix: scanner output (end of log)\n\n${fence(detail.log.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").trim())}\n`;
  }
  return md;
}

/** A file name for the export: the targets, with nothing a file system minds. */
export const scanReportName = (detail: ScanDetail): string => {
  const base = (detail.targets ?? []).map((t) => t.label || t.value).join("-") || detail.id;
  return `security-scan-${base.replace(/^https?:\/\//, "").replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50)}-${detail.id.split("-")[0]}`;
};
