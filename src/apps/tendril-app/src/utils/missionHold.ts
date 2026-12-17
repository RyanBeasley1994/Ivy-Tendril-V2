import type { Mission } from "../types/api";

/** Derive context from this pause only. Never assume a SHA is approved or setup is ready. */
export function missionHold(m: Mission) {
  const reason = m.pauseReason?.trim() ?? "";
  if (m.state !== "Paused" || !/intentional hold|awaiting (?:explicit )?(?:operator )?approval|requires? (?:explicit )?(?:operator )?approval/i.test(reason)) return null;
  const step = reason.match(/\bM\d+\.\d+\b/i)?.[0].toUpperCase();
  const milestone = m.milestones.find(ms => ms.tasks?.some(t => t.id === step));
  const task = milestone?.tasks?.find(t => t.id === step);
  const question = reason.match(/\bQ\d+\b/i)?.[0].toUpperCase();
  const message = m.messages?.find(q => q.id === question);
  const revision = reason.match(/approval of (?:commit |revision )?`?([0-9a-f]{7,40})\b/i)?.[1];
  const setup = /private staging setup/i.test(reason);
  const summary = revision && setup
    ? `Approve revision ${revision} for staging testing and confirm the private test environment is ready. These are separate decisions.`
    : reason.split(/\.\s*Resume with tendril mission resume\b/i)[0];
  const plan = milestone?.plan?.match(/^(\d+)(?:-|$)/)?.[1];
  const review = message?.reply?.match(/Verification\/[\w.-]+\.md\b/)?.[0];
  const draft = `Keep mission ${m.id} paused. ${revision ? `Show me what changed in ${revision} and where to review it. ` : ""}What do I need to decide${setup ? " and where do I configure staging privately" : ""}? Give me a short checklist without secret values. This is not approval.`;
  return { summary, task, plan, message, review, revision, setup, draft };
}
