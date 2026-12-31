import { bridge } from "./bridge";

export type ModelRoute = "chatgpt" | "anthropic" | "custom";
export type ScanMode = "quick" | "standard" | "deep";

export interface SecurityTarget {
  type: "code" | "url";
  value: string;
  label?: string;
}

export interface ScanSummary {
  id: string;
  /** queued, running, done, failed or stopped. */
  state: string;
  createdAt: number;
  targets?: SecurityTarget[];
  mode?: ScanMode;
  /** Findings the Strix dashboard's "Send to Tendril manager" button left that have not gone to a manager yet. */
  managerPending?: number;
  status?: { strixRun?: string | null; error?: string | null; foundIssues?: boolean; web?: boolean; budget?: number; minutes?: number; startedAt?: number } | null;
}

/** A finding handed over from the Strix dashboard, with the message to send to the project manager. */
export interface ManagerRequest {
  finding_id: string;
  title?: string;
  message: string;
  requested_at?: number;
  status: "requested" | "sent";
  sent_at?: number;
  project?: string;
}

/** One finding as Strix recorded it (`vulnerabilities.json`): every field the scan filled in. */
export interface Finding {
  id?: string;
  title?: string;
  severity?: string;
  cvss?: number | null;
  cve?: string | null;
  cwe?: string | string[] | null;
  target?: string | null;
  endpoint?: string | null;
  method?: string | null;
  timestamp?: string | number | null;
  description?: string | null;
  impact?: string | null;
  technical_analysis?: string | null;
  assumptions?: string | null;
  evidence?: string | null;
  poc_description?: string | null;
  poc_script_code?: string | null;
  remediation_steps?: string | null;
  fix_effort?: string | null;
  code_locations?: { file: string; start_line?: number; end_line?: number; fix_before?: string; fix_after?: string }[] | null;
}

export interface ScanDetail extends ScanSummary {
  /** The structured findings, the executive report and the run's own record, when Strix wrote them. */
  findings?: Finding[];
  executiveReport?: string;
  run?: Record<string, unknown> | null;
  log: string;
  reports: { name: string; text: string }[];
  managerRequests?: ManagerRequest[];
}

export interface SecurityStatus {
  /** False when the server was not set up for the scanner (no Strix container). */
  enabled: boolean;
  error?: string;
  runnerUp?: boolean;
  version?: string | null;
  auth?: string | null;
  /** Path and query of Strix's live dashboard link (its token), once the dashboard is running. */
  viewer?: string | null;
  model?: {
    route?: ModelRoute | null;
    model?: string | null;
    baseUrl?: string | null;
    chatCompletions?: boolean | null;
    inputCostPerMtok?: number | null;
    outputCostPerMtok?: number | null;
    cachedInputCostPerMtok?: number | null;
    hasKey: boolean;
  };
  login?: { state: string; output?: string } | null;
  targets?: SecurityTarget[];
  scans?: ScanSummary[];
  firewall?: { subnet: string; command: string; testCommand: string };
}

export interface ModelInput {
  route: ModelRoute;
  model?: string;
  baseUrl?: string;
  /** Left blank, the saved key is kept. */
  apiKey?: string;
  chatCompletions?: boolean;
  /** Dollars per million tokens, so the spend cap follows the provider's real bill. */
  inputCostPerMtok?: number;
  outputCostPerMtok?: number;
  cachedInputCostPerMtok?: number;
}

export interface ScanInput {
  /** Omitted when resuming: the earlier scan supplies them. */
  targets?: SecurityTarget[];
  /** Continue this stopped or failed scan where it left off, with the caps below. */
  resumeOf?: string;
  mode?: ScanMode;
  budget: number;
  minutes: number;
  instruction?: string;
  confirmedOwner?: boolean;
}

/** The Security view's calls: Tendril queues files for the scanner's container; see `routes/security.rs`. */
export const securityApi = {
  status: () => bridge.securityRequest<SecurityStatus>("GET", "/api/security/status"),
  saveModel: (input: ModelInput) => bridge.securityRequest<unknown>("PUT", "/api/security/model", input),
  chatgptLogin: () => bridge.securityRequest<unknown>("POST", "/api/security/chatgpt-login", {}),
  saveTargets: (targets: SecurityTarget[]) => bridge.securityRequest<unknown>("PUT", "/api/security/targets", { targets }),
  startScan: (input: ScanInput) => bridge.securityRequest<{ id: string }>("POST", "/api/security/scans", input),
  scan: (id: string) => bridge.securityRequest<ScanDetail>("GET", `/api/security/scans/${id}`),
  /** Marks a handed-over finding as sent, so the dashboard shows it and nothing sends it twice. */
  managerAck: (id: string, finding: string, project: string) =>
    bridge.securityRequest<unknown>("POST", `/api/security/scans/${id}/manager-ack`, { finding, project }),
  stopScan: (id: string) => bridge.securityRequest<unknown>("POST", `/api/security/scans/${id}/stop`, {}),
};

export type SecurityApi = typeof securityApi;
