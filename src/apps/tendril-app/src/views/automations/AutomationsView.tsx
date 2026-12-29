import React from "react";
import { Button, Input, Label, Spinner } from "@ivy-interactive/components/ui";
import { CalendarClock, Plus, Trash2 } from "lucide-react";
import { bridge } from "../../api/bridge";
import { describeBridgeError, type ProjectSummary } from "../../types/api";
import type { ManagerSchedule, ManagerTab } from "../../types/projectAssets";
import { DEFAULT_WHEN, WEEKDAYS, describeCron, looksLikeCron, offsetLabel, toCron, type Frequency, type When } from "./cron";

export interface AutomationsApi {
  list: (project: string) => Promise<ManagerSchedule[]>;
  tabs: (project: string) => Promise<ManagerTab[]>;
  add: (project: string, input: { cron: string; note: string; utcOffsetMinutes: number; session?: string | null }) => Promise<ManagerSchedule>;
  remove: (project: string, id: string) => Promise<void>;
}

const defaultApi: AutomationsApi = {
  list: (project) => bridge.listManagerSchedules(project),
  tabs: (project) => bridge.listManagerTabs(project),
  add: (project, input) => bridge.addManagerSchedule(project, input),
  remove: (project, id) => bridge.removeManagerSchedule(project, id),
};

export interface AutomationsViewProps {
  projects: ProjectSummary[];
  /** Opens a project's manager chat. */
  onOpenProject?: (project: string) => void;
  /** Injectable for tests. */
  api?: AutomationsApi;
}

const FREQUENCIES: [Frequency, string][] = [
  ["hourly", "Every hour"],
  ["daily", "Every day"],
  ["weekdays", "Every weekday"],
  ["weekly", "Every week"],
  ["monthly", "Every month"],
  ["custom", "Custom (cron)"],
];

const field = "h-9 rounded-md border border-input bg-background px-2 text-sm";

/** The clock the schedule runs on: this computer's, as an offset the server can hold. */
const localOffsetMinutes = () => -new Date().getTimezoneOffset();

interface Row extends ManagerSchedule {
  /** The tab's title, or "Manager" for the project's main one. */
  target: string;
}

export const AutomationsView: React.FC<AutomationsViewProps> = ({ projects, onOpenProject, api = defaultApi }) => {
  const [rows, setRows] = React.useState<Row[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [project, setProject] = React.useState(projects[0]?.name ?? "");
  const [tabs, setTabs] = React.useState<ManagerTab[]>([]);
  const [session, setSession] = React.useState("");
  const [when, setWhen] = React.useState<When>(DEFAULT_WHEN);
  const [note, setNote] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [confirming, setConfirming] = React.useState<string | null>(null);

  const names = projects.map((p) => p.name).join("|");

  React.useEffect(() => {
    if (!project && projects[0]) setProject(projects[0].name);
  }, [project, projects]);

  const load = React.useCallback(async () => {
    try {
      const lists = await Promise.all(
        projects.map(async (p) => {
          const [schedules, projectTabs] = await Promise.all([
            api.list(p.name).catch(() => [] as ManagerSchedule[]),
            api.tabs(p.name).catch(() => [] as ManagerTab[]),
          ]);
          return schedules.map<Row>((s) => ({
            ...s,
            project: s.project || p.name,
            target: s.managerSession ? (projectTabs.find((t) => t.sessionId === s.managerSession)?.title ?? "A closed tab") : "Manager",
          }));
        }),
      );
      setRows(lists.flat().sort((a, b) => a.dueAt.localeCompare(b.dueAt)));
      setError(null);
    } catch (e) {
      setError(describeBridgeError(e));
    }
    // `names` stands for `projects`: a new array with the same projects must not reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, names]);

  React.useEffect(() => {
    void load();
  }, [load]);

  // The tabs a new automation can go to belong to the chosen project.
  React.useEffect(() => {
    setSession("");
    if (!project) {
      setTabs([]);
      return;
    }
    let live = true;
    api.tabs(project).then((t) => live && setTabs(t.filter((tab) => !tab.closedAt)), () => live && setTabs([]));
    return () => {
      live = false;
    };
  }, [api, project]);

  const cron = toCron(when);
  const offset = localOffsetMinutes();
  const problem =
    !project ? "Choose a project." : !note.trim() ? "Write what the manager should do each time." : when.frequency === "custom" && !looksLikeCron(when.custom) ? "A cron has five fields: minute hour day-of-month month day-of-week." : null;

  const add = async () => {
    if (problem) return;
    setSaving(true);
    setFormError(null);
    try {
      await api.add(project, { cron, note: note.trim(), utcOffsetMinutes: offset, session: session || null });
      setNote("");
      await load();
    } catch (e) {
      setFormError(describeBridgeError(e));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (row: Row) => {
    try {
      await api.remove(row.project, row.id);
      setConfirming(null);
      await load();
    } catch (e) {
      setError(describeBridgeError(e));
    }
  };

  return (
    <div className="mx-auto flex h-full w-full max-w-4xl flex-col gap-5 overflow-y-auto p-6" data-testid="automations-view">
      <header className="flex items-center gap-3">
        <CalendarClock className="size-6 text-primary" aria-hidden />
        <div className="min-w-0 flex-1">
          <h1 className="text-lg font-semibold">Automations</h1>
          <p className="text-xs text-muted-foreground">Prompts that run on a schedule. At the time you set, the prompt is sent to the manager you choose, as if you had typed it.</p>
        </div>
      </header>

      <section className="space-y-3 rounded-xl border border-border/80 p-4" data-testid="automation-form">
        <h2 className="text-sm font-semibold">New automation</h2>
        {projects.length === 0 ? (
          <p className="text-sm text-muted-foreground">Add a project first. An automation goes to a project's manager.</p>
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="auto-project">Send to</Label>
                <select id="auto-project" className={`${field} w-full`} value={project} onChange={(e) => setProject(e.target.value)} data-testid="auto-project">
                  {projects.map((p) => (
                    <option key={p.name} value={p.name}>{p.name}</option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="auto-target">Which chat</Label>
                <select id="auto-target" className={`${field} w-full`} value={session} onChange={(e) => setSession(e.target.value)} data-testid="auto-target">
                  <option value="">The manager (main chat)</option>
                  {tabs.map((t) => (
                    <option key={t.id} value={t.sessionId}>Tab: {t.title}</option>
                  ))}
                </select>
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor="auto-note">Prompt</Label>
              <textarea
                id="auto-note"
                className="min-h-24 w-full rounded-md border border-input bg-background p-2 text-sm"
                placeholder="Check the open pull requests and tell me which need me."
                value={note}
                onChange={(e) => setNote(e.target.value)}
                data-testid="auto-note"
              />
            </div>

            <div className="space-y-1">
              <Label>When</Label>
              <div className="flex flex-wrap items-center gap-2">
                <select className={field} value={when.frequency} onChange={(e) => setWhen({ ...when, frequency: e.target.value as Frequency })} aria-label="How often" data-testid="auto-frequency">
                  {FREQUENCIES.map(([id, label]) => (
                    <option key={id} value={id}>{label}</option>
                  ))}
                </select>
                {when.frequency === "weekly" && (
                  <select className={field} value={when.weekday} onChange={(e) => setWhen({ ...when, weekday: Number(e.target.value) })} aria-label="Day of the week" data-testid="auto-weekday">
                    {WEEKDAYS.map((d, i) => (
                      <option key={d} value={i}>{d}</option>
                    ))}
                  </select>
                )}
                {when.frequency === "monthly" && (
                  <label className="flex items-center gap-1.5 text-sm">
                    on day
                    <Input type="number" min={1} max={28} className="h-9 w-16" value={when.day} onChange={(e) => setWhen({ ...when, day: Number(e.target.value) || 1 })} aria-label="Day of the month" data-testid="auto-day" />
                  </label>
                )}
                {(when.frequency === "daily" || when.frequency === "weekdays" || when.frequency === "weekly" || when.frequency === "monthly") && (
                  <label className="flex items-center gap-1.5 text-sm">
                    at
                    <Input type="time" className="h-9 w-28" value={when.time} onChange={(e) => setWhen({ ...when, time: e.target.value })} aria-label="Time" data-testid="auto-time" />
                  </label>
                )}
                {when.frequency === "hourly" && (
                  <label className="flex items-center gap-1.5 text-sm">
                    at minute
                    <Input type="number" min={0} max={59} className="h-9 w-16" value={when.minute} onChange={(e) => setWhen({ ...when, minute: Number(e.target.value) || 0 })} aria-label="Minute" data-testid="auto-minute" />
                  </label>
                )}
                {when.frequency === "custom" && (
                  <Input className="h-9 w-48 font-mono" value={when.custom} onChange={(e) => setWhen({ ...when, custom: e.target.value })} placeholder="0 9 * * 1-5" aria-label="Cron expression" data-testid="auto-custom" />
                )}
              </div>
              <p className="text-xs text-muted-foreground" data-testid="auto-preview">
                {describeCron(cron)} ({offsetLabel(offset)}, this computer's clock). The shortest allowed gap is 10 minutes.
              </p>
            </div>

            <div className="flex items-center gap-3">
              <Button type="button" size="sm" disabled={saving || !!problem} onClick={() => void add()} data-testid="auto-add">
                {saving ? <Spinner className="size-3.5" /> : <Plus className="size-3.5" aria-hidden />} Add automation
              </Button>
              {formError ? <span className="text-xs text-destructive" data-testid="auto-form-error">{formError}</span> : problem && note ? <span className="text-xs text-muted-foreground">{problem}</span> : null}
            </div>
          </>
        )}
      </section>

      {error && <p className="text-xs text-destructive" data-testid="automations-error">{error}</p>}

      <section className="space-y-2" data-testid="automation-list">
        <h2 className="text-sm font-semibold">Scheduled{rows ? ` (${rows.length})` : ""}</h2>
        {rows === null ? (
          <Spinner className="size-4" />
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="no-automations">Nothing scheduled yet.</p>
        ) : (
          rows.map((row) => (
            <div key={`${row.project}:${row.id}`} className="rounded-xl border border-border/80 p-3" data-testid="automation-row">
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <button type="button" className="font-medium hover:underline" onClick={() => onOpenProject?.(row.project)}>{row.project}</button>
                    <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground">{row.target}</span>
                    <span className="text-muted-foreground">{describeCron(row.cron)}</span>
                    <span className="text-[11px] text-muted-foreground">({offsetLabel(row.utcOffsetMinutes ?? 0)})</span>
                  </div>
                  <p className="whitespace-pre-wrap text-sm text-foreground/90">{row.note}</p>
                  <p className="text-xs text-muted-foreground">Next run {new Date(row.dueAt).toLocaleString()}</p>
                </div>
                {confirming === row.id ? (
                  <div className="flex shrink-0 gap-1.5">
                    <Button type="button" size="sm" variant="outline" onClick={() => setConfirming(null)}>Keep</Button>
                    <Button type="button" size="sm" onClick={() => void remove(row)} data-testid="automation-confirm-delete">Delete</Button>
                  </div>
                ) : (
                  <Button type="button" size="sm" variant="outline" onClick={() => setConfirming(row.id)} aria-label="Delete automation" data-testid="automation-delete">
                    <Trash2 className="size-3.5" aria-hidden />
                  </Button>
                )}
              </div>
            </div>
          ))
        )}
      </section>
    </div>
  );
};
