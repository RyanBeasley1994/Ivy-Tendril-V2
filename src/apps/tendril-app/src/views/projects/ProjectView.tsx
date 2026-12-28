import { missionHold } from "../../utils/missionHold";
import { ProjectSummaryStrip } from "./ProjectSummaryStrip";
import { TaskChecklist, StagePath, jobStages } from "./TaskProgress";
import { projectUsage } from "../../utils/projectUsage";
import { Operations } from "./Operations";
import { MemoryEditor, PreviewPane, Splitter, usePreview, forgetPreview } from "./Workspace";
import { describeBridgeError } from "../../types/api";
import { ManagerMap } from "./ManagerMap";
import React from "react";
import { ArrowLeft, Wrench, Box, Brain, ChevronDown, Pencil, GitBranch, GitPullRequest, History, Minus, Network, Plus, SquareTerminal, X } from "lucide-react";
import {
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@ivy-interactive/components/ui";
import type { Job, Mission, ProjectSummary } from "../../types/api";
import type { ManagerTab, ManagerTask, ProjectDocker, ProjectMemoryEntry } from "../../types/projectAssets";
import { bridge } from "../../api/bridge";
import { openUrl } from "../../utils/opener";
import { usePortForwards } from "../../api/portForwards";
import { chatStore } from "../../state/chatStore";
import { supportDock } from "../../state/supportDock";
import { recordRecentProject } from "../../state/recentProjects";
import { useManagerActivity } from "../../state/managerActivity";
import { subscribeProjectIntent, takeProjectIntent, type ProjectTab } from "../../state/projectIntent";
import { isLiveMission, projectStatus } from "../../utils/projectStatus";
import { formatAge } from "../../utils/commandCenter";
import { Card, Dot, GhostButton, Label, Pill, PrimaryButton, type Tone } from "../../components/page/kit";
import { ChatView } from "../ChatView";
import {
  isManagerNote,
  MANAGER_COMMANDS,
  MANAGER_MENTIONS,
  MANAGER_PROMPTS,
  rememberedTab,
  requestManagerTab,
  rememberTab,
  subscribeManagerTabRequests,
} from "./managerChat";
import { useMissions } from "./ProjectsHomeView";
import { MissionGraph, MissionRun } from "./MissionRun";
import { ModelsPanel } from "./ModelsPanel";
import { ArtifactsPanel } from "./ArtifactsPanel";
import { HostedCard } from "./HostedCard";
import { Avatar, Collaborators, OthersStrip, PresenceChip, usePeers } from "./Collaborators";
import type { PeerEntry } from "../../types/projectAssets";

interface Props {
  project: ProjectSummary;
  jobs: Job[];
  onBack: () => void;
  onOpenMission: (missionId: string) => void;
  onOpenJob: (jobId: string) => void;
  onOpenPlan: (planId: string) => void;
  /** Opens the Git page on this project's repositories. */
  onOpenGit?: () => void;
  /** Opens one repository's Git workspace, coming back to this project. */
  onOpenRepo?: (repoId: string) => void;
  /** Opens a chat session: a manager task's worker runs in one. */
  onOpenChat?: (sessionId: string) => void;
}

type Status = ReturnType<typeof projectStatus>;
type Tab = ProjectTab;
type Side = "chat" | "panels";

const MISSION_TONE: Record<string, Tone> = {
  Planning: "info",
  AwaitingApproval: "warn",
  Running: "ok",
  Validating: "info",
  Review: "violet",
  Completed: "mute",
  Paused: "warn",
  Cancelled: "mute",
};

const useAsync = <T,>(load: () => Promise<T>, deps: React.DependencyList, intervalMs = 20_000) => {
  const [value, setValue] = React.useState<T | null>(null);
  React.useEffect(() => {
    let live = true;
    let pending = false;
    const run = async () => {
      if (pending) return;
      pending = true;
      try {
        const v = await load();
        if (live) setValue(v);
      } catch {
        // Retain the last successful snapshot during a transient disconnect.
      } finally {
        pending = false;
      }
    };
    void run();
    const timer = window.setInterval(run, intervalMs);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return value;
};

/**
 * The project page: the manager chat on the left half, always mounted so a running conversation is
 * never torn down, and the project's panels on the right half, chosen from the project menu.
 */
export const ProjectView: React.FC<Props> = ({ project, jobs, onBack, onOpenMission, onOpenJob, onOpenPlan, onOpenGit, onOpenRepo, onOpenChat }) => {
  const [width, setWidth] = React.useState(() => {
    try { return Math.max(32,Math.min(72,Number(localStorage.getItem("forge.split"))||50)); } catch { return 50; }
  });
  React.useEffect(() => {
    const timer = setTimeout(() => {try {localStorage.setItem("forge.split",String(width))} catch { /* session only */ }},200);
    return () => clearTimeout(timer);
  }, [width]);
  const [tab, setTab] = React.useState<Tab>("overview");
  const [side, setSide] = React.useState<Side>("chat");
  const prs = useAsync(() => bridge.getMyPullRequests(project.name).catch(() => null), [project.name], 60_000);
  const [runId, setRunId] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState<{ text: string; token: number } | undefined>();
  const missions = useMissions(10_000);
  const activity = useManagerActivity();
  const managerWorking = activity[project.name]?.working ?? false;
  const status = React.useMemo(
    () => projectStatus(project.name, missions, jobs, managerWorking, activity[project.name]),
    [project.name, missions, jobs, managerWorking, activity],
  );

  // What the manager handed straight to an agent. These are not jobs, so nothing else lists them.
  const snapshot = useAsync(async () => ({project:project.name, ...await bridge.managerProgress(project.name)}), [project.name], 8_000);
  const progress = snapshot?.project === project.name ? snapshot : null;
  const managerTasks = progress?.tasks ?? [];
  const workers = managerTasks.filter(t=>!t.finishedAt);
  const runningTasks = workers.length;

  React.useEffect(() => recordRecentProject(project.name), [project.name]);

  // A palette jump can arrive before this page mounts or while it is open.
  React.useEffect(() => {
    const apply = () => {
      const intent = takeProjectIntent(project.name);
      if (!intent) return;
      if (intent.draft) {
        setSide("chat");
        setDraft({ text: intent.draft, token: Date.now() });
        return;
      }
      setSide("panels");
      if (intent.tab) setTab(intent.tab);
      setRunId(intent.missionId ?? null);
    };
    apply();
    return subscribeProjectIntent(apply);
  }, [project.name]);

  const openRun = (id: string) => {
    setTab("missions");
    setSide("panels");
    setRunId(id);
  };
  const pickTab = (next: Tab) => {
    setTab(next);
    if (next !== "missions") setRunId(null);
  };

  const peers = usePeers(project.name);
  const tabs: { value: Tab; label: string; count?: number }[] = [
    { value: "overview", label: "Overview" },
    { value: "missions", label: "Missions", count: status.live.length },
    { value: "tasks", label: "Tasks", count: status.runningJobs.length + runningTasks },
    { value: "artifacts", label: "Artifacts" },
    { value: "models", label: "Models" },
    { value: "runtime", label: "Runtime" },
    { value: "operations", label: "Operations" },
    { value: "collab", label: "Collaborators", count: peers.status?.peers.length || undefined },
    { value: "memory", label: "Memory" },
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="project-view">
      <header className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-2 border-b border-border/70 px-3 py-2.5 lg:flex-nowrap lg:gap-x-3 lg:px-4 lg:py-3">
        <button type="button" onClick={onBack} aria-label="Back to projects" title="Back to projects"
          className="grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground">
          <ArrowLeft className="size-4" aria-hidden="true" />
        </button>
        <h1 className="m-0 min-w-0 truncate text-[18px] font-semibold tracking-[-0.02em] text-foreground">{project.name}</h1>
        <Pill tone={status.busy || runningTasks > 0 ? "ok" : "mute"} dot live={status.busy || runningTasks > 0}>
          {status.busy || runningTasks > 0 ? "Working" : status.followUp ? "Waiting" : status.attention.length ? "Paused" : "Idle"}
        </Pill>
        <div className="ml-auto"><PresenceChip status={peers.status} onOpen={() => pickTab("collab")} /></div>
        <DropdownMenu>
          <DropdownMenuTrigger aria-label="Project tools"
            className="flex h-8 shrink-0 items-center gap-2 rounded-lg border border-border/80 bg-card px-3 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground">
            <Wrench className="size-3.5" />
            <span className="hidden sm:inline">Project tools</span>
            {prs?.pullRequests.some((pr) => pr.why === "review") && (
              <span className="size-1.5 rounded-full bg-primary" title="Pull request review requested" />
            )}
            <ChevronDown className="size-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            {onOpenGit && <ProjectGitItem project={project.name} onOpenGit={onOpenGit} onOpenRepo={onOpenRepo} />}
            <MyPrsItem prs={prs} />
            <ActivityItem project={project.name} />
          </DropdownMenuContent>
        </DropdownMenu>
        {/* Below `lg` there is room for one half at a time. */}
        <button type="button" className="rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-muted lg:hidden"
          onClick={() => setSide(side === "chat" ? "panels" : "chat")}>
          {side === "chat" ? "Project details" : "Back to chat"}
        </button>
      </header>

      <div className="flex min-h-0 flex-1">
        <section
          className={cn(
            "min-w-0 flex-col border-border/70 lg:flex lg:flex-none lg:w-[var(--chat-width)]",
            side === "chat" ? "flex flex-1" : "hidden",
          )}
          style={{ "--chat-width": width+"%" } as React.CSSProperties}
          aria-label="Manager chat"
        >
          <ManagerChat key={project.name} project={project} onOpenPlan={onOpenPlan} draft={draft} tasks={managerTasks} onWorker={onOpenChat}
            activity={<ManagerMap project={project.name} status={status} tasks={managerTasks}
              onMission={openRun} onJob={onOpenJob} onWorker={onOpenChat} />} />
        </section>

        <Splitter width={width} resize={n=>setWidth(Math.min(72,Math.max(32,n)))}/>
        <section
          className={cn("min-w-0 flex-col lg:flex lg:flex-1", side === "panels" ? "flex flex-1" : "hidden")}
          aria-label="Project panels"
        >
          <ProjectSummaryStrip status={status} tasks={managerTasks} usage={progress?.usage} />
          <nav className="flex shrink-0 items-center gap-2 border-b border-border/70 px-4 py-2" aria-label="Project panels">
            {tab !== "overview" && (
              <button type="button" aria-label="Back to overview" onClick={() => pickTab("overview")}
                className="rounded-md p-1.5 text-muted-foreground hover:bg-muted">
                <ArrowLeft className="size-3.5" />
              </button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="flex h-8 items-center gap-2 rounded-lg px-2.5 text-[13px] font-medium hover:bg-muted">
                  {tabs.find(t => t.value === tab)?.label}
                  <ChevronDown className="size-3.5 text-muted-foreground" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                {tabs.map(t => (
                  <DropdownMenuItem key={t.value} onSelect={() => pickTab(t.value)} className={cn(tab === t.value && "bg-muted")}>
                    {t.label}
                    {!!t.count && <span className="ml-auto pl-6 font-mono text-xs text-muted-foreground">{t.count}</span>}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </nav>
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            {tab === "overview" && <OthersStrip status={peers.status} onOpen={() => pickTab("collab")} />}
            {tab === "overview" && (
              <OverviewPanel
                project={project.name}
                status={status}
                onOpenMission={openRun}
                onOpenFull={onOpenMission}
                workers={workers}
                onTasks={() => pickTab("tasks")}
                onAskManager={() => setSide("chat")}
              />
            )}
            {tab === "missions" &&
              (runId ? (
                <MissionRun
                  missionId={runId}
                  onBack={() => setRunId(null)}
                  onOpenJob={onOpenJob}
                  onOpenFull={onOpenMission}
                  onPlan={onOpenPlan}
                  onDraft={(text) => {
                    setSide("chat");
                    rememberTab(project.name, "main");
                    requestManagerTab(project.name, "main");
                    setDraft({ text, token: Date.now() });
                  }}
                />
              ) : (
                <MissionsPanel project={project} missions={missions} onOpen={openRun} />
              ))}
            {tab === "tasks" && (
              <TasksPanel project={project.name} status={status} managerTasks={managerTasks} onOpenJob={onOpenJob} onOpenChat={onOpenChat} peers={peers.status?.peers ?? []} />
            )}
            {tab === "artifacts" && (
              <ArtifactsPanel
                project={project.name}
                busy={status.busy || runningTasks > 0}
                onOpenMission={openRun}
              />
            )}
            {tab === "models" && <ModelsPanel project={project} missions={missions} />}
            {tab === "runtime" && <RuntimePanel project={project} />}
            {tab === "operations" && <Operations usage={progress?.usage} key={project.name} project={project.name} status={status} tasks={managerTasks} missions={missions} onJob={onOpenJob} onWorker={onOpenChat} onMission={openRun}/>}
            {tab === "collab" && <Collaborators project={project.name} status={peers.status} reload={peers.reload} />}
            {tab === "memory" && <MemoryPanel key={project.name} project={project} />}
          </div>
        </section>
      </div>
    </div>
  );
};

/**
 * Git for this project: straight into the repository's workspace when it has one, a pick of them when
 * it has several, and the filtered repository list while they are still loading.
 */
const ProjectGitItem: React.FC<{
  project: string;
  onOpenGit: () => void;
  onOpenRepo?: (repoId: string) => void;
}> = ({ project, onOpenGit, onOpenRepo }) => {
  const repos = useAsync(
    () => bridge.gitRepos().then((all) => all.filter((r) => r.project === project)),
    [project],
    120_000,
  );
  if (!onOpenRepo || !repos || repos.length < 2) {
    const repo = repos?.[0];
    return (
      <DropdownMenuItem onSelect={() => repo && onOpenRepo ? onOpenRepo(repo.id) : onOpenGit()}>
        <GitBranch className="size-4" /> Git workspace
      </DropdownMenuItem>
    );
  }
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger><GitBranch className="size-4" /> Git repositories</DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-h-[60vh] overflow-y-auto">
        {repos.map((r) => (
          <DropdownMenuItem key={r.id} onSelect={() => onOpenRepo(r.id)}>
            {r.name}
            {r.summary?.branch && <span className="ml-2 font-mono text-[11px] text-muted-foreground">{r.summary.branch}</span>}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onOpenGit}>All repositories…</DropdownMenuItem>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
};

/* ------------------------------------------------------------------ shared bits */

const PanelBody: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="flex flex-col gap-4 px-4 pb-6 pt-4 [&>*]:shrink-0">{children}</div>
);

const Stat: React.FC<{ label: string; value: React.ReactNode }> = ({ label, value }) => (
  <div className="flex min-w-[72px] flex-col gap-1 rounded-lg border border-border bg-background px-3 py-2">
    <Label>{label}</Label>
    <span className="font-mono text-[18px] text-foreground">{value}</span>
  </div>
);

const Empty: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="px-4 py-6 text-center text-[12.5px] text-muted-foreground">{children}</div>
);

const STATE_ACCENT: Record<string, string> = {
  Planning: "bg-info",
  AwaitingApproval: "bg-warning",
  Running: "bg-primary",
  Validating: "bg-info",
  Review: "bg-violet",
  Completed: "bg-muted-foreground/40",
  Paused: "bg-warning",
  Cancelled: "bg-muted-foreground/30",
};

const SEGMENT: Record<string, string> = {
  Passed: "bg-primary",
  Skipped: "bg-primary/40",
  Executing: "bg-info animate-pulse",
  Judging: "bg-violet animate-pulse",
  Pending: "bg-muted",
};

/** One segment per milestone, coloured by its state: progress that also says what is happening. */
const MilestoneStrip: React.FC<{ mission: Mission }> = ({ mission }) => (
  <div className="flex gap-[3px]" aria-hidden="true">
    {mission.milestones.length === 0 && <div className="h-1.5 flex-1 rounded-full bg-muted" />}
    {mission.milestones.map((ms) => (
      <div key={ms.id} title={`${ms.title} · ${ms.state}`} className={cn("h-1.5 flex-1 rounded-full", SEGMENT[ms.state] ?? "bg-muted")} />
    ))}
  </div>
);

const ago = (iso: string) => formatAge(Math.max(0, Date.now() - new Date(iso).getTime()));

const MissionCard: React.FC<{ mission: Mission; onOpen: () => void }> = ({ mission, onOpen }) => {
  const passed = mission.milestones.filter((m) => m.state === "Passed" || m.state === "Skipped").length;
  const current = mission.milestones.find((m) => m.state === "Executing" || m.state === "Judging");
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group relative flex flex-col gap-2.5 overflow-hidden rounded-xl border border-border bg-card py-3 pl-5 pr-4 text-left transition-colors hover:border-primary/40 hover:bg-secondary/40"
    >
      <span className={cn("absolute inset-y-0 left-0 w-1", STATE_ACCENT[mission.state] ?? "bg-muted")} aria-hidden="true" />
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-foreground">{mission.title}</span>
        <Pill tone={MISSION_TONE[mission.state] ?? "mute"} dot live={mission.state === "Running"}>
          {mission.state === "AwaitingApproval" ? "Awaiting approval" : mission.state}
        </Pill>
      </div>
      <MilestoneStrip mission={mission} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10.5px] text-muted-foreground">
        <span>{passed}/{mission.milestones.length} milestones</span>
        {current && <span className="max-w-[200px] truncate text-info">{current.title}</span>}
        {mission.replans > 0 && <span className="text-warning">{mission.replans} re-plans</span>}
        <span className="ml-auto">{mission.cost > 0 && `$${mission.cost.toFixed(2)} · `}{ago(mission.updated)}</span>
      </div>
    </button>
  );
};

/* ------------------------------------------------------------------ tabs */

const OverviewPanel: React.FC<{
  project: string;
  status: Status;
  onOpenMission: (id: string) => void;
  onOpenFull: (id: string) => void;
  workers: ManagerTask[];
  onTasks: () => void;
  onAskManager: () => void;
}> = ({ project, status, workers, onTasks, onOpenMission, onOpenFull, onAskManager }) => {
  const passedMs = status.missions.flatMap((m) => m.milestones).filter((m) => m.state === "Passed");
  const firstTry = passedMs.length
    ? Math.round((passedMs.filter((m) => m.attempts <= 1).length / passedMs.length) * 100)
    : null;
  const approvals = status.missions.filter((m) => m.state === "AwaitingApproval" || m.state === "Paused");
  const activity = status.missions
    .flatMap((m) => (m.log ?? []).map((entry) => ({ ...entry, mission: m.title })))
    .sort((x, y) => y.at.localeCompare(x.at))
    .slice(0, 12);

  return (
    <PanelBody>
      {approvals.length > 0 && (
        <Card
          title="Needs you"
          meta={<Pill tone="warn">{approvals.length}</Pill>}
          className="border-warning/30"
          bodyClassName="divide-y divide-border/60"
        >
          {approvals.map((m) => (
            <div key={m.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1 basis-40">
                <div className="truncate text-[13px] font-medium text-foreground">{m.title}</div>
                <div className="text-[12px] text-muted-foreground">
                  {m.state === "Paused" ? missionHold(m)?.summary || m.pauseReason || "Paused" : "Planned and waiting for approval."}
                </div>
              </div>
              {m.state === "AwaitingApproval" ? (
                <PrimaryButton size="sm" onClick={() => void bridge.missionAction(m.id, "approve")}>Approve</PrimaryButton>
              ) : missionHold(m) ? null : (
                <GhostButton size="sm" onClick={() => void bridge.missionAction(m.id, "resume")}>Resume</GhostButton>
              )}
              <GhostButton size="sm" onClick={() => onOpenFull(m.id)}>{missionHold(m) ? "Review hold" : "Review"}</GhostButton>
              {m.state === "Paused" && (
                <GhostButton size="sm" title="Close this mission as finished, without running the rest" onClick={() => void bridge.missionAction(m.id, "complete")}>Mark done</GhostButton>
              )}
            </div>
          ))}
        </Card>
      )}

      {(status.followUp || !!status.otherChats) && (
        <Card title="Follow-up" bodyClassName="space-y-2 px-4 py-3 text-xs text-muted-foreground">
          {status.followUp && <div>{status.followUp}</div>}
          {!!status.otherChats && <div>{status.otherChats} other manager {status.otherChats === 1 ? "conversation is" : "conversations are"} running</div>}
        </Card>
      )}
      {(workers.length > 0 || status.runningJobs.some(job=>!status.live.some(m=>m.currentJob?.jobId===job.id))) && (
        <Card title="In progress" actions={<GhostButton size="sm" onClick={onTasks}>View tasks</GhostButton>} bodyClassName="divide-y divide-border/60">
          {workers.map(task => (
            <div key={task.id} className="flex min-w-0 flex-col gap-2 px-4 py-3">
              <span className="text-[13px] font-medium">{task.title}</span>
              <TaskChecklist task={task}/>
            </div>
          ))}
          {status.runningJobs.filter(job=>!status.live.some(m=>m.currentJob?.jobId===job.id)).map(job=>(
            <div key={job.id} className="px-4 py-3 text-[13px]">
              {job.planTitle || job.type}
              <StagePath stages={jobStages(job)} label="stages"/>
            </div>
          ))}
        </Card>
      )}
      <HostedCard project={project} />

      {status.attention.length > 0 && approvals.length === 0 && (
        <ul className="m-0 flex list-none flex-col gap-1.5 rounded-xl border border-border bg-card p-3.5 text-[12.5px] text-muted-foreground">
          {status.attention.slice(0, 4).map((line) => (
            <li key={line} className="flex gap-2">
              <span className="mt-1.5 text-warning"><Dot /></span>
              {line}
            </li>
          ))}
        </ul>
      )}

      {!status.busy && !status.followUp && !workers.length && status.live.length === 0 && approvals.length === 0 && (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border px-6 py-10 text-center">
          <span className="text-[13px] text-muted-foreground">Nothing is running. Tell the manager what you want built.</span>
          <GhostButton size="sm" className="lg:hidden" onClick={onAskManager}>Talk to manager</GhostButton>
        </div>
      )}

      {status.live.map((m) => (
        <Card
          key={m.id}
          title={m.title}
          meta={<Pill tone={MISSION_TONE[m.state] ?? "mute"} dot live={m.state === "Running"}>{m.state}</Pill>}
          actions={<GhostButton size="sm" onClick={() => onOpenMission(m.id)}>Open</GhostButton>}
          bodyClassName="gap-3 p-4"
        >
          <MissionGraph mission={m} compact />
        </Card>
      ))}

      {status.missions.length > 0 && <div className="flex flex-wrap gap-2">
        {firstTry !== null && <Stat label="First-try pass" value={`${firstTry}%`} />}
        {status.cost > 0 && (
          <Stat label="Avg mission" value={`$${(status.cost / status.missions.length).toFixed(2)}`} />
        )}
        <Stat label="Missions done" value={status.missions.filter((m) => m.state === "Completed").length} />
      </div>}

      {activity.length > 0 && (
        <Card title="Activity" bodyClassName="px-4 py-2">
          <ol className="m-0 flex list-none flex-col p-0">
            {activity.map((entry, i) => (
              <li key={`${entry.at}-${i}`} className="relative flex gap-3 py-2 pl-4 text-[12.5px]">
                <span className="absolute left-0 top-[15px] size-1.5 rounded-full bg-border" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <div className="text-foreground">{entry.message}</div>
                  <div className="truncate font-mono text-[10.5px] text-muted-foreground">{entry.mission}</div>
                </div>
                <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">{ago(entry.at)}</span>
              </li>
            ))}
          </ol>
        </Card>
      )}
    </PanelBody>
  );
};

type MissionFilter = "active" | "attention" | "done" | "cancelled" | "all";

const FILTERS: { value: MissionFilter; label: string; test: (m: Mission) => boolean }[] = [
  { value: "active", label: "Active", test: (m) => isLiveMission(m) },
  { value: "attention", label: "Needs you", test: (m) => m.state === "AwaitingApproval" || m.state === "Paused" },
  { value: "done", label: "Done", test: (m) => m.state === "Completed" },
  { value: "cancelled", label: "Cancelled", test: (m) => m.state === "Cancelled" },
  { value: "all", label: "All", test: () => true },
];

const MissionsPanel: React.FC<{ project: ProjectSummary; missions: Mission[]; onOpen: (id: string) => void }> = ({
  project,
  missions,
  onOpen,
}) => {
  const [filter, setFilter] = React.useState<MissionFilter>("active");
  const mine = React.useMemo(() => missions.filter((m) => m.project === project.name), [missions, project.name]);
  const counts = (test: (m: Mission) => boolean) => mine.filter(test).length;
  const active = FILTERS.find((f) => f.value === filter) ?? FILTERS[0];
  const shown = mine.filter(active.test).sort((a, b) => b.updated.localeCompare(a.updated));

  return (
    <PanelBody>
      <div className="flex flex-wrap gap-1.5">
        {FILTERS.map((f) => (
          <button
            key={f.value}
            type="button"
            onClick={() => setFilter(f.value)}
            aria-pressed={filter === f.value}
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-[12px] transition-colors",
              filter === f.value
                ? "border-primary/50 bg-primary/12 text-foreground"
                : "border-border text-muted-foreground hover:text-foreground",
            )}
          >
            {f.label}
            <span className="font-mono text-[10.5px] text-muted-foreground">{counts(f.test)}</span>
          </button>
        ))}
      </div>

      {shown.length === 0 && (
        <div className="rounded-xl border border-dashed border-border px-6 py-10 text-center text-[12.5px] text-muted-foreground">
          {mine.length === 0 ? "No missions yet. Ask the manager to start one." : `No ${active.label.toLowerCase()} missions.`}
        </div>
      )}
      <div className="flex flex-col gap-2.5">
        {shown.map((m) => (
          <MissionCard key={m.id} mission={m} onOpen={() => onOpen(m.id)} />
        ))}
      </div>
    </PanelBody>
  );
};

/** Finished manager tasks listed under the running ones. */
const RECENT_FINISHED_TASKS = 3;

/** Starts a worker task straight away, with no manager turn: the "me and ten agents" lane. */
const QuickTask: React.FC<{ project: string }> = ({ project }) => {
  const [prompt, setPrompt] = React.useState("");
  const [agent, setAgent] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const start = async () => {
    if (!prompt.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      await bridge.startManagerTask(project, { prompt, agent: agent || undefined });
      setPrompt("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="New task" meta={<span className="text-[11px] text-muted-foreground">Starts an agent now, no manager</span>}>
      <div className="flex flex-col gap-2 px-4 py-3">
        <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={3} placeholder="What should it do, and how do you know it is done?"
          onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void start(); }}
          data-testid="quick-task-input" className="w-full rounded-md border border-border bg-background px-3 py-2 text-[13px]" />
        <div className="flex items-center gap-2">
          <select value={agent} onChange={(e) => setAgent(e.target.value)} data-testid="quick-task-agent"
            className="rounded-md border border-border bg-background px-2 py-1 text-[12px]">
            <option value="">Project default</option>
            <option value="claude">Claude</option>
            <option value="codex">Codex</option>
          </select>
          <span className="min-w-0 flex-1 truncate text-[11.5px] text-destructive">{error}</span>
          <PrimaryButton onClick={() => void start()} disabled={busy || !prompt.trim()}>{busy ? "Starting" : "Start task"}</PrimaryButton>
        </div>
      </div>
    </Card>
  );
};

const TasksPanel: React.FC<{
  project: string;
  status: Status;
  managerTasks: ManagerTask[];
  onOpenJob: (id: string) => void;
  onOpenChat?: (sessionId: string) => void;
  peers?: PeerEntry[];
}> = ({ project, status, managerTasks, onOpenJob, onOpenChat, peers = [] }) => {
  // What is running comes first, newest on top; under it only the last few that finished.
  const newest = (a: ManagerTask, b: ManagerTask) =>
    (b.finishedAt ?? b.createdAt).localeCompare(a.finishedAt ?? a.createdAt);
  const running = managerTasks.filter((t) => !t.finishedAt).sort(newest);
  const finished = managerTasks.filter((t) => t.finishedAt).sort(newest);
  const shown = [...running, ...finished.slice(0, RECENT_FINISHED_TASKS)];
  const hidden = finished.length - Math.min(finished.length, RECENT_FINISHED_TASKS);
  const theirs = peers.flatMap((p) => (p.feed?.tasks ?? []).map((t) => ({ who: p.feed?.name || p.peer.name, task: t })));
  return (
  <PanelBody>
    <QuickTask project={project} />
    <Card
      title="Worker tasks"
      meta={<Pill tone={running.length > 0 ? "ok" : undefined}>{running.length} running</Pill>}
      bodyClassName="divide-y divide-border/60"
    >
      {managerTasks.length === 0 && <Empty>No tasks. Small jobs the manager hands straight to an agent show up here.</Empty>}
      {shown.map((task) => {
        const isRunning = !task.finishedAt;
        const recorded = projectUsage([],[],task.usage);
        const since = Date.now() - new Date(task.finishedAt ?? task.createdAt).getTime();
        return (
          <div key={task.id} className="flex min-w-0 flex-col gap-2.5 px-4 py-3">
            <button type="button" onClick={() => onOpenChat?.(task.sessionId)} disabled={!onOpenChat}
              data-testid={`manager-task-${task.id}`} className="flex w-full items-start gap-3 text-left enabled:hover:text-primary">
              <span className="min-w-0 flex-1 text-[13px] font-medium">{task.title}</span>
              <Pill tone={task.needsInput || task.stopped ? "warn" : isRunning ? "ok" : "mute"} dot live={isRunning && !task.needsInput}>
                {task.needsInput ? "Needs input" : task.stopped ? "Stopped" : isRunning ? "Running" : "Finished"}
              </Pill>
            </button>
            {isRunning ? <TaskChecklist task={task}/> : <details>
              <summary className="cursor-pointer text-xs text-muted-foreground">Task details</summary>
              <TaskChecklist task={task}/>
              {task.stopped && <p className="text-xs text-warning">{task.stopped}</p>}
            </details>}
            <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
              <span className="min-w-0 flex-1 truncate" title={task.branch}>{task.branch || "Existing checkout"}</span>
              {task.usage && <span>{recorded.amount || recorded.tokenText}</span>}
              <span>{isRunning ? "Started" : "Finished"} {formatAge(since)} ago</span>
            </div>
            {!isRunning && task.ownWorktree && (
              <div className="flex items-center gap-2">
                <span className="flex-1 text-[11px] text-warning">Worktree pending cleanup</span>
                <GhostButton size="sm" onClick={() => void bridge.settleManagerTask(project, task.id).catch(() => undefined)}>Settle</GhostButton>
              </div>
            )}
          </div>
        );
      })}
      {hidden > 0 && (
        <div className="px-4 py-2 text-center text-[11.5px] text-muted-foreground">
          {hidden} older finished task{hidden === 1 ? "" : "s"} not shown
        </div>
      )}
    </Card>
    {theirs.length > 0 && (
      <Card title="Collaborators' tasks" meta={<Pill tone="ok">{theirs.length} running</Pill>} bodyClassName="divide-y divide-border/60">
        {theirs.map(({ who, task }) => (
          <div key={`${who}-${task.id}`} className="flex min-w-0 items-center gap-2 px-4 py-1.5" data-testid={`peer-task-${task.id}`}>
            <Avatar name={who} className="size-5 text-[9px]" />
            <span className="min-w-0 flex-1 truncate text-[12px] text-foreground" title={task.title}>{task.title}</span>
            {task.branch && <span className="max-w-[30%] truncate font-mono text-[10.5px] text-muted-foreground" title={task.branch}>{task.branch}</span>}
            <span className="shrink-0 text-[10.5px] text-muted-foreground">{who}</span>
          </div>
        ))}
      </Card>
    )}
    <Card title="Manager and jobs" meta={<Pill>{status.taskCount}</Pill>} bodyClassName="divide-y divide-border/60">
      {status.taskCount === 0 && <Empty>Nothing running.</Empty>}
      {status.managerWorking && (
        <div className="flex items-center gap-2.5 px-4 py-2.5">
          <span className="text-success"><Dot live /></span>
          <span className="min-w-0 flex-1 truncate text-[12.5px] text-foreground">Manager is working in chat</span>
          <Pill tone="ok" dot live>Running</Pill>
        </div>
      )}
      {status.runningJobs.map((job) => (
        <button
          key={job.id}
          type="button"
          onClick={() => onOpenJob(job.id)}
          className="flex items-center gap-2.5 px-4 py-2.5 text-left hover:bg-secondary/50"
        >
          <SquareTerminal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-[12.5px] text-foreground">
            {job.planTitle ?? job.prompt ?? job.type}
            <StagePath stages={jobStages(job)} label="stages"/>
          </span>
          {job.provider && (
            <span className="max-w-[28%] truncate font-mono text-[10.5px] text-muted-foreground">
              {[job.provider, job.model].filter(Boolean).join(" · ")}
            </span>
          )}
          <Pill tone={job.status === "Running" ? "ok" : "mute"} dot live={job.status === "Running"}>
            {job.status}
          </Pill>
        </button>
      ))}
    </Card>
  </PanelBody>
  );
};

const RuntimePanel: React.FC<{ project: ProjectSummary }> = ({ project }) => {
  const forwards = usePortForwards();
  const docker = useAsync<ProjectDocker>(() => bridge.getProjectDocker(project.name), [project.name]);
  return (
    <PanelBody>
      <Card title="Ports" meta={<Network className="size-3.5 text-muted-foreground" aria-hidden="true" />} bodyClassName="divide-y divide-border/60">
        {forwards.length === 0 && <Empty>No forwarded ports.</Empty>}
        {forwards.map((f) => (
          <div key={f.remotePort} className="flex items-center gap-3 px-4 py-2.5 font-mono text-[12px]">
            <span className="text-foreground">:{f.remotePort}</span>
            <span className="text-muted-foreground">{f.forwarded ? `→ localhost:${f.localPort}` : "local"}</span>
          </div>
        ))}
      </Card>
      <Card title="Docker" meta={<Box className="size-3.5 text-muted-foreground" aria-hidden="true" />} bodyClassName="divide-y divide-border/60">
        {docker && !docker.available && (
          <div className="flex flex-col gap-1 px-4 py-5 text-[12.5px]">
            <span className="text-foreground">Docker isn't reachable from the daemon.</span>
            <span className="text-muted-foreground">{docker.reason || "Docker is not available."}</span>
          </div>
        )}
        {docker?.available && docker.containers.length === 0 && <Empty>No containers for this project.</Empty>}
        {docker?.containers.map((c) => (
          <div key={c.id} className="flex items-center gap-3 px-4 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12.5px] text-foreground">{c.name}</div>
              <div className="truncate font-mono text-[10.5px] text-muted-foreground">{c.image} {c.ports}</div>
            </div>
            <Pill tone={c.state === "running" ? "ok" : "mute"} dot live={c.state === "running"}>{c.state}</Pill>
          </div>
        ))}
      </Card>
    </PanelBody>
  );
};

const MemoryPanel: React.FC<{ project: ProjectSummary }> = ({ project }) => {
  const [revision,refresh] = React.useReducer(n=>n+1,0);
  const memory = useAsync<ProjectMemoryEntry[]>(() => bridge.listProjectMemory(project.name), [project.name,revision], 60_000);
  return (
    <PanelBody>
      <Card title="Memory" meta={<Brain className="size-3.5 text-muted-foreground" aria-hidden="true" />} bodyClassName="divide-y divide-border/60">
        <MemoryEditor project={project.name} files={memory?.map(m=>m.fileName)??[]} refresh={refresh}/>
        {memory && memory.length === 0 && <Empty>No memory files yet.</Empty>}
        {memory?.map((m) => (
          <div key={m.fileName} className="flex items-baseline gap-3 px-4 py-2.5">
            <span className="shrink-0 text-[12.5px] text-foreground">{m.title || m.fileName}</span>
            <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground">{m.snippet}</span>
          </div>
        ))}
      </Card>
    </PanelBody>
  );
};

/* ------------------------------------------------------------- manager chat */

/** A tab's "working" dot. It listens to the chat store itself, so a streaming reply re-renders only it. */
const WorkingDot: React.FC<{ session: string }> = ({ session }) => {
  const working = React.useSyncExternalStore(
    (listener) => chatStore.subscribe(listener),
    () => chatStore.isSessionGenerating(session),
  );
  return working ? (
    <span className="text-success" title="Working">
      <Dot live />
    </span>
  ) : null;
};

/** Each project's managers as last seen, so coming back to a project shows its chat at once. */
const knownManagers = new Map<string, { mainId: string; tabs: ManagerTab[] }>();

const requestManager = (name: string) => ({
  main: bridge.getProjectManager(name),
  tabs: bridge.listManagerTabs(name).catch(() => null),
});
const pendingManagers = new Map<string, ReturnType<typeof requestManager>>();

function managerDetails(name: string) {
  const pending = pendingManagers.get(name);
  if (pending) return pending;
  const request = requestManager(name);
  pendingManagers.set(name, request);
  void Promise.allSettled([request.main, request.tabs]).then(() => {
    if (pendingManagers.get(name) === request) pendingManagers.delete(name);
  });
  return request;
}

export const ManagerChat: React.FC<{
  activity: React.ReactNode;
  project: ProjectSummary;
  onOpenPlan: (planId: string) => void;
  draft?: { text: string; token: number };
  tasks?: ManagerTask[];
  onWorker?: (sessionId: string) => void;
}> = ({ project, onOpenPlan, draft, activity, tasks = [], onWorker }) => {
  const [error, setError] = React.useState<string | null>(null);
  const [ready, setReady] = React.useState(false);
  const [mainId, setMainId] = React.useState<string | null>(null);
  const [tabs, setTabs] = React.useState<ManagerTab[]>([]);
  /** "main" or a tab's id. */
  const [active, setActive] = React.useState<string>("main");
  const renameRequested = React.useRef<string | null>(null);
  const [renaming, setRenaming] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const openTabs = tabs.filter((t) => !t.closedAt);
  const closedTabs = tabs.filter((t) => t.closedAt).reverse();
  const activeTab = openTabs.find((t) => t.id === active);
  const sessionId = active === "main" ? mainId : (activeTab?.sessionId ?? mainId);

  const fail = (e: unknown) => setError(describeBridgeError(e));

  const revision = React.useRef(0);
  const mainSession = React.useRef<string | null>(null);
  const [attempt, retry] = React.useReducer((n: number) => n + 1, 0);
  const show = React.useCallback(
    async (tab: string, session: string, refresh = false) => {
      const current = ++revision.current;
      setError(null);
      const select = async (key: string, id: string) => {
        if (!id) throw new Error("The manager has no conversation ID.");
        setActive(key);
        setReady(chatStore.hasOpened(id));
        await chatStore.selectSession(id);
        if (current !== revision.current) return;
        let state = chatStore.getState();
        if (!state.error && (state.activeSession?.id !== id || state.activeSessionId !== id)) {
          // Something else (the conversation list refreshing) may have taken the selection just then.
          await chatStore.selectSession(id);
          if (current !== revision.current) return;
          state = chatStore.getState();
        }
        if (state.activeSession?.id !== id || state.activeSessionId !== id) {
          throw new Error(state.error || `Conversation unavailable (wanted ${id}, have ${state.activeSession?.id ?? "none"})`);
        }
        rememberTab(project.name, key);
        setReady(true);
        if (refresh) void chatStore.fetchSessions();
      };
      try {
        await select(tab, session);
      } catch (e) {
        if (current !== revision.current) return;
        setReady(false);
        if (tab !== "main" && mainSession.current) {
          rememberTab(project.name, "main");
          try {
            await select("main", mainSession.current);
          } catch (fallbackError) {
            if (current === revision.current) {
              setReady(false);
              setError(describeBridgeError(fallbackError));
            }
            return;
          }
        }
        if (current === revision.current) setError(describeBridgeError(e));
      }
    },
    [project.name],
  );

  React.useEffect(() => {
    let live = true;
    const name = project.name;
    const known = knownManagers.get(name);
    const last = rememberedTab(name);
    const previous = known?.tabs.find((t) => t.id === last && !t.closedAt);
    const cached = previous?.sessionId ?? known?.mainId;
    const openCached = cached && chatStore.hasOpened(cached);
    setError(null);
    setReady(false);
    void chatStore.connect().catch(() => undefined);
    if (known && openCached) {
      mainSession.current = known.mainId;
      setMainId(known.mainId);
      setTabs(known.tabs);
      void show(previous?.id ?? "main", cached);
    }
    const initial = revision.current;
    const { main, tabs: listing } = managerDetails(name);
    void main.then(async ({ id }) => {
      if (!live || initial !== revision.current) return;
      mainSession.current = id;
      setMainId(id);
      void chatStore.init().catch(() => undefined);
      // Only a remembered secondary manager needs the list to resolve its session.
      if ((!last || last === "main") && (!openCached || id !== cached)) {
        void show("main", id);
      }
      const expected = revision.current;
      const list = await listing;
      if (!live || expected !== revision.current) return;
      const available = list ?? known?.tabs ?? [];
      setTabs(available);
      if (last && last !== "main") {
        const target = available.find((t) => t.id === last && !t.closedAt);
        const session = target?.sessionId ?? id;
        if (!openCached || session !== cached) void show(target?.id ?? "main", session);
      }
    }).catch((e) => {
      if (live && !openCached && initial === revision.current) fail(e);
    });
    return () => {
      live = false;
      revision.current++;
    };
  }, [project.name, show, attempt]);

  // A floating manager's expand button asking for one of this project's managers.
  React.useEffect(
    () =>
      subscribeManagerTabRequests(({ project: p, tab }) => {
        if (p !== project.name || !mainId) return;
        const target = tabs.find((t) => t.id === tab && !t.closedAt);
        if (target) void show(target.id, target.sessionId);
        else if (tab === "main") void show("main", mainId);
      }),
    [project.name, mainId, tabs, show],
  );

  React.useEffect(() => {
    if (!ready || !mainId) return;
    knownManagers.delete(project.name);
    knownManagers.set(project.name, { mainId, tabs });
    if (knownManagers.size > 20) knownManagers.delete(knownManagers.keys().next().value!);
  }, [ready, mainId, tabs, project.name]);

  const minimise = () => {
    if (!sessionId) return;
    supportDock.dock({
      kind: "manager",
      id: sessionId,
      project: project.name,
      tab: activeTab ? activeTab.id : "main",
      title: activeTab ? activeTab.title : "Main",
    });
  };

  const addTab = async (plain = false) => {
    if (busy) return;
    setBusy(true);
    const initial = revision.current;
    try {
      const tab = await bridge.openManagerTab(project.name, undefined, plain);
      if (!tab?.id || !tab.sessionId) throw new Error("The server returned an incomplete conversation.");
      setTabs((all) => [...all, tab]);
      if (initial === revision.current) await show(tab.id, tab.sessionId, true);
    } catch (e) {
      if (initial === revision.current) fail(e);
    } finally {
      setBusy(false);
    }
  };

  const [goal, setGoal] = React.useState("");
  const handOver = async (tab: ManagerTab) => {
    if (busy || !goal.trim()) return;
    setBusy(true);
    try {
      const done = await bridge.updateManagerTab(project.name, tab.id, "handoff", undefined, goal.trim());
      setTabs((all) => all.map((t) => (t.id === tab.id ? done : t)));
      setGoal("");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const closeTab = async (tab: ManagerTab) => {
    try {
      const closed = await bridge.updateManagerTab(project.name, tab.id, "close");
      setTabs((all) => all.map((t) => (t.id === tab.id ? closed : t)));
      if (active === tab.id && mainId) {
        // The neighbour to the left, as a browser does; the main manager when there is none.
        const i = openTabs.findIndex((t) => t.id === tab.id);
        const next = openTabs[i - 1];
        if (next) await show(next.id, next.sessionId);
        else await show("main", mainId);
      }
    } catch (e) {
      fail(e);
    }
  };

  const reopenTab = async (tab: ManagerTab) => {
    try {
      const open = await bridge.updateManagerTab(project.name, tab.id, "reopen");
      // Back where it would have been, by when it was made.
      setTabs((all) => all.map((t) => (t.id === tab.id ? open : t)));
      await show(open.id, open.sessionId, true);
    } catch (e) {
      fail(e);
    }
  };

  const renameTab = async (tab: ManagerTab, title: string) => {
    setRenaming(null);
    const name = title.trim();
    if (!name || name === tab.title) return;
    try {
      const renamed = await bridge.updateManagerTab(project.name, tab.id, "rename", name);
      setTabs((all) => all.map((t) => (t.id === tab.id ? renamed : t)));
    } catch (e) {
      fail(e);
    }
  };

  /** `/clear` starts this tab's conversation over: the session is replaced, briefing included. */
  const onCommand = React.useCallback(
    async (text: string): Promise<boolean> => {
      if (text.trim().toLowerCase() !== "/clear") return false;
      const id = sessionId;
      if (!id) return true;
      try {
        if (chatStore.isSessionGenerating(id)) await chatStore.cancelGeneration();
        await chatStore.deleteSession(id);
        forgetPreview(project.name,activeTab?.id??"main");
        if (activeTab) {
          // Reopening a tab whose conversation is gone briefs a fresh one under the same id.
          await bridge.updateManagerTab(project.name, activeTab.id, "reopen");
          await show(activeTab.id, activeTab.sessionId, true);
        } else {
          const fresh = await bridge.getProjectManager(project.name);
          mainSession.current = fresh.id;
          setMainId(fresh.id);
          await show("main", fresh.id, true);
        }
      } catch (e) {
        fail(e);
      }
      return true;
    },
    [project.name, sessionId, activeTab, show],
  );

  usePreview(project.name,active,sessionId,ready);
  const alert = error && (
    <div role="alert" className="flex shrink-0 items-center gap-3 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-[13px]">
      <span className="min-w-0 flex-1 break-words">{error}</span>
      {ready ? (
        <button type="button" aria-label="Dismiss manager error" onClick={() => setError(null)}><X className="size-4" /></button>
      ) : (
        <button type="button" className="shrink-0 underline" onClick={() => {
          if (mainId) void show("main", mainId);
          else {
            rememberTab(project.name, "main");
            pendingManagers.delete(project.name);
            retry();
          }
        }}>Retry main conversation</button>
      )}
    </div>
  );
  if (!mainId) return alert || <PreviewPane name={project.name}/>;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border/70 px-3 py-2">
        {activeTab && renaming === activeTab.id ? (
          <input
            key={activeTab.id}
            autoFocus
            defaultValue={activeTab.title}
            aria-label="Conversation name"
            className="min-w-0 rounded-md border border-border bg-background px-2 py-1 text-xs"
            onBlur={(e) => void renameTab(activeTab, e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") setRenaming(null);
            }}
          />
        ) : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label="Switch manager conversation"
                className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-xs font-medium hover:bg-muted">
                <WorkingDot session={sessionId ?? mainId} />
                <span className="truncate">{activeTab?.title ?? "Main conversation"}</span>
                <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-[50vh] max-w-[80vw] overflow-auto"
              onCloseAutoFocus={(event) => {
                if (!renameRequested.current) return;
                event.preventDefault();
                setRenaming(renameRequested.current);
                renameRequested.current = null;
              }}>
              {[{id: "main", title: "Main conversation", sessionId: mainId}, ...openTabs].map(t => (
                <DropdownMenuItem key={t.id} data-testid={`manager-tab-${t.id}`}
                  onSelect={() => void show(t.id, t.sessionId)} className={cn(t.id === active && "bg-muted")}>
                  <WorkingDot session={t.sessionId} /><span className="truncate">{t.title}</span>
                  {t.id !== "main" && (
                    <button type="button" aria-label={`Close ${t.title}`} data-testid={`manager-tab-close-${t.id}`}
                      className="ml-auto grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:bg-background hover:text-foreground"
                      onClick={(e) => { e.preventDefault(); e.stopPropagation(); void closeTab(t as ManagerTab); }}>
                      <X className="size-3" aria-hidden="true" />
                    </button>
                  )}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={busy} data-testid="manager-tab-new" onSelect={() => void addTab()}>
                <Plus className="mr-2 size-3.5"/>New conversation
              </DropdownMenuItem>
              <DropdownMenuItem disabled={busy} data-testid="manager-tab-new-plain" onSelect={() => void addTab(true)}>
                <Plus className="mr-2 size-3.5"/>New plain chat (just Claude Code)
              </DropdownMenuItem>
              {activeTab && <>
                <DropdownMenuItem onSelect={() => { renameRequested.current = activeTab.id; }}>
                  <Pencil className="mr-2 size-3.5"/>Rename conversation
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void closeTab(activeTab)}>
                  <X className="mr-2 size-3.5"/>Close conversation
                </DropdownMenuItem>
              </>}
              {closedTabs.length > 0 && (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger><History className="mr-2 size-3.5"/>Reopen conversation</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="max-h-72 max-w-[65vw] overflow-auto">
                    {closedTabs.map(t => (
                      <DropdownMenuItem key={t.id} onSelect={() => void reopenTab(t)}>
                        <span className="truncate">{t.title}</span>
                        <span className="ml-3 text-[11px] text-muted-foreground">{t.closedAt ? ago(t.closedAt)+" ago" : ""}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <span className="ml-auto" />
        <button
          type="button"
          aria-label="Minimise this manager"
          title="Minimise to a bubble: it floats in the corner on every page"
          data-testid="manager-minimise"
          disabled={!ready}
          onClick={minimise}
          className="grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <Minus className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      {alert}
      {activity}
      {activeTab?.plain && ready && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border/70 bg-card/60 px-3 py-2" data-testid="plain-handoff">
          <input value={goal} onChange={(e) => setGoal(e.target.value)} aria-label="What to get done while you are away"
            placeholder="Leaving? Say what to get done and it carries on as the manager"
            onKeyDown={(e) => { if (e.key === "Enter") void handOver(activeTab); }}
            className="h-8 min-w-0 flex-1 rounded-md border border-border/80 bg-background px-2.5 text-[12.5px] outline-none placeholder:text-muted-foreground focus:border-primary/60" />
          <button type="button" disabled={busy || !goal.trim()} onClick={() => void handOver(activeTab)}
            className="h-8 shrink-0 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground disabled:opacity-50">
            Carry on without me
          </button>
        </div>
      )}
      {ready && <TaskChips tasks={tasks} onOpen={onWorker} />}
      {!ready ? (error ? null : <PreviewPane name={project.name} tab={active}/>) : <ChatView
        key={sessionId ?? "main"}
        embedded
        onOpenPlan={onOpenPlan}
        greeting={activeTab ? `${activeTab.title} · ${project.name}` : `Manager · ${project.name}`}
        headline="What should we build?"
        hideMessage={isManagerNote}
        onCommand={onCommand}
        commands={MANAGER_COMMANDS}
        mentions={MANAGER_MENTIONS}
        samplePrompts={MANAGER_PROMPTS}
        draftPrompt={active === "main" ? draft : undefined}
      />}
    </div>
  );
};

/** The manager's tasks as chips in the chat: running first, then the latest finished. Click one to open its thread. */
const TaskChips: React.FC<{ tasks: ManagerTask[]; onOpen?: (sessionId: string) => void }> = ({ tasks, onOpen }) => {
  const newest = (a: ManagerTask, b: ManagerTask) => (b.finishedAt ?? b.createdAt).localeCompare(a.finishedAt ?? a.createdAt);
  const shown = [
    ...tasks.filter((t) => !t.finishedAt).sort(newest),
    ...tasks.filter((t) => t.finishedAt).sort(newest).slice(0, 4),
  ];
  if (shown.length === 0) return null;
  return (
    <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border/70 px-3 py-1.5" data-testid="manager-task-chips" aria-label="Tasks">
      <span className="shrink-0 text-[11px] text-muted-foreground">Tasks</span>
      {shown.map((t) => {
        const running = !t.finishedAt;
        const state = t.needsInput ? "needs input" : t.stopped ? "stopped" : running ? "running" : "done";
        return (
          <button key={t.id} type="button" disabled={!onOpen} onClick={() => onOpen?.(t.sessionId)} title={`${t.title} (${state})`}
            data-testid={`task-chip-${t.id}`}
            className="flex max-w-[16rem] shrink-0 items-center gap-1.5 rounded-full border border-border/80 bg-background px-2.5 py-1 text-[11.5px] enabled:hover:border-primary/60 enabled:hover:text-primary">
            <span className={cn("size-1.5 shrink-0 rounded-full", t.needsInput || t.stopped ? "bg-amber-500" : running ? "animate-pulse bg-emerald-500" : "bg-muted-foreground/50")} />
            <span className="truncate">{t.title}</span>
            {t.needsInput && <span className="shrink-0 text-amber-600 dark:text-amber-400">needs input</span>}
          </button>
        );
      })}
    </div>
  );
};

/**
 * What the manager did while nobody was asking: the patrol, its wake-ups, worker reports. Those turns
 * stay out of the chat, so this is where to look when you want to know; it never asks for attention.
 */
const ActivityItem: React.FC<{ project: string }> = ({ project }) => {
  const [open, setOpen] = React.useState(false);
  const log = useAsync(() => (open ? bridge.getManagerActivity(project).catch(() => null) : Promise.resolve(null)), [project, open], 30_000);
  return (
    <DropdownMenuSub open={open} onOpenChange={setOpen}>
      <DropdownMenuSubTrigger data-testid="project-manager-activity">
        <History className="size-4" /> Background history
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-h-[60vh] w-[min(380px,80vw)] overflow-y-auto p-1.5">
        {!log ? (
          <div className="px-2 py-3 text-[12px] text-muted-foreground">Loading…</div>
        ) : log.entries.length === 0 ? (
          <div className="px-2 py-3 text-[12px] text-muted-foreground">Nothing done in the background yet.</div>
        ) : (
          log.entries.map((e, i) => (
            <div key={`${e.at}-${i}`} className="flex flex-col gap-0.5 rounded-md px-2 py-1.5 hover:bg-secondary/60">
              <div className="flex items-center gap-1.5 text-[10.5px] text-muted-foreground">
                <span className="font-mono">{formatAge(Date.now() - Date.parse(e.at))}</span>
                <span className="truncate">· {e.trigger}</span>
                {!e.quiet && <span className="ml-auto shrink-0 text-primary">told you</span>}
              </div>
              <div className="text-[12px] leading-snug text-foreground">{e.summary}</div>
            </div>
          ))
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
};

/** The operator's open pull requests in this project (theirs, or waiting on their review), opened on GitHub. */
const MyPrsItem: React.FC<{ prs: Awaited<ReturnType<typeof bridge.getMyPullRequests>> | null }> = ({ prs }) => {
  if (!prs?.url) return null;
  const waiting = prs.pullRequests.filter((p) => p.why === "review").length;
  return (
    <DropdownMenuItem
      onSelect={() => void openUrl(prs.url!)}
      title={
        prs.count === 0
          ? "No open pull requests of yours or waiting on your review"
          : prs.pullRequests.map((p) => `#${p.number} ${p.title}${p.why === "review" ? " (review requested)" : ""}`).join("\n")
      }
      data-testid="project-my-prs"
    >
      <GitPullRequest className="size-3.5" aria-hidden="true" />
      <span>My pull requests</span>
      <span className={cn("ml-auto rounded-full px-1.5 font-mono text-[10.5px]", waiting > 0 ? "bg-primary/20 text-primary" : "bg-secondary text-muted-foreground")}>
        {prs.count}
      </span>
    </DropdownMenuItem>
  );
};
