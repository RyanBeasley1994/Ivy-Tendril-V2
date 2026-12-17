const quiet = /^`?\[quiet\]`?\s*/i;
const header = /^Job #?([a-z0-9-]+) · (Recovering|Recovered|Needs attention) · /i;

/** Legacy managers sometimes joined multiple job headers to one result. */
export function recoveryReport(line: string) {
  const jobs: { id: string; phase: "Recovering" | "Recovered" | "Needs attention" }[] = [];
  let detail = line.trim().replace(quiet, "");
  for (let match = header.exec(detail); match; match = header.exec(detail)) {
    const phase = match[2].toLowerCase();
    jobs.push({ id: match[1], phase: phase === "recovering" ? "Recovering" :
      phase === "recovered" ? "Recovered" : "Needs attention" });
    detail = detail.slice(match[0].length).trimStart();
  }
  return { jobs, detail };
}

export function quietManagerReply(content: string): boolean {
  const text = content.trim();
  if (quiet.test(text)) return true;
  if (!text.startsWith("Job ") || text.includes("?") || text.includes("Needs attention")) return false;
  return text.split("\n").every(line => !line.trim() || header.test(line.trim()));
}
