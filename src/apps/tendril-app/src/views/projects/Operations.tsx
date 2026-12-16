import { projectUsage } from "../../utils/projectUsage";
import type { ManagerUsage } from "../../types/projectAssets";
import React from "react";
import { Activity, GitBranch, History, Wallet } from "lucide-react";
import { bridge } from "../../api/bridge";
import { chatApi } from "../../api/chatApi";
import { toolLabel, turnTools } from "../../components/chat/LiveActivity";
import { parseTurnStream } from "../../components/chat/TurnActivity";
import { describeBridgeError, type Mission } from "../../types/api";
import type { ManagerTask } from "../../types/projectAssets";
import type { ProjectStatus } from "../../utils/projectStatus";
import { Card, GhostButton, PrimaryButton } from "../../components/page/kit";
import { openUrl } from "../../utils/opener";

const input = "min-w-0 rounded-md border border-input bg-background px-2 py-1.5 text-xs";
const body = "space-y-3 px-4 py-3 text-xs";
function useData<T>(load: () => Promise<T>, ms: number) {
  const [value, set] = React.useState<T>();
  const [error, fail] = React.useState("");
  React.useEffect(() => {
    let live = true,
      running = false;
    const refresh = async () => {
      if (running) return;
      running = true;
      try {
        const data = await load();
        if (live) {
          set(data);
          fail("");
        }
      } catch (e) {
        if (live) fail(describeBridgeError(e));
      } finally {
        running = false;
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, ms);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [load, ms]);
  return { value, error };
}

export function WorkerSteps({ id, finished }: { id: string; finished: boolean }) {
  const load = React.useCallback(async () => {
    const session = await chatApi.getSession(id, 4);
    const msg = session.messages
      .slice()
      .reverse()
      .find((m) => m.role === "assistant");
    return turnTools(parseTurnStream(msg?.rawStream))
      .slice(-24)
      .map((t) => ({
        label: toolLabel(t),
        state: t.isError
          ? "Failed"
          : t.result !== undefined
            ? "Done"
            : finished
              ? "No result"
              : "Running",
      }));
  }, [id, finished]);
  const { value, error } = useData(load, finished ? 300000 : 5000);
  return (
    <div className="space-y-1 py-2 text-xs text-muted-foreground">
      {error ||
        (!value
          ? "Reading activity…"
          : !value.length
            ? "No tool calls recorded yet."
            : value.map((step, i) => (
                <div key={i} className="flex gap-2">
                  <span className="flex-1 break-words">{step.label}</span>
                  <span
                    className={
                      step.state === "Failed"
                        ? "text-destructive"
                        : step.state === "Running"
                          ? "text-primary"
                          : ""
                    }
                  >
                    {step.state}
                  </span>
                </div>
              )))}
    </div>
  );
}

function Snapshot({ repo, busy }: { repo: string; busy: boolean }) {
  const [revision, refresh] = React.useReducer((n) => n + 1, 0);
  const load = React.useCallback(() => bridge.gitRepo(repo), [repo, revision]);
  const { value, error } = useData(load, 30000);
  const [pending, setPending] = React.useState(false);
  const [message, setMessage] = React.useState("");
  const [confirm, choose] = React.useState("");
  if (!value) return <p>{error || "Loading references…"}</p>;
  const { status, refs } = value.overview;
  const blocked =
    busy ||
    pending ||
    !!value.activeWork.length ||
    status.state !== "clean" ||
    !!status.entries.length ||
    !status.head ||
    !!error;
  const run = async (hash?: string) => {
    if (blocked) return;
    setPending(true);
    setMessage("");
    try {
      const latest = await bridge.gitRepo(repo);
      const current = latest.overview.status;
      if (
        current.head !== status.head ||
        current.entries.length ||
        current.state !== "clean" ||
        latest.activeWork.length
      )
        throw new Error("The checkout changed. Refresh and review it first.");
      const name = "forge/" + (hash ? "restore-" : "checkpoint-") + Date.now();
      const result = await bridge.gitOp(repo, {
        op: "createBranch",
        name,
        from: hash || current.head!,
        checkout: !!hash,
      });
      setMessage(
        result.outcome.ok ? (hash ? "Restored on " : "Saved ") + name : result.outcome.message,
      );
    } catch (e) {
      setMessage(describeBridgeError(e));
    } finally {
      choose("");
      refresh();
      setPending(false);
    }
  };
  return (
    <div className="space-y-2 border-t border-border pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>
          {value.name} · {status.branch || "Detached"}
        </strong>
        <GhostButton disabled={blocked} onClick={() => void run()}>
          Save checkpoint
        </GhostButton>
      </div>
      {blocked && !pending && (
        <p className="text-muted-foreground">
          {error || "Requires a clean, idle checkout with a commit."}
        </p>
      )}
      {refs
        .filter((r) => r.kind === "local" && r.name.startsWith("forge/checkpoint-"))
        .map((r) => (
          <div className="flex flex-wrap items-center justify-between gap-2" key={r.name}>
            <span>
              {r.hash.slice(0, 8)} · {new Date(Number(r.name.split("-").at(-1))).toLocaleString()}
            </span>
            {confirm === r.hash ? (
              <span className="flex gap-3">
                <button
                  className="text-primary"
                  disabled={blocked}
                  onClick={() => void run(r.hash)}
                >
                  Switch to new restore branch
                </button>
                <button onClick={() => choose("")}>Cancel</button>
              </span>
            ) : (
              <button
                className="text-primary disabled:opacity-50"
                disabled={blocked}
                onClick={() => choose(r.hash)}
              >
                Restore…
              </button>
            )}
          </div>
        ))}
      <p role="status">{message}</p>
    </div>
  );
}

export function Operations({
  usage,
  project,
  status,
  tasks,
  missions,
  onJob,
  onMission,
  onWorker,
}: {
  project: string;
  status: ProjectStatus;
  usage?: ManagerUsage;
  tasks: ManagerTask[];
  missions: Mission[];
  onJob: (id: string) => void;
  onMission: (id: string) => void;
  onWorker?: (id: string) => void;
}) {
  const repos = useData(
    React.useCallback(
      async () => (await bridge.gitRepos()).filter((r) => r.project === project),
      [project],
    ),
    60000,
  );
  const prs = useData(
    React.useCallback(() => bridge.gitPrs(), []),
    60000,
  );
  const deployments = useData(
    React.useCallback(() => bridge.deployments(project), [project]),
    90000,
  );
  const docker = useData(
    React.useCallback(() => bridge.getProjectDocker(project), [project]),
    30000,
  );
  const [version, reload] = React.useReducer((n) => n + 1, 0);
  const board = useData(
    React.useCallback(() => bridge.chief(), [version]),
    30000,
  );
  const [amount, edit] = React.useState<string>();
  const [notice, tell] = React.useState("");
  const [pending, setPending] = React.useState(false);
  const [expanded, expand] = React.useState("");
  const limit = board.value?.limits[project] ?? 0;
  const spend = missions
    .filter((m) => m.project === project)
    .reduce((total, m) => total + m.cost, 0);
  const recorded = projectUsage(status.missions,status.jobs,usage);
  const log = useData(
    React.useCallback(() => bridge.getManagerActivity(project), [project]),
    15000,
  );
  const events = [
    ...tasks.map((t) => ({
      id: "task" + t.id,
      at: t.finishedAt || t.createdAt,
      title: t.title,
      state: t.finishedAt ? "Worker stopped" : "Worker active",
      detail: t.branch,
      task: t,
      open: onWorker ? () => onWorker(t.sessionId) : undefined,
    })),
    ...status.jobs.map((j) => ({
      id: "job" + j.id,
      at: j.completedAt || j.lastOutputAt || j.startedAt || "",
      title: j.planTitle || j.type,
      state: j.status,
      detail: [j.provider, j.model, j.statusMessage].filter(Boolean).join(" · "),
      task: null,
      open: () => onJob(j.id),
    })),
    ...status.missions.map((m) => ({
      id: "mission" + m.id,
      at: m.updated,
      title: m.title,
      state: m.state,
      detail: m.pauseReason || m.rateLimit?.reason || m.summary,
      task: null,
      open: () => onMission(m.id),
    })),
    ...(log.value?.entries ?? []).map((e) => ({
      id: e.at,
      at: e.at,
      title: e.trigger,
      state: "Manager",
      detail: e.summary,
      task: null,
      open: undefined,
    })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return (
    <div className="space-y-4 p-4">
      <Card title="Project health" meta={<Activity className="size-4" />} bodyClassName={body}>
        {deployments.value?.length ? (
          deployments.value.map((d) => (
            <p key={d.repo}>
              {d.repo} · {d.environment || "Deployment"} · <strong>{d.state || "Unknown"}</strong>{" "}
              {d.at && new Date(d.at).toLocaleString()}
            </p>
          ))
        ) : (
          <p className="text-muted-foreground">
            {deployments.error
              ? "Deployment status unavailable"
              : deployments.value
                ? "No GitHub deployment data"
                : "Checking deployments…"}
          </p>
        )}
        <p>
          {docker.value?.available
            ? docker.value.containers.length +
              (docker.value.containers.length === 1 ? " container · " : " containers · ") +
              docker.value.containers.filter(
                (c) => c.state !== "running" || c.status.includes("unhealthy"),
              ).length +
              " require review"
            : "Container status unavailable"}
        </p>
        {repos.error || prs.error ? (
          <p className="text-warning">{repos.error || prs.error}</p>
        ) : null}
        {repos.value?.map((r) => (
          <details key={r.id}>
            <summary className="cursor-pointer">
              {r.name} ·{" "}
              {prs.value?.[r.id]?.error ||
                (!prs.value?.[r.id]
                  ? "Checks unavailable"
                  : prs.value[r.id].prs.length +
                    " pull requests · " +
                    prs.value[r.id].prs.filter((p) => p.checks === "failing").length +
                    " failing checks")}
            </summary>
            {prs.value?.[r.id]?.prs.map((pr) => (
              <button
                key={pr.number}
                className="block py-1 text-left hover:text-primary"
                onClick={() => void openUrl(pr.url)}
              >
                #{pr.number} {pr.title} · {pr.checks}
              </button>
            ))}
          </details>
        ))}
      </Card>
      <Card title="Usage and budget" meta={<Wallet className="size-4" />} bodyClassName={body}>
        <div className="flex flex-wrap gap-4 text-sm font-medium">
          <span>{recorded.tokens ? recorded.tokens.toLocaleString() + " tokens incl. cache" : "Tokens unavailable"}</span>
          <span>{recorded.amount ? recorded.amount + " recorded" : "Cost unavailable"}</span>
        </div>
        <p className="text-muted-foreground">
          {usage ? "Includes retained manager conversations, worker tasks, missions and " : "Includes missions and "}
          {status.jobs.length} loaded {status.jobs.length === 1 ? "job" : "jobs"} ·{" "}
          {status.jobs.filter((j) => j.costSource === "estimated").length} estimated ·{" "}
          {status.jobs.filter((j) => j.cost == null).length} unpriced
        </p>
        <p>
          Mission spend · {spend ? "$" + spend.toFixed(2) : "—"} {limit > 0 ? "of $" + limit : "· no ceiling set"}
        </p>
        {limit > 0 && (
          <progress className="w-full accent-primary" max={limit} value={Math.min(spend, limit)} />
        )}
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            setPending(true);
            tell("");
            try {
              await bridge.chief({ action: "limit", project, amount: Number(amount ?? limit) });
              reload();
              tell("Budget saved.");
            } catch (err) {
              tell(describeBridgeError(err));
            } finally {
              setPending(false);
            }
          }}
        >
          <label>
            Mission ceiling ($){" "}
            <input
              className={input + " w-24"}
              type="number"
              min="0"
              required
              step="0.01"
              value={amount ?? limit}
              onChange={(e) => edit(e.target.value)}
            />
          </label>
          <PrimaryButton type="submit" disabled={pending || !board.value || !!board.error}>
            Save
          </PrimaryButton>
        </form>
        <p className="text-muted-foreground">
          Cumulative across stored missions. Pauses new mission steps, manager tasks and Chief
          assignments at the limit. Running jobs can finish. Direct chat and worker charges are
          excluded. Set 0 to remove.
        </p>
        <p role="status">{board.error ? "Update the server to use project budgets." : notice}</p>
      </Card>
      <Card title="Git checkpoints" meta={<GitBranch className="size-4" />} bodyClassName={body}>
        <p className="text-muted-foreground">
          Save a local branch at the current commit. Restore opens a fresh branch and preserves your
          original branch.
        </p>
        {repos.value?.map((r) => (
          <Snapshot key={r.id} repo={r.id} busy={status.busy || tasks.some((t) => !t.finishedAt)} />
        ))}
        {repos.value?.length === 0 && "No repositories connected."}
      </Card>
      <Card title="Execution timeline" meta={<History className="size-4" />} bodyClassName={body}>
        {events.length === 0
          ? "No recorded work yet."
          : events.slice(0, 100).map((e) => (
              <details
                key={e.id}
                className="border-l-2 border-primary/40 pl-3"
                onToggle={(event) => {
                  const opened = event.currentTarget.open;
                  if (e.task) expand((prev) => (opened ? e.id : prev === e.id ? "" : prev));
                }}
              >
                <summary className="cursor-pointer">
                  <strong>{e.title}</strong> · {e.state}
                  <span className="block text-muted-foreground">
                    {e.at && new Date(e.at).toLocaleString()}
                  </span>
                </summary>
                <p className="my-2 whitespace-pre-wrap break-words text-muted-foreground">
                  {e.detail}
                </p>
                {e.task && expanded === e.id && (
                  <WorkerSteps id={e.task.sessionId} finished={!!e.task.finishedAt} />
                )}
                {e.open && (
                  <button className="text-primary" onClick={e.open}>
                    Inspect work →
                  </button>
                )}
              </details>
            ))}
      </Card>
    </div>
  );
}
