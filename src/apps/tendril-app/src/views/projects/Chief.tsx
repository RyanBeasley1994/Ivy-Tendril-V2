import React from "react";
import { ChevronDown, Orbit, ArrowUpRight, Check } from "lucide-react";
import { bridge, type ChiefBoard } from "../../api/bridge";
import { describeBridgeError, type Job, type Mission, type ProjectSummary } from "../../types/api";
import type { ManagerActivity } from "../../state/managerActivity";
import { useManagerUnread } from "../../state/managerUnread";
import { cn } from "@ivy-interactive/components/ui";
import { PrimaryButton } from "../../components/page/kit";

export function Chief({
  projects,
  jobs,
  activity,
  missions,
  open,
  onChat,
}: {
  onChat?: () => void;
  projects: ProjectSummary[];
  jobs: Job[];
  activity: ManagerActivity;
  missions: Mission[];
  open: (name: string) => void;
}) {
  const unread = useManagerUnread(activity, null);
  const [expanded, setExpanded] = React.useState(false);
  const [board, setBoard] = React.useState<ChiefBoard>();
  const [selected, select] = React.useState<string[]>([]);
  const [time, setTime] = React.useState<string>();
  const [instruction, setInstruction] = React.useState("");
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState("");
  const [seen, mark] = React.useState<Record<string, string>>(() => {
    try {
      return JSON.parse(localStorage.getItem("forge.inbox") || "{}");
    } catch {
      return {};
    }
  });
  const root = React.useRef<HTMLElement>(null);
  React.useEffect(() => {
    const show = () => {
      sessionStorage.removeItem("forge.openChief");
      setExpanded(true);
      root.current?.scrollIntoView({ block: "start" });
    };
    if (sessionStorage.getItem("forge.openChief")) show();
    window.addEventListener("forge.openChief", show);
    return () => window.removeEventListener("forge.openChief", show);
  }, []);
  React.useEffect(() => {
    if (!expanded || pending) return;
    let live = true;
    const refresh = () =>
      bridge
        .chief()
        .then((b) => {
          if (live) {
            setBoard(b);
            setError("");
          }
        })
        .catch(() => {
          if (live)
            setError(
              "Chief of Staff is unavailable. Connect to the updated server to manage assignments.",
            );
        });
    void refresh();
    const timer = setInterval(refresh, 12000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [expanded, pending]);
  const [failure, setFailure] = React.useState("");
  const submit = async (action: NonNullable<Parameters<typeof bridge.chief>[0]>) => {
    if (pending) return;
    setPending(true);
    setFailure("");
    try {
      setBoard(await bridge.chief(action));
      if (action.action === "dispatch") {
        select([]);
        setInstruction("");
      }
    } catch (e) {
      setFailure(describeBridgeError(e));
    } finally {
      setPending(false);
    }
  };
  const since = Date.now() - 86400000;
  const recent = jobs.filter((j) => Date.parse(j.completedAt || "") >= since);
  const rows = projects
    .map(({ name }) => {
      const a = activity[name];
      const blocked = missions.filter(
        (m) => m.project === name && ["AwaitingApproval", "Paused", "Review"].includes(m.state),
      );
      const failed = recent.filter(
        (j) => j.project === name && ["Failed", "Timeout"].includes(j.status),
      );
      const messages = [
        ...(a?.asked ? ["Manager question"] : []),
        ...blocked.map((m) => m.state + " · " + m.title),
        ...failed.map((j) => j.status + " · " + (j.planTitle || j.type)),
        ...(!a?.asked && unread.has(name) ? ["New reply"] : []),
      ];
      const key = JSON.stringify([
        a?.lastReplyAt === undefined ? a?.updatedAt : a.lastReplyAt,
        blocked.map((m) => m.id + m.updated).sort(),
        failed.map((j) => j.id).sort(),
      ]);
      return {
        name,
        messages,
        key,
        read: seen[name] === key,
        score: failed.length * 10 + blocked.length * 3 + Number(a?.asked || false),
      };
    })
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const inbox = rows.filter((r) => r.messages.length);
  const fresh = inbox.filter((r) => !r.read);
  const [all, setAll] = React.useState(false);
  const done = recent.filter((j) => j.status === "Completed").length;
  const active =
    board?.orders.filter((o) => ["queued", "starting", "running"].includes(o.state)) ?? [];
  return (
    <section ref={root} className="rounded-xl border border-border bg-card text-[13px]">
      <div className="flex flex-wrap items-center gap-1 pr-3">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="flex flex-1 flex-wrap items-center gap-3 px-4 py-3 text-left"
      >
        <Orbit className="size-4 text-primary" />
        <strong>Chief of Staff</strong>
        <span className="text-muted-foreground">
          {fresh.length} unread · {done} {done === 1 ? "job" : "jobs"} completed in 24h
        </span>
        <ChevronDown className={cn("ml-auto size-4", expanded && "rotate-180")} />
      </button>
      {onChat && <button type="button" onClick={onChat} className="my-1 ml-2 inline-flex items-center gap-2 rounded-lg bg-primary px-3 py-2 font-medium text-primary-foreground hover:opacity-90">
        Global chat <ArrowUpRight className="size-4" />
      </button>}
      </div>
      {expanded && (
        <div className="grid gap-5 border-t border-border p-4 lg:grid-cols-2">
          <div className="space-y-3">
            <h3 className="font-semibold">Morning briefing · last 24 hours</h3>
            <p className="text-muted-foreground">
              {recent.length} jobs finished.{" "}
              {
                missions.filter((m) => m.state === "Completed" && Date.parse(m.updated) > since)
                  .length
              }{" "}
              missions completed.{" "}
              {fresh[0]
                ? "Start with " + fresh[0].name + " — " + fresh[0].messages[0] + "."
                : "No new decisions in your inbox."}
            </p>
            {board && (
              <details className="rounded-lg bg-muted p-3">
                <summary className="cursor-pointer">
                  Daily report · {board.schedule?.time || "Off"}
                </summary>
                <p className="my-2 text-xs text-muted-foreground">
                  The server saves a report here each day at the selected time using your current
                  UTC offset. It uses up to 2,000 recent jobs.
                </p>
                <div className="flex flex-wrap items-center gap-3">
                  <input
                    type="time"
                    aria-label="Report time"
                    className="rounded-md border border-input bg-background px-2 py-1"
                    value={time ?? board.schedule?.time ?? "08:00"}
                    onChange={(e) => setTime(e.target.value)}
                  />
                  <button
                    className="text-primary"
                    disabled={pending || time === ""}
                    onClick={() =>
                      void submit({
                        action: "schedule",
                        time: time ?? board.schedule?.time ?? "08:00",
                        offset: -new Date().getTimezoneOffset(),
                      })
                    }
                  >
                    Save time
                  </button>
                  {board.schedule && (
                    <button
                      disabled={pending}
                      onClick={() => void submit({ action: "schedule", time: "", offset: 0 })}
                    >
                      Turn off
                    </button>
                  )}
                </div>
                {board.briefing && (
                  <div className="mt-3 space-y-2">
                    <strong>{board.briefing.date}</strong>
                    {board.briefing.lines.length ? (
                      board.briefing.lines.map((line) => <p key={line}>{line}</p>)
                    ) : (
                      <p>No recorded work.</p>
                    )}
                  </div>
                )}
              </details>
            )}
            <div className="flex justify-between">
              <strong>Project inbox</strong>
              <button className="text-primary" onClick={() => setAll(!all)}>
                {all ? "Unread only" : "Show read"}
              </button>
            </div>
            <div className="max-h-64 divide-y divide-border overflow-auto">
              {(all ? inbox : fresh).map((r) => (
                <div className="flex items-center gap-2 py-2" key={r.name}>
                  <button
                    className="min-w-0 flex-1 text-left hover:text-primary"
                    onClick={() => open(r.name)}
                  >
                    {r.name}
                    <ArrowUpRight className="ml-1 inline size-3" />
                    <span className="block text-xs text-muted-foreground">
                      {r.messages.join(" · ")}
                    </span>
                  </button>
                  <button
                    title={r.read ? "Mark unread" : "Mark read"}
                    aria-label={(r.read ? "Mark unread " : "Mark read ") + r.name}
                    onClick={() => {
                      const next = { ...seen, [r.name]: r.read ? "" : r.key };
                      mark(next);
                      localStorage.setItem("forge.inbox", JSON.stringify(next));
                    }}
                    className={cn("rounded-md p-2 hover:bg-accent", r.read && "text-success")}
                  >
                    <Check className="size-4" />
                  </button>
                </div>
              ))}
            </div>
            <details>
              <summary className="cursor-pointer text-muted-foreground">
                Completed work · {done}
              </summary>
              {recent
                .filter((j) => j.status === "Completed")
                .map((j) => (
                  <button
                    className="block py-1 text-left hover:text-primary"
                    key={j.id}
                    onClick={() => open(j.project)}
                  >
                    {j.project} · {j.planTitle || j.type}
                  </button>
                ))}
            </details>
          </div>
          <div className="min-w-0 space-y-3">
            <h3 className="font-semibold">Assign work across projects</h3>
            <p className="text-xs text-muted-foreground">
              Up to two manager assignments run at once. Projects sharing a checkout wait. The
              server continues with Forge closed.
            </p>
            {error && (
              <p role="status" className="text-warning">
                {error}
              </p>
            )}
            <textarea
              className="w-full rounded-lg border border-input bg-background p-3"
              value={instruction}
              maxLength={2000}
              rows={3}
              onChange={(e) => setInstruction(e.target.value)}
              placeholder="Check production first, then review failing pull requests. Report anything that needs my decision."
            />
            <div className="flex items-center justify-between">
              <button
                className="text-primary"
                onClick={() =>
                  select(
                    selected.length
                      ? []
                      : rows
                          .filter((r) => !active.some((o) => o.project === r.name))
                          .map((r) => r.name),
                  )
                }
              >
                {selected.length ? "Clear selection" : "Select available"}
              </button>
              <span className="text-muted-foreground">Priority order</span>
            </div>
            <div className="grid max-h-40 gap-1 overflow-auto sm:grid-cols-2">
              {rows.map((r) => (
                <label
                  key={r.name}
                  className="flex items-center gap-2 truncate rounded-md p-1 hover:bg-accent"
                >
                  <input
                    type="checkbox"
                    disabled={pending || active.some((o) => o.project === r.name)}
                    checked={selected.includes(r.name)}
                    onChange={(e) =>
                      select(
                        e.target.checked
                          ? [...selected, r.name]
                          : selected.filter((n) => n !== r.name),
                      )
                    }
                  />
                  {r.name}
                </label>
              ))}
            </div>
            <PrimaryButton
              disabled={!board || !!error || pending || !selected.length || !instruction.trim()}
              onClick={() =>
                void submit({
                  action: "dispatch",
                  instruction,
                  projects: rows.filter((r) => selected.includes(r.name)).map((r) => r.name),
                })
              }
            >
              Assign to {selected.length} managers
            </PrimaryButton>
            {failure && (
              <p role="alert" className="text-destructive">
                {failure}
              </p>
            )}
            {board?.orders.length ? (
              <div className="max-h-72 divide-y divide-border overflow-auto">
                {[...active, ...board.orders.filter((o) => !active.includes(o)).reverse()].map(
                  (o) => (
                    <details key={o.id} className="py-2">
                      <summary className="cursor-pointer">
                        {o.project} · <span className="text-primary">{o.state}</span> ·{" "}
                        {new Date(o.at).toLocaleString()}
                      </summary>
                      <p className="my-2 whitespace-pre-wrap break-words">{o.instruction}</p>
                      <p className="mb-2 whitespace-pre-wrap break-words text-muted-foreground">
                        {o.note}
                      </p>
                      <button className="mr-4 text-primary" onClick={() => open(o.project)}>
                        Open manager
                      </button>
                      {o.state === "queued" && (
                        <button
                          disabled={pending}
                          onClick={() => void submit({ action: "cancel", id: o.id })}
                        >
                          Cancel queued assignment
                        </button>
                      )}
                    </details>
                  ),
                )}
              </div>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}
