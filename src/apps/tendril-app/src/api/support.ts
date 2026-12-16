import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "../utils/tauri";

/**
 * Propriotec Operations' support tickets, through the daemon's `/api/support` (which signs in to
 * Operations as the operator). Shapes are Operations' own `/api/team/tickets` responses, plus
 * `handoff` where Tendril handed the ticket to a project's manager.
 */

export type TicketStatus = "PENDING" | "OPEN" | "IN_PROGRESS" | "AWAITING_REPLY" | "RESOLVED" | "CLOSED";
export type TicketPriority = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";
export type TicketType = "CRITICAL" | "ISSUE" | "REQUEST" | "QUESTION";

export interface SupportStatus {
  configured: boolean;
  baseUrl: string;
  email: string;
  userName?: string | null;
}

export interface Handoff {
  ticketId: string;
  project: string;
  /** The ticket's own manager conversation. */
  sessionId: string;
  at: string;
  doneAt?: string | null;
}

export interface TicketSummary {
  id: string;
  subject: string;
  platform: string;
  priority: TicketPriority;
  /** Operations' classification; the By type board's columns. */
  type?: TicketType;
  status: TicketStatus;
  createdAt: string;
  /** The partner spoke last, or no one on the team has replied yet. */
  needsReply?: boolean;
  waitingSince?: string;
  updatedAt: string;
  partner?: { id: string; name: string } | null;
  assignedTo?: { id: string; name: string } | null;
  _count?: { messages: number };
  lastMessage?: { content: string; authorName: string; authorType: string } | null;
  hasUnread?: boolean;
  handoff?: Handoff;
  triage?: TriageSummary | null;
}

export type TriageCategory = "bug" | "question" | "request";
export type TriageSeverity = "critical" | "high" | "normal" | "low";

export interface TriageSummary {
  category?: TriageCategory | null;
  severity?: TriageSeverity | null;
  confidence?: number | null;
  pendingDrafts: number;
  auto: boolean;
  /** What the manager is doing on it now ("investigating", "fixing", "researching"), or null. */
  working?: string | null;
}

export type ReplyKind = "ack" | "answer" | "resolved";

export interface TriageDraft {
  id: string;
  kind: ReplyKind;
  content: string;
  close: boolean;
  fixPr?: string;
  test?: string;
  createdAt: string;
  state: "pending" | "sent" | "discarded";
  decidedAt?: string;
}

export interface TriageCase {
  ticketId: string;
  triagedAt?: string | null;
  lookups: { at: string; source: string; request: string; result: string }[];
  investigation?: {
    at: string;
    category: TriageCategory;
    severity: TriageSeverity;
    confidence: number;
    findings: string;
    evidence: string[];
    duplicateOf?: string;
  } | null;
  drafts: TriageDraft[];
  working?: string | null;
  handedOver?: boolean;
  /** Set while a dry run is on: the run's conversation. */
  dryRunSession?: string | null;
  dryNotes?: string[];
}

export interface DataSourceView {
  name: string;
  kind: "mongo" | "http";
  url: string;
  hasHeader: boolean;
  notes: string;
}

export interface TriageSettings {
  managerProject?: string | null;
  autoTriage: boolean;
  replyMode: "approve" | "auto";
  sources: DataSourceView[];
  kubernetes: boolean;
  kubeContext?: string | null;
  /** Kinds sent without approval even while replies are approved one by one. */
  autoKinds: ReplyKind[];
  approvals: {
    kind: ReplyKind;
    decided: number;
    unchanged: number;
    edited: number;
    discarded: number;
    suggestAuto: boolean;
  }[];
}

export interface DataSourceInput {
  name: string;
  kind: "mongo" | "http";
  url: string;
  /** Blank keeps the saved header; "-" removes it. */
  header?: string;
  notes: string;
}

export interface TicketMessage {
  canManage?: boolean;
  editedAt?: string | null;
  id: string;
  authorType: string;
  authorName: string;
  content: string;
  isInternal: boolean;
  createdAt: string;
  attachments?: { url: string; filename: string; type?: string }[] | null;
}

export interface TicketDetail extends TicketSummary {
  messages: TicketMessage[];
  intakeData?: Record<string, string> | null;
  slaResponseBreached?: boolean;
  slaResolveBreached?: boolean;
}

// Keep only recent inbox reads in this webview. A request may finish after
// disconnect or an edit, so only the current promise may publish a snapshot.
type BoardPage = { tickets: TicketSummary[]; total: number };
const snapshots = new Map<string, { at: number; data: unknown }>();
const pending = new Map<string, Promise<unknown>>();
const boardPath = (done: boolean) => `/api/support/tickets?includeDone=${done}`;

function recent<T>(path: string, age = 30_000): T | null {
  const entry = snapshots.get(path);
  return entry && Date.now() - entry.at < age ? entry.data as T : null;
}

function read<T>(path: string): Promise<T> {
  const cached = recent<T>(path, 3000);
  if (cached) return Promise.resolve(cached);
  const existing = pending.get(path);
  if (existing) return existing as Promise<T>;
  const request = call<T>("GET", path).then(data => {
    if (pending.get(path) === request) {
      snapshots.delete(path);
      snapshots.set(path, { at: Date.now(), data });
      if (snapshots.size > 16) snapshots.delete(snapshots.keys().next().value!);
    }
    return data;
  }).finally(() => {
    if (pending.get(path) === request) pending.delete(path);
  });
  pending.set(path, request);
  return request;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const result = await send<T>(method, path, body);
  if (method !== "GET") {
    if (path.endsWith("/connection")) {
      snapshots.clear();
      pending.clear();
    } else {
      const detail = path.match(/^\/api\/support\/tickets\/[^/]+/)?.[0];
      for (const key of [boardPath(true), boardPath(false), detail]) {
        if (!key || (key === detail && path.endsWith("/read"))) continue;
        snapshots.delete(key);
        pending.delete(key);
      }
    }
  }
  return result;
}

async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  if (isTauri()) return invoke<T>("cmd_support", { method, path, body: body ?? null });
  const res = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error((data as { error?: string } | null)?.error ?? `${path} failed (${res.status})`);
  return data as T;
}

const ticket = (id: string, rest = "") => `/api/support/tickets/${encodeURIComponent(id)}${rest}`;

/** One attachment's bytes, fetched by the daemon with the operator's Operations login. */
export interface TicketAttachmentData {
  filename: string;
  contentType: string;
  image: boolean;
  size: number;
  dataBase64: string;
}

export const supportApi = {
  status: () => read<SupportStatus>("/api/support/status"),
  cachedBoard: () => recent<BoardPage>(boardPath(false)),
  cachedTicket: (id: string) => recent<TicketDetail>(ticket(id)),
  warmInbox() {
    void supportApi.status().catch(() => undefined);
    void supportApi.list(false).catch(() => undefined);
  },
  connect: (baseUrl: string, email: string, password: string) =>
    call<SupportStatus>("PUT", "/api/support/connection", { baseUrl, email, password }),
  disconnect: () => call<SupportStatus>("DELETE", "/api/support/connection"),
  count: () => call<{ count: number; configured: boolean }>("GET", "/api/support/count"),
  list: (includeDone: boolean) =>
    read<BoardPage>(boardPath(includeDone)),
  get: (id: string) => read<TicketDetail>(ticket(id)),
  attachment: (id: string, messageId: string, index: number) =>
    call<TicketAttachmentData>(
      "GET",
      ticket(id, `/attachments/${encodeURIComponent(messageId)}/${index}`),
    ),
  markRead: (id: string) => call<unknown>("POST", ticket(id, "/read")),
  editMessage: (id: string, message: string, content: string) =>
    call<unknown>("PUT", ticket(id, `/messages/${encodeURIComponent(message)}`), { content }),
  deleteMessage: (id: string, message: string) =>
    call<unknown>("DELETE", ticket(id, `/messages/${encodeURIComponent(message)}`)),
  reply: (id: string, content: string, internal: boolean) =>
    call<unknown>("POST", ticket(id, "/reply"), { content, internal }),
  setStatus: (id: string, status: TicketStatus) => call<unknown>("POST", ticket(id, "/status"), { status }),
  setType: (id: string, type: TicketType) =>
    call<{ type: TicketType; priority: TicketPriority }>("POST", ticket(id, "/type"), { type }),
  close: (id: string, message?: string) => call<unknown>("POST", ticket(id, "/close"), { message }),
  handoff: (id: string, project: string, instructions: string) =>
    call<Handoff>("POST", ticket(id, "/handoff"), { project, instructions }),
  settings: () => call<TriageSettings>("GET", "/api/support/settings"),
  saveSettings: (s: {
    managerProject: string | null;
    autoTriage: boolean;
    replyMode: "approve" | "auto";
    sources: DataSourceInput[];
    kubernetes: boolean;
    kubeContext: string | null;
    autoKinds: ReplyKind[];
  }) =>
    call<TriageSettings>("PUT", "/api/support/settings", s),
  triageCase: (id: string) => call<TriageCase>("GET", ticket(id, "/case")),
  approveDraft: (id: string, draft: string, content?: string) =>
    call<TriageDraft>("POST", ticket(id, `/drafts/${encodeURIComponent(draft)}`), { content }),
  startDryRun: (id: string) => call<{ sessionId: string }>("POST", ticket(id, "/dry-run")),
  endDryRun: (id: string) => call<{ ok: boolean }>("DELETE", ticket(id, "/dry-run")),
  discardDraft: (id: string, draft: string) => call<TriageDraft>("DELETE", ticket(id, `/drafts/${encodeURIComponent(draft)}`)),
};
