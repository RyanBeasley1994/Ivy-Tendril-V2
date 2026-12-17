import { MessageSquare, FileText } from "lucide-react";
import type { Mission } from "../../types/api";
import { chatStore } from "../../state/chatStore";
import { managerSessionId } from "../../state/managerSessionId";
import { missionHold } from "../../utils/missionHold";
import { GhostButton, PrimaryButton } from "../../components/page/kit";

export function MissionHold({ mission, onDraft, onPlan }: {
  mission: Mission;
  onDraft: (text: string) => void;
  onPlan: (id: string) => void;
}) {
  const hold = missionHold(mission);
  if (!hold) return null;
  const draft = () => {
    const existing = chatStore.composerDraft(managerSessionId(mission.project));
    if (existing?.trim() && existing !== hold.draft && !window.confirm("Replace your unsent manager draft with this question?")) return;
    onDraft(hold.draft);
  };
  return (
    <section data-testid="mission-paused" className="min-w-0 shrink-0 space-y-3 rounded-xl border border-warning/30 bg-warning/[0.06] p-4 text-[13px] leading-relaxed text-foreground [overflow-wrap:anywhere]">
      <div>
        <div className="text-xs font-medium text-warning">Waiting for your decision · {mission.project}</div>
        <h3 className="mt-1 text-sm font-semibold">{mission.title}</h3>
        {hold.task && <p className="text-muted-foreground">{hold.task.title}</p>}
      </div>
      {hold.revision && hold.setup ? (
        <ol className="list-decimal space-y-1 pl-5">
          <li>Review commit <code>{hold.revision}</code> and decide whether to approve it for staging tests.</li>
          <li>Confirm private staging is ready separately. Keep credentials out of chat.</li>
        </ol>
      ) : <p>{hold.summary}</p>}
      {hold.message && <details>
        <summary className="cursor-pointer font-medium">Review the original request and handoff</summary>
        <div className="mt-2 max-h-56 space-y-2 overflow-y-auto whitespace-pre-wrap rounded-lg bg-background/60 p-3 text-xs">
          <p>{hold.message.text}</p>
          {hold.message.reply && <p className="border-t border-border pt-2">{hold.message.reply}</p>}
        </div>
      </details>}
      <div className="space-y-2 border-t border-warning/20 pt-3">
        <p>Reply in the <strong>{mission.project}</strong> manager chat. Edit the draft before sending. The mission stays paused.</p>
        {hold.revision && hold.setup && <p className="text-xs text-muted-foreground">For example, “I approve {hold.revision} for staging only. Keep it paused until I confirm setup.”</p>}
        <div className="flex flex-wrap gap-2">
          <PrimaryButton size="sm" onClick={draft}><MessageSquare size={14}/>Draft a question</PrimaryButton>
          {hold.plan && <GhostButton size="sm" onClick={() => onPlan(hold.plan!)}><FileText size={14}/>Open plan {hold.plan}</GhostButton>}
        </div>
        {hold.plan && hold.review && <p className="text-xs text-muted-foreground">In plan {hold.plan}, see {hold.review}</p>}
      </div>
    </section>
  );
}
