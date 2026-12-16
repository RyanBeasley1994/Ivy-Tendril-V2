import type { Job, Mission } from "../types/api";
import type { ManagerUsage } from "../types/projectAssets";

export function projectUsage(missions: Mission[], jobs: Job[], chat?: ManagerUsage) {
  // A settled job is already included in the mission's recorded cost.
  const included = new Set<string>();
  let cost = chat?.cost ?? 0;
  let tokens = chat?.tokens ?? 0;
  let estimated = !!chat?.estimated;
  let unpriced = !!chat?.unpriced;
  for (const mission of missions) {
    cost += mission.cost || 0;
    for (const ref of mission.jobs ?? []) {
      if (mission.cost > 0 && ref.jobId !== mission.currentJob?.jobId) included.add(ref.jobId);
    }
  }
  for (const job of jobs) {
    const used =
      (job.tokens ?? (job.inputTokens ?? 0) + (job.outputTokens ?? 0)) +
      (job.cacheReadTokens ?? 0) +
      (job.cacheWriteTokens ?? 0);
    tokens += used;
    if (!included.has(job.id)) cost += job.cost ?? 0;
    if (job.costSource === "estimated") estimated = true;
    if (used && !job.cost && !job.costSource) unpriced = true;
  }
  const tokenText = tokens
    ? new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(
        tokens,
      ) + " tokens"
    : "";
  const amount =
    cost > 0 ? (estimated ? "≈" : "") + (cost < 0.01 ? "<$0.01" : "$" + cost.toFixed(2)) : "";
  return { cost, tokens, amount, tokenText, unpriced };
}
