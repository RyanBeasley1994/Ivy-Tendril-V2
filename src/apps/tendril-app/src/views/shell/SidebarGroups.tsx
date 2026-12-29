import { useWakeWord } from "../../state/wakeWord";
import React from "react";
import { ivyColorVar } from "@ivy-interactive/components";
import {
  ChevronRight,
  Orbit,
  FolderPlus,
  MoreHorizontal,
  Plus,
  Search,
  X,
  ListFilter,
  Check,
  Folder,
  FolderOpen,
  Inbox,
} from "lucide-react";
import { cn } from "@ivy-interactive/components/ui";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@ivy-interactive/components/ui";
import type { Job, ProjectSummary } from "../../types/api";
import { bridge } from "../../api/bridge";
import { projectStatus } from "../../utils/projectStatus";
import { useMissions } from "../projects/ProjectsHomeView";
import { useManagerActivity } from "../../state/managerActivity";
import { useManagerUnread } from "../../state/managerUnread";
import { usePointerDrag } from "../../hooks/usePointerDrag";

/**
 * The sidebar's project groups: the operator's own folders of projects, for getting to the ones they
 * work on in a click. A project shows a dot while its manager or its work is running, and turns amber
 * with a count when its manager needs the operator. Projects in no group sit under "Other projects".
 *
 * Saved per device in the app's UI state (`ui_state.json` on desktop, local storage in a browser).
 */

interface Group {
  id: string;
  name: string;
  projects: string[];
  collapsed?: boolean;
  /** One of {@link GROUP_COLORS}; none when unset. */
  color?: string;
}

/** What a group can be coloured, from the app's palette. */
const GROUP_COLORS: { name: string; value: string }[] = [
  { name: "Blue", value: "#1b92ff" },
  { name: "Teal", value: "#2dd4bf" },
  { name: "Green", value: "#4ade9d" },
  { name: "Amber", value: "#fbbf24" },
  { name: "Orange", value: "#fb923c" },
  { name: "Red", value: "#ff8a8a" },
  { name: "Pink", value: "#f472b6" },
  { name: "Violet", value: "#a78bfa" },
];

/** The menu components a group's options render through: the ⋯ dropdown and the right-click menu. */
interface MenuKit {
  Item: React.ElementType;
  Sub: React.ElementType;
  SubTrigger: React.ElementType;
  SubContent: React.ElementType;
  Separator: React.ElementType;
}
const DROPDOWN: MenuKit = {
  Item: DropdownMenuItem,
  Sub: DropdownMenuSub,
  SubTrigger: DropdownMenuSubTrigger,
  SubContent: DropdownMenuSubContent,
  Separator: DropdownMenuSeparator,
};
const CONTEXT: MenuKit = {
  Item: ContextMenuItem,
  Sub: ContextMenuSub,
  SubTrigger: ContextMenuSubTrigger,
  SubContent: ContextMenuSubContent,
  Separator: ContextMenuSeparator,
};

/** "21:58" for today, "28 Dec" before. */
const shortTime = (iso?: string | null): string => {
  if (!iso) return "";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const now = new Date();
  return at.toDateString() === now.toDateString()
    ? at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
    : at.toLocaleDateString([], { day: "numeric", month: "short" });
};

/** A soft two-tone tile for a project: its colour when it has one, else a hue from its name. */
const avatarBackground = (name: string, tint?: string): string => {
  if (tint) {
    const c = ivyColorVar(tint);
    return `linear-gradient(145deg, color-mix(in oklab, ${c} 75%, white), color-mix(in oklab, ${c} 55%, #000))`;
  }
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `linear-gradient(145deg, hsl(${h} 70% 68%), hsl(${(h + 40) % 360} 65% 52%))`;
};

const STATE_KEY = "projectGroups";
const OTHER_ID = "__other";

const load = async (): Promise<{ groups: Group[]; otherCollapsed: boolean }> => {
  try {
    const raw = await bridge.loadUiState(STATE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { groups?: Group[]; otherCollapsed?: boolean };
      return { groups: parsed.groups ?? [], otherCollapsed: parsed.otherCollapsed ?? true };
    }
  } catch {
    // Nothing saved yet, or unreadable: start empty.
  }
  return { groups: [], otherCollapsed: true };
};

const newId = () => Math.random().toString(36).slice(2, 10);

type Activity = { busy: boolean; needsYou: number; unread: boolean; detail?: string; at?: string | null };
const filters = {
  all: "All projects",
  needs: "Needs you",
  busy: "Running",
  unread: "Unread replies",
};
type Filter = keyof typeof filters;

interface Props {
  onNavigate?: (page: string) => void;
  currentPage?: string;
  projects: ProjectSummary[];
  jobs: Job[];
  activeProject: string | null;
  onOpenProject: (name: string) => void;
  /** Opens the search palette (⌘K). */
  onSearch?: () => void;
  /** Opens the Add Project dialog. */
  onAddProject?: () => void;
}

/** What is being dragged: a project out of a group (or "Other projects"), or a whole group. */
type Dragged = { kind: "project"; project: string; from: string } | { kind: "group"; id: string };

/** Drop targets: a group (header or empty space: append) or a project row (insert before it). */
const groupTarget = (groupId: string) => `g|${groupId}`;
const rowTarget = (groupId: string, project: string) => `r|${groupId}|${project}`;
const parseTarget = (t: string): { groupId: string; before?: string } | null => {
  const [kind, groupId, ...rest] = t.split("|");
  if (!groupId) return null;
  return kind === "r" ? { groupId, before: rest.join("|") } : { groupId };
};

export const SidebarGroups: React.FC<Props> = ({
  projects,
  jobs,
  activeProject,
  onNavigate,
  currentPage,
  onOpenProject,
  onSearch,
  onAddProject,
}) => {
  const [groups, setGroups] = React.useState<Group[] | null>(null);
  const [otherCollapsed, setOtherCollapsed] = React.useState(true);
  const [editing, setEditing] = React.useState<string | null>(null);
  const [filter, setFilter] = React.useState<Filter>("all");
  const missions = useMissions(10_000);
  const activity = useManagerActivity();
  const unread = useManagerUnread(activity, activeProject);

  React.useEffect(() => {
    void load().then((s) => {
      setGroups(s.groups);
      setOtherCollapsed(s.otherCollapsed);
    });
  }, []);

  const save = (next: Group[], nextOther = otherCollapsed) => {
    setGroups(next);
    setOtherCollapsed(nextOther);
    void bridge
      .saveUiState(STATE_KEY, JSON.stringify({ groups: next, otherCollapsed: nextOther }))
      .catch(() => undefined);
  };

  const status = React.useMemo(() => {
    const out: Record<string, Activity> = Object.create(null);
    for (const p of projects) {
      const a = activity[p.name];
      const s = projectStatus(p.name, missions, jobs, a?.working ?? false, a);
      const pending = s.live.filter((m) => ["Paused", "AwaitingApproval"].includes(m.state));
      const needsYou = a?.needsYou ?? pending.length;
      const busy =
        !!a?.working || !!a?.otherChats || !!a?.hasWorkers ||
        s.runningJobs.some((j) => j.status === "Running") ||
        s.live.some((m) => !m.rateLimit && ["Planning", "Running", "Validating"].includes(m.state));
      const detail = a?.asked
        ? "Manager asked a question"
        : pending.length
          ? pending[0].state === "Paused"
            ? "Paused · " + pending[0].title
            : "Approval · " + pending[0].title
          : unread.has(p.name)
            ? "New manager reply"
            : busy
              ? s.currentTask || "Manager active"
              : s.live.some((m) => m.rateLimit)
                ? "Waiting for rate limit"
                : s.runningJobs.length
                  ? "Queued"
                  : s.followUp || undefined;
      out[p.name] = { busy, needsYou, unread: unread.has(p.name), detail, at: a?.lastReplyAt ?? a?.updatedAt ?? null };
    }
    return out;
  }, [projects, missions, jobs, activity, unread]);

  // A project dropped on a row goes just above it (reordering within a group, or moving between
  // groups at that spot); on a group it goes to the end; on "Other projects" it leaves every group.
  // A group dropped on another goes above it; on "Other projects", to the bottom.
  const dnd = usePointerDrag<Dragged>((d, target) => {
    const t = parseTarget(target);
    if (!groups || !t) return;
    if (d.kind === "group") {
      if (t.groupId === d.id) return;
      const moving = groups.find((g) => g.id === d.id);
      if (!moving) return;
      const rest = groups.filter((g) => g.id !== d.id);
      const at = t.groupId === OTHER_ID ? rest.length : rest.findIndex((g) => g.id === t.groupId);
      save([
        ...rest.slice(0, at < 0 ? rest.length : at),
        moving,
        ...rest.slice(at < 0 ? rest.length : at),
      ]);
      return;
    }
    if (t.before === d.project) return;
    if (t.groupId === OTHER_ID) {
      save(groups.map((g) => ({ ...g, projects: g.projects.filter((p) => p !== d.project) })));
      return;
    }
    save(
      groups.map((g) => {
        let list = g.projects;
        if (g.id === d.from || g.id === t.groupId) list = list.filter((p) => p !== d.project);
        if (g.id !== t.groupId) return list === g.projects ? g : { ...g, projects: list };
        const at = t.before ? list.indexOf(t.before) : -1;
        return {
          ...g,
          projects:
            at < 0 ? [...list, d.project] : [...list.slice(0, at), d.project, ...list.slice(at)],
        };
      }),
    );
  });
  const dropTarget = dnd.over;

  const wake = useWakeWord();
  if (groups === null) return null;

  const colors = new Map(projects.map((p) => [p.name, p.color]));
  const names = new Set(colors.keys());
  const grouped = new Set(groups.flatMap((g) => g.projects));
  const other = projects.map((p) => p.name).filter((n) => !grouped.has(n));

  const filtering = filter !== "all";
  const matches = (name: string, mode: Filter) => {
    const s = status[name];
    return mode === "all" || (mode === "needs" ? s.needsYou > 0 : s[mode]);
  };
  const visible = [...names].filter((n) => matches(n, filter));
  const reset = () => setFilter("all");
  const update = (id: string, f: (g: Group) => Group | null) =>
    save(groups.flatMap((g) => (g.id === id ? [f(g)].filter((x): x is Group => x !== null) : [g])));
  const addTo = (groupId: string, project: string) =>
    save(
      groups.map((g) =>
        g.id === groupId
          ? { ...g, projects: g.projects.includes(project) ? g.projects : [...g.projects, project] }
          : g,
      ),
    );
  const removeFrom = (groupId: string, project: string) =>
    update(groupId, (g) => ({ ...g, projects: g.projects.filter((p) => p !== project) }));
  const createGroup = () => {
    reset();
    const g: Group = { id: newId(), name: "New group", projects: [] };
    save([...groups, g], false);
    setEditing(g.id);
  };

  const row = (project: string, groupId: string, color?: string) => {
    const tint = colors.get(project);
    const s = status[project] ?? { busy: false, needsYou: 0, unread: false };
    return (
      <div
        key={project}
        {...dnd.target(rowTarget(groupId, project))}
        className={cn(
          "group/row relative rounded-lg",
          dropTarget === rowTarget(groupId, project) && "shadow-[inset_0_2px_0_var(--primary)]",
        )}
      >
        {color && (
          <span
            className="absolute bottom-1 left-[13px] top-1 w-0.5 rounded-full opacity-50"
            style={{ background: color }}
            aria-hidden="true"
          />
        )}
        <button
          type="button"
          {...(!filtering ? dnd.source({ kind: "project", project, from: groupId }, project) : {})}
          data-drawer-close
          onClick={() => onOpenProject(project)}
          aria-current={activeProject === project ? "page" : undefined}
          className={cn(
            "flex min-h-[64px] w-full items-center gap-3 rounded-2xl py-2 text-left text-[14px] transition-colors",
            filtering || !groups.length ? "pl-2.5" : "pl-5",
            groupId !== OTHER_ID ? "pr-8" : "pr-2",
            activeProject === project
              ? "bg-foreground/10 text-foreground"
              : s.unread
                ? "text-foreground hover:bg-secondary/60"
                : "text-foreground/90 hover:bg-secondary/60",
          )}
          title={s.unread ? "The manager has replied" : undefined}
        >
          <span
            aria-hidden="true"
            style={{ background: avatarBackground(project, tint) }}
            className="grid size-11 shrink-0 place-items-center rounded-2xl text-[17px] font-semibold uppercase text-white shadow-sm"
          >
            {Array.from(project)[0]}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline gap-2">
              <span className={cn("min-w-0 flex-1 truncate text-[15px]", s.unread ? "font-semibold" : "font-medium")}>{project}</span>
              {s.at && <span className="shrink-0 text-[12px] font-normal tabular-nums text-muted-foreground">{shortTime(s.at)}</span>}
            </span>
            <span className="block truncate text-[13px] font-normal text-muted-foreground">
              {s.detail ?? "\u00a0"}
            </span>
          </span>
          {!s.needsYou && <ActivityDot busy={s.busy} needsYou={0} unread={s.unread} />}
          {s.needsYou > 0 && (
            <span
              aria-label={s.needsYou + " need attention"}
              className="rounded-md bg-warning/15 px-1.5 font-mono text-[11px] text-warning"
            >
              {s.needsYou}
            </span>
          )}
        </button>
        {groupId !== OTHER_ID && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={project + " options"}
                className="absolute right-1 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-md text-muted-foreground hover:bg-secondary focus-visible:opacity-100 data-[state=open]:opacity-100 [@media(hover:hover)]:opacity-0 group-hover/row:opacity-100"
              >
                <MoreHorizontal className="size-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => removeFrom(groupId, project)}>
                Remove from group
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    );
  };

  const header = (
    id: string,
    label: React.ReactNode,
    collapsed: boolean,
    toggle: () => void,
    count: { busy: number; needs: number; unread: number },
    menu?: React.ReactNode,
    color?: string,
  ) => (
    <div
      {...dnd.target(groupTarget(id))}
      className={cn(
        "group/head flex h-8 items-center gap-1 rounded-md px-1",
        dropTarget === groupTarget(id) &&
          (dnd.dragging?.kind === "group"
            ? "shadow-[inset_0_2px_0_var(--primary)]"
            : "bg-primary/10 ring-1 ring-primary/40"),
      )}
    >
      <button
        type="button"
        {...(id !== OTHER_ID
          ? dnd.source({ kind: "group", id }, typeof label === "string" ? label : "Group")
          : {})}
        aria-expanded={!collapsed}
        onClick={toggle}
        className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[12.5px] font-semibold text-muted-foreground hover:text-foreground"
      >
        <ChevronRight
          className={cn("size-3.5 shrink-0 transition-transform", !collapsed && "rotate-90")}
          aria-hidden="true"
        />
        {collapsed ? (
          <Folder className="size-3.5 shrink-0" style={{ color }} />
        ) : (
          <FolderOpen className="size-3.5 shrink-0" style={{ color }} />
        )}
        <span className="min-w-0 truncate" style={color ? { color } : undefined}>
          {label}
        </span>
        {collapsed && (count.busy > 0 || count.needs > 0 || count.unread > 0) && (
          <ActivityDot
            busy={count.busy > 0}
            needsYou={count.needs}
            unread={count.unread > 0}
            className="ml-1"
          />
        )}
      </button>
      {menu}
    </div>
  );

  /** A group's options, through either menu: add a project, rename, colour, delete. */
  const groupMenu = (g: Group, candidates: string[], k: MenuKit) => (
    <>
      <k.Sub>
        <k.SubTrigger disabled={candidates.length === 0}>Add project</k.SubTrigger>
        <k.SubContent className="max-h-72 overflow-y-auto">
          {candidates.map((n) => (
            <k.Item key={n} onSelect={() => addTo(g.id, n)}>
              {n}
            </k.Item>
          ))}
        </k.SubContent>
      </k.Sub>
      <k.Item onSelect={() => setEditing(g.id)}>Rename</k.Item>
      <k.Sub>
        <k.SubTrigger>
          <span
            className="mr-2 size-2.5 rounded-[3px] border border-border"
            style={g.color ? { background: g.color, borderColor: g.color } : undefined}
            aria-hidden="true"
          />
          Colour
        </k.SubTrigger>
        <k.SubContent>
          {GROUP_COLORS.map((c) => (
            <k.Item key={c.value} onSelect={() => update(g.id, (x) => ({ ...x, color: c.value }))}>
              <span
                className="mr-2 size-3 rounded-[3px]"
                style={{ background: c.value }}
                aria-hidden="true"
              />
              {c.name}
              {g.color === c.value && <span className="ml-auto pl-3 text-muted-foreground">✓</span>}
            </k.Item>
          ))}
          <k.Separator />
          <k.Item onSelect={() => update(g.id, (x) => ({ ...x, color: undefined }))}>
            No colour
          </k.Item>
        </k.SubContent>
      </k.Sub>
      <k.Separator />
      <k.Item onSelect={() => update(g.id, () => null)}>Delete group</k.Item>
    </>
  );

  const counts = (list: string[]) => ({
    busy: list.filter((p) => status[p]?.busy).length,
    needs: list.reduce((n, p) => n + (status[p]?.needsYou ?? 0), 0),
    unread: list.filter((p) => status[p]?.unread).length,
  });

  return (
    <div
      className="tcc-sidebar-groups mt-3 flex min-h-0 flex-1 flex-col"
      data-testid="sidebar-groups"
    >
      {onNavigate && (
        <button type="button" onClick={() => onNavigate("global-chat")}
          aria-current={currentPage === "global-chat" ? "page" : undefined}
          className={cn("mb-3 flex w-full shrink-0 items-center gap-2.5 rounded-lg border px-3 py-2.5 md:hidden text-left text-[13px] font-medium transition-colors",
            currentPage === "global-chat" ? "border-primary/50 bg-primary/15 text-foreground" : "border-border bg-card text-foreground hover:bg-secondary")}>
          <Orbit className="size-4 shrink-0 text-primary" aria-hidden="true" />
          Global chat
          {wake.listening && <span className="text-xs text-primary">Hey Forge</span>}
          <ChevronRight className="ml-auto size-3.5 text-muted-foreground" aria-hidden="true" />
        </button>
      )}
      <div className="flex shrink-0 items-center gap-2 px-2 pb-2">
        <div className="flex items-center gap-1" role="tablist" aria-label="Show projects">
          {([["all", "All"], ["unread", "Unread"]] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={filter === id}
              onClick={() => setFilter(id)}
              data-testid={`sidebar-tab-${id}`}
              className={cn(
                "-mb-px border-b-2 px-2 py-1.5 text-[14px] transition-colors",
                filter === id ? "border-foreground font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Filter projects"
              className={cn(
                "ml-auto grid size-6 place-items-center rounded-md hover:bg-secondary",
                filter === "all" ? "text-muted-foreground" : "bg-primary/15 text-foreground",
              )}
            >
              <ListFilter className="size-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {(Object.keys(filters) as Filter[]).map((mode) => (
              <DropdownMenuItem key={mode} onSelect={() => setFilter(mode)}>
                <Check className={cn("mr-2 size-3.5", mode !== filter && "invisible")} />
                {filters[mode]}
                <span className="ml-auto pl-4 font-mono text-xs text-muted-foreground">
                  {[...names].filter((n) => matches(n, mode)).length}
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Project menu"
              className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-secondary"
            >
              <MoreHorizontal className="size-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {onAddProject && (
              <DropdownMenuItem onSelect={onAddProject}>
                <Plus className="mr-2 size-4" />
                New project
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={createGroup}>
              <FolderPlus className="mr-2 size-4" />
              New group
            </DropdownMenuItem>
            {onSearch && (
              <DropdownMenuItem onSelect={onSearch}>
                <Search className="mr-2 size-4" />
                Search plans <span className="ml-auto pl-4 text-muted-foreground">⌘K</span>
              </DropdownMenuItem>
            )}
            {!!groups.length && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={() => {
                    reset();
                    save(
                      groups.map((g) => ({ ...g, collapsed: false })),
                      false,
                    );
                  }}
                >
                  Expand all groups
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => {
                    reset();
                    save(
                      groups.map((g) => ({ ...g, collapsed: true })),
                      true,
                    );
                  }}
                >
                  Collapse all groups
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {filter !== "all" && (
        <button
          type="button"
          onClick={() => setFilter("all")}
          className="mx-1 mb-1 inline-flex items-center gap-1.5 self-start rounded-md bg-secondary px-2 py-1 text-[11px]"
        >
          {filters[filter]} · {visible.length}
          <X className="size-3" />
        </button>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {!visible.length && (
          <div className="flex flex-col items-center gap-2 px-2 py-5 text-center text-xs text-muted-foreground">
            <Inbox className="size-5" />
            {filtering ? "No matching projects" : "No projects yet"}
            {filtering ? (
              <button type="button" onClick={reset} className="underline">
                Show all projects
              </button>
            ) : (
              onAddProject && (
                <button type="button" onClick={onAddProject} className="underline">
                  Add project
                </button>
              )
            )}
          </div>
        )}
        {filtering || !groups.length ? (
          visible.map((n) => row(n, OTHER_ID))
        ) : (
          <>
            {groups.map((g) => {
              const present = [...new Set(g.projects)].filter((p) => names.has(p));
              const candidates = projects.map((p) => p.name).filter((n) => !g.projects.includes(n));
              return (
                <div key={g.id} className="flex flex-col">
                  {editing === g.id ? (
                    <input
                      autoFocus
                      defaultValue={g.name}
                      onFocus={(e) => e.currentTarget.select()}
                      onBlur={(e) => {
                        update(g.id, (x) => ({
                          ...x,
                          name: e.currentTarget.value.trim() || x.name,
                        }));
                        setEditing(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") e.currentTarget.blur();
                        if (e.key === "Escape") setEditing(null);
                      }}
                      className="mx-1 h-8 rounded-md border border-primary/50 bg-muted px-2 text-[12.5px] text-foreground outline-none"
                    />
                  ) : (
                    <ContextMenu>
                      <ContextMenuTrigger asChild>
                        <div>
                          {header(
                            g.id,
                            g.name,
                            !!g.collapsed,
                            () => update(g.id, (x) => ({ ...x, collapsed: !x.collapsed })),
                            counts(present),
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <button
                                  type="button"
                                  aria-label={`${g.name} options`}
                                  className="inline-flex size-6 items-center justify-center rounded text-muted-foreground opacity-0 hover:bg-secondary hover:text-foreground focus:opacity-100 group-hover/head:opacity-100"
                                >
                                  <MoreHorizontal className="size-4" aria-hidden="true" />
                                </button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                {groupMenu(g, candidates, DROPDOWN)}
                              </DropdownMenuContent>
                            </DropdownMenu>,
                            g.color,
                          )}
                        </div>
                      </ContextMenuTrigger>
                      <ContextMenuContent>{groupMenu(g, candidates, CONTEXT)}</ContextMenuContent>
                    </ContextMenu>
                  )}
                  {!g.collapsed && (
                    <div
                      {...dnd.target(groupTarget(g.id))}
                      className={cn(
                        "flex flex-col rounded-md",
                        dropTarget === groupTarget(g.id) && "bg-primary/5",
                      )}
                    >
                      {present.length === 0 && (
                        <span className="pl-7 text-[11.5px] leading-8 text-muted-foreground/70">
                          Drag projects here
                        </span>
                      )}
                      {present.map((p) => row(p, g.id, g.color))}
                    </div>
                  )}
                </div>
              );
            })}

            {other.length > 0 && (
              <div className="flex flex-col">
                {header(
                  OTHER_ID,
                  `Other projects · ${other.length}`,
                  otherCollapsed,
                  () => save(groups, !otherCollapsed),
                  counts(other),
                )}
                {!otherCollapsed && (
                  <div className="flex flex-col">{other.map((p) => row(p, OTHER_ID))}</div>
                )}
              </div>
            )}
          </>
        )}
      </div>
      {dnd.ghost}
    </div>
  );
};

/** Green and pulsing while something runs; amber when the manager needs the operator; nothing when idle. */
const ActivityDot: React.FC<{
  busy: boolean;
  needsYou: number;
  unread?: boolean;
  className?: string;
}> = ({ busy, needsYou, unread, className }) => {
  if (needsYou > 0)
    return (
      <span
        className={cn("size-1.5 shrink-0 rounded-full bg-warning", className)}
        aria-label="Needs you"
      />
    );
  if (busy)
    return (
      <span className={cn("relative size-1.5 shrink-0", className)} aria-label="Working">
        <span className="absolute inset-0 motion-safe:animate-ping rounded-full bg-success/60" />
        <span className="absolute inset-0 rounded-full bg-success" />
      </span>
    );
  if (unread)
    return (
      <span
        className={cn("size-1.5 shrink-0 rounded-full bg-primary", className)}
        aria-label="Unread reply"
      />
    );
  return <span className={cn("size-1.5 shrink-0", className)} aria-hidden="true" />;
};
