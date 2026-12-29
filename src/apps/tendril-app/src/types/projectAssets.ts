/**
 * DTOs of a project's memory files and its repo-asset import, as the daemon serializes them
 * (`crates/tendril-server/src/routes/projects/memory.rs` and `repo_assets.rs`).
 *
 * `DiscoveredRepoAsset` and `RepoAssetKind` are the component library's (`ImportRepoAssetsDialog`
 * owns the shape it renders); they are re-exported so app code has one import site.
 */
export type { DiscoveredRepoAsset, RepoAssetKind } from "@ivy-interactive/components/dialogs";

/** One row of a project's memory table: `GET /api/projects/:name/memory`. */
/** Something the project has hosted, recorded by an agent (`tendril link set`) or by hand. */
export interface ProjectLink {
  slug: string;
  label: string;
  url: string;
  /** A test account's login; empty when the link needs none. */
  username: string;
  password: string;
  notes: string;
  /** Who recorded it: `user`, `plan:00012`, `job:00018`, `mission:00003`, `chat:<id>`. */
  source: string;
  updated: string;
}

/** What the Hosted card saves. Without `slug`, a link with the same URL is replaced. */
export type ProjectLinkInput = Pick<ProjectLink, "label" | "url" | "username" | "password" | "notes"> & {
  slug?: string;
};

export interface ProjectMemoryEntry {
  fileName: string;
  /** The first two non-blank lines, markers trimmed, joined with " — " (V1's snippet). */
  snippet: string;
  sizeBytes: number;
  /** From the memory's frontmatter; a hand-written file is a `note` from `user`. */
  title?: string;
  /** `architecture`, `convention`, `decision`, `gotcha`, `preference` or `note`. */
  kind?: string;
  /** Who saved it: `user`, `plan:00012`, `job:00018`, `mission:00003`, `chat:<id>`. */
  source?: string;
  updated?: string;
  /** Every path it names has gone from the project's repos. */
  stale?: boolean;
}

/** `GET`/`PUT /api/projects/:name/memory/:file`. */
export interface ProjectMemoryFile {
  fileName: string;
  content: string;
}

export interface DockerContainer {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ports: string;
}

/**
 * One more manager for a project, opened as a tab beside the main one. The main manager is never a tab:
 * it is always there. Closing a tab archives it; `closedAt` is set and it can be reopened.
 */
export interface ManagerTab {
  id: string;
  title: string;
  /** The chat session its manager talks in. */
  sessionId: string;
  createdAt: string;
  closedAt?: string;
  /** Bare Claude Code in the checkout, no manager briefing, until it is handed over to carry on alone. */
  plain?: boolean;
}

/** A recurring prompt for a project's manager (`tendril manager schedule`): what the Automations view lists. */
export interface ManagerSchedule {
  id: string;
  project: string;
  /** RFC 3339: the next run. */
  dueAt: string;
  /** The prompt the manager gets each time. */
  note: string;
  /** The manager tab it goes to; absent for the project's main manager. */
  managerSession?: string;
  /** Five fields: minute hour day-of-month month day-of-week. */
  cron: string;
  /** Minutes east of UTC for the cron's clock. */
  utcOffsetMinutes?: number;
}

/** A small job the project's manager handed straight to one agent (`tendril manager task`). */
export interface ManagerUsage {
  tokens: number;
  cost: number;
  estimated: boolean;
  unpriced: boolean;
}

export interface ManagerTask {
  todos?: { title: string; done: boolean }[];
  stopped?: string;
  /** The worker's last message is a question and it is not running: it is waiting on the operator. */
  needsInput?: boolean;
  usage?: ManagerUsage;
  id: string;
  project: string;
  title: string;
  /** The chat session the worker runs in. */
  sessionId: string;
  dir: string;
  branch?: string;
  ownWorktree: boolean;
  createdAt: string;
  /** Absent while the worker is still running. */
  finishedAt?: string;
}

/** The Telegram bot the operator talks to the managers through. The token is never sent to the app. */
export interface TelegramStatus {
  configured: boolean;
  botUsername: string;
  paired: boolean;
  /** Who the bot answers, once paired. */
  pairedWith?: string | null;
  /** The code to send the bot to pair; absent once someone has. */
  pairCode?: string | null;
  /** The project whose manager the chat is bound to. */
  talkingTo?: string | null;
}

export interface ProjectDocker {
  available: boolean;
  reason?: string;
  containers: DockerContainer[];
}

/** One role's engine: the coding agent, and optionally a model and effort on it. */
export interface EngineChoice {
  agent: string;
  model?: string;
  effort?: string;
}

export type EngineRole = "manager" | "planner" | "worker" | "judge" | "validator";

export type ProjectEngineRoles = Partial<Record<EngineRole, EngineChoice>>;

/** A screenshot or recording a worker attached to a plan to show its change working. */
export interface EvidenceItem {
  kind: "image" | "video";
  /** Absolute, as the daemon's file route wants it. */
  path: string;
  file: string;
  caption: string;
  step: string;
  at?: string;
}

export interface EvidenceGroup {
  milestoneId: string | null;
  title: string;
  planFolder: string;
  items: EvidenceItem[];
  /** Set when the plan belongs to a mission. */
  missionId?: string | null;
  missionTitle?: string | null;
  /** The newest item's time, for ordering. */
  newest?: string;
}

export interface MissionEvidence {
  groups: EvidenceGroup[];
}

/** The engines every project uses unless it sets its own, and the order agents take over when one is rate limited. */
export interface GlobalEngine {
  roles: ProjectEngineRoles;
  fallbacks: EngineChoice[];
  /** Agents sitting out a rate limit right now, and when each comes back. */
  limited?: { agent: string; until: string }[];
  /** After an "apply to all projects" save: how many projects had their own setting replaced. */
  projectsOverridden?: number;
}

/** Someone co-programming on the same repo from their own Tendril: `GET /api/projects/:name/peers`. */
export interface PeerFeedMission {
  id: string;
  title: string;
  state: string;
  passed: number;
  total: number;
  step?: string | null;
  branch?: string | null;
  files: string[];
}

export interface PeerFeedTask {
  id: string;
  title: string;
  branch?: string | null;
  files: string[];
}

export interface PeerFeed {
  name: string;
  project: string;
  generatedAt?: string | null;
  missions: PeerFeedMission[];
  tasks: PeerFeedTask[];
}

export interface PeerOverlap {
  path: string;
  mine: string[];
  theirs: string[];
}

export interface PeerMessage {
  id: string;
  peerId: string;
  at: string;
  fromMe: boolean;
  author: string;
  /** `message` or `event`. */
  kind: string;
  text: string;
  delivered: boolean;
  read: boolean;
}

export interface PeerEntry {
  peer: { id: string; project: string; name: string; myName: string; url: string; pairedAt: string; lastSeen?: string | null };
  online: boolean;
  error?: string | null;
  feed?: PeerFeed | null;
  overlaps: PeerOverlap[];
  unread: number;
}

export interface PeerStatus {
  mine: PeerFeed;
  peers: PeerEntry[];
  messages: PeerMessage[];
}
