import React from "react";
import {
  Check,
  Copy,
  GitCommitHorizontal,
  List,
  ListTree,
  History,
  Minus,
  Plus,
  Undo2,
} from "lucide-react";
import { cn } from "@ivy-interactive/components/ui";
import { bridge } from "../../api/bridge";
import { describeBridgeError } from "../../types/api";
import type { CommitDetail, CommitFile, DiffTarget, StatusEntry } from "../../types/git";
import { GhostButton } from "../../components/page/kit";
import { ago } from "./gitUi";

/** What the centre pane should show a diff of. */
export interface OpenFile {
  target: DiffTarget;
  path: string;
  origPath?: string;
  label: string;
}

const STATUS_COLOR: Record<string, string> = {
  A: "text-success",
  M: "text-warning",
  D: "text-destructive",
  R: "text-info",
  C: "text-info",
  T: "text-violet",
  "?": "text-muted-foreground",
  U: "text-destructive",
};

const StatusLetter: React.FC<{ letter: string }> = ({ letter }) => (
  <span
    className={cn(
      "w-4 shrink-0 text-center font-mono text-[11px] font-semibold",
      STATUS_COLOR[letter] ?? "text-muted-foreground",
    )}
  >
    {letter === "." ? "" : letter}
  </span>
);

const baseName = (path: string) => path.split("/").pop() ?? path;
const dirName = (path: string) =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";

const FileLabel: React.FC<{ path: string; orig?: string }> = ({ path, orig }) => (
  <span
    className="flex min-w-0 flex-1 items-baseline gap-1.5"
    title={orig ? `${orig} → ${path}` : path}
  >
    <span className="truncate text-[12.5px] text-foreground">{baseName(path)}</span>
    <span className="truncate font-mono text-[10.5px] text-muted-foreground">
      {orig ? `from ${baseName(orig)}` : dirName(path)}
    </span>
  </span>
);

export const CommitPanel: React.FC<{
  repoId: string;
  hash: string;
  version: unknown;
  busy: boolean;
  opened: OpenFile | null;
  onOpenFile: (f: OpenFile) => void;
  onHistory: (path: string) => void;
  onSelectCommit: (hash: string) => void;
  onAction: (
    a: "checkout" | "branch" | "cherryPick" | "revert" | "tag" | "reset",
    detail: CommitDetail,
  ) => void;
}> = ({ repoId, hash, version, busy, opened, onOpenFile, onHistory, onSelectCommit, onAction }) => {
  const [detail, setDetail] = React.useState<CommitDetail | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState(false);

  React.useEffect(() => {
    let live = true;
    setError(null);
    bridge
      .gitCommit(repoId, hash)
      .then((d) => live && setDetail(d))
      .catch((e) => live && setError(describeBridgeError(e)));
    return () => {
      live = false;
    };
  }, [repoId, hash, version]);

  if (error) return <div className="p-4 text-[12.5px] text-destructive">{error}</div>;
  if (!detail || detail.hash !== hash)
    return <div className="p-4 text-[12.5px] text-muted-foreground">Loading…</div>;

  const copy = () => {
    void navigator.clipboard?.writeText(detail.hash).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="flex flex-col gap-2 border-b border-border/70 p-4">
        <div className="text-[14px] font-semibold leading-snug text-foreground">
          {detail.subject}
        </div>
        {detail.body && (
          <p className="m-0 whitespace-pre-wrap text-[12.5px] leading-relaxed text-muted-foreground">
            {detail.body}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-muted-foreground">
          <span>{detail.author}</span>
          <span>{ago(detail.at)}</span>
          <button
            type="button"
            onClick={copy}
            className="inline-flex items-center gap-1 hover:text-foreground"
            title="Copy the full hash"
          >
            {copied ? (
              <Check className="size-3 text-success" aria-hidden="true" />
            ) : (
              <Copy className="size-3" aria-hidden="true" />
            )}
            {detail.short}
          </button>
          {detail.parents.map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => onSelectCommit(p)}
              className="text-info hover:underline"
              title="Go to the parent commit"
            >
              parent {p.slice(0, 7)}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap gap-1.5 pt-1">
          <GhostButton size="sm" disabled={busy} onClick={() => onAction("checkout", detail)}>
            Check out
          </GhostButton>
          <GhostButton size="sm" disabled={busy} onClick={() => onAction("branch", detail)}>
            Branch here
          </GhostButton>
          <GhostButton size="sm" disabled={busy} onClick={() => onAction("cherryPick", detail)}>
            Cherry-pick
          </GhostButton>
          <GhostButton size="sm" disabled={busy} onClick={() => onAction("revert", detail)}>
            Revert
          </GhostButton>
          <GhostButton size="sm" disabled={busy} onClick={() => onAction("tag", detail)}>
            Tag
          </GhostButton>
          <GhostButton size="sm" disabled={busy} onClick={() => onAction("reset", detail)}>
            Reset to here…
          </GhostButton>
        </div>
      </div>

      <div className="flex items-center gap-2 px-4 pb-1 pt-3 font-mono text-[10.5px] uppercase tracking-[0.08em] text-muted-foreground">
        {detail.files.length} file{detail.files.length === 1 ? "" : "s"}
        <span className="text-success">+{detail.additions}</span>
        <span className="text-destructive">−{detail.deletions}</span>
        {detail.parents.length > 1 && (
          <span className="normal-case">· against the first parent</span>
        )}
      </div>
      <div className="flex flex-col pb-4">
        {detail.files.map((f: CommitFile) => {
          const active =
            opened?.path === f.path &&
            opened.target.kind === "commit" &&
            opened.target.hash === detail.hash;
          return (
            <div
              key={f.path}
              className={cn(
                "group mx-2 flex items-center gap-2 rounded-md px-2 py-1 hover:bg-secondary/60",
                active && "bg-secondary",
              )}
            >
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
                onClick={() =>
                  onOpenFile({
                    target: { kind: "commit", hash: detail.hash },
                    path: f.path,
                    origPath: f.origPath,
                    label: f.path,
                  })
                }
              >
                <StatusLetter letter={f.status} />
                <FileLabel path={f.path} orig={f.origPath} />
                {f.binary ? (
                  <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
                    binary
                  </span>
                ) : (
                  <span className="shrink-0 font-mono text-[10.5px]">
                    <span className="text-success">+{f.additions}</span>{" "}
                    <span className="text-destructive">−{f.deletions}</span>
                  </span>
                )}
              </button>
              <button
                type="button"
                aria-label={`History of ${f.path}`}
                title="History of this file"
                onClick={() => onHistory(f.path)}
                className="hidden shrink-0 text-muted-foreground hover:text-foreground group-hover:block"
              >
                <History className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
};

const FileRow: React.FC<{
  entry: StatusEntry;
  letter: string;
  active: boolean;
  busy: boolean;
  onOpen: () => void;
  actions: { label: string; icon: React.ReactNode; onClick: () => void; danger?: boolean }[];
}> = ({ entry, letter, active, busy, onOpen, actions }) => (
  <div
    className={cn(
      "group mx-2 flex items-center gap-2 rounded-md px-2 py-1 hover:bg-secondary/60",
      active && "bg-secondary",
    )}
  >
    <button
      type="button"
      onClick={onOpen}
      className="flex min-w-0 flex-1 items-center gap-2 text-left"
    >
      <StatusLetter letter={letter} />
      <FileLabel path={entry.path} orig={entry.origPath} />
    </button>
    <span className="flex shrink-0 gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
      {actions.map((a) => (
        <button
          key={a.label}
          type="button"
          title={a.label}
          aria-label={`${a.label} ${entry.path}`}
          disabled={busy}
          onClick={a.onClick}
          className={cn(
            "rounded p-1 hover:bg-background disabled:opacity-40",
            a.danger ? "text-destructive" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {a.icon}
        </button>
      ))}
    </span>
  </div>
);

function fileTree(
  files: StatusEntry[],
  render: (entry: StatusEntry) => React.ReactNode,
  depth = 0,
): React.ReactNode {
  const folders = new Map<string, StatusEntry[]>();
  const leaves: StatusEntry[] = [];
  for (const file of files) {
    const parts = file.path.split("/");
    if (parts.length === depth + 1) leaves.push(file);
    else {
      const name = parts[depth];
      if (!folders.has(name)) folders.set(name, []);
      folders.get(name)!.push(file);
    }
  }
  return (
    <>
      {[...folders].map(([name, children]) => (
        <details key={name} open className="ml-3 text-xs">
          <summary className="cursor-pointer py-1">
            {name} <span className="text-muted-foreground">{children.length}</span>
          </summary>
          <div className="border-l">{fileTree(children, render, depth + 1)}</div>
        </details>
      ))}
      {leaves.map(render)}
    </>
  );
}

export const WorkingPanel: React.FC<{
  entries: StatusEntry[];
  branch: string;
  onPush?: () => void;
  busy: boolean;
  merging: boolean;
  opened: OpenFile | null;
  onOpenFile: (f: OpenFile) => void;
  onStage: (paths: string[]) => void;
  onUnstage: (paths: string[]) => void;
  onDiscard: (paths: string[]) => void;
  onStageAll: () => void;
  onUnstageAll: () => void;
  onCommit: (message: string, amend: boolean) => Promise<boolean>;
}> = ({
  entries,
  branch,
  onPush,
  busy,
  merging,
  opened,
  onOpenFile,
  onStage,
  onUnstage,
  onDiscard,
  onStageAll,
  onUnstageAll,
  onCommit,
}) => {
  const [summary, setSummary] = React.useState("");
  const [description, setDescription] = React.useState("");
  const [push, setPush] = React.useState(false);
  const [tree, setTree] = React.useState(true);
  const [amend, setAmend] = React.useState(false);

  const conflicted = entries.filter((e) => e.conflicted);
  const staged = entries.filter((e) => !e.conflicted && !e.untracked && e.index !== ".");
  const unstaged = entries.filter((e) => !e.conflicted && (e.untracked || e.worktree !== "."));
  const canCommit =
    !busy &&
    !conflicted.length &&
    (merging || amend || staged.length > 0) &&
    (!!summary.trim() || (amend && !description.trim()));

  const submit = async () => {
    if (!canCommit) return;
    const message = [summary.trim(), description.trim()].filter(Boolean).join("\n\n");
    if (await onCommit(message, amend)) {
      setSummary("");
      setDescription("");
      setAmend(false);
      if (push) onPush?.();
      setPush(false);
    }
  };

  const group = (title: string, files: StatusEntry[], stagedSide = false) => {
    const render = (e: StatusEntry) => {
      const kind = stagedSide ? "staged" : e.untracked ? "untracked" : "unstaged";
      return (
        <FileRow
          key={e.path}
          entry={e}
          busy={busy}
          letter={e.conflicted ? "U" : stagedSide ? e.index : e.untracked ? "?" : e.worktree}
          active={opened?.path === e.path && opened.target.kind === kind}
          onOpen={() =>
            onOpenFile({
              target: { kind },
              path: e.path,
              origPath: e.origPath,
              label: `${e.path} (${kind})`,
            })
          }
          actions={
            stagedSide
              ? [
                  {
                    label: "Unstage",
                    icon: <Minus size={14} />,
                    onClick: () => onUnstage([e.path]),
                  },
                ]
              : [
                  {
                    label: e.conflicted ? "Mark resolved (stage)" : "Stage",
                    icon: <Plus size={14} />,
                    onClick: () => onStage([e.path]),
                  },
                  ...(e.conflicted
                    ? []
                    : [
                        {
                          label: e.untracked ? "Delete the file" : "Discard changes",
                          icon: <Undo2 size={14} />,
                          onClick: () => onDiscard([e.path]),
                          danger: true,
                        },
                      ]),
                ]
          }
        />
      );
    };
    return (
      <section className="git-group">
        <div className="flex items-center justify-between gap-1 p-2 text-[13px] font-medium">
          {title} ({files.length})
          {!!files.length && (stagedSide || !conflicted.length) && (
            <button
              className="git-action"
              disabled={busy}
              onClick={stagedSide ? onUnstageAll : onStageAll}
            >
              {stagedSide ? "Unstage all" : "Stage all changes"}
            </button>
          )}
        </div>
        <div className="min-h-0 overflow-auto">
          {tree ? fileTree(files, render) : files.map(render)}
        </div>
      </section>
    );
  };

  return (
    <div className="git-working">
      <div className="flex items-center justify-center gap-1 border-b p-2 text-[13px]">
        <span className="shrink-0">
          {entries.length
            ? `${entries.length} file change${entries.length === 1 ? "" : "s"} on`
            : "Clean on"}
        </span>
        <span className="truncate rounded-sm bg-[#106c80] px-1 text-white">{branch}</span>
      </div>
      <div className="git-modes">
        <button aria-pressed={!tree} onClick={() => setTree(false)}>
          <List size={14} /> Path
        </button>
        <button aria-pressed={tree} onClick={() => setTree(true)}>
          <ListTree size={14} /> Tree
        </button>
      </div>
      {!!conflicted.length && group("Conflicts", conflicted)}
      {group("Unstaged files", unstaged)}
      {group("Staged files", staged, true)}
      <form
        className="git-compose"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            void submit();
          }
        }}
      >
        <strong className="flex items-center gap-2 text-sm">
          <GitCommitHorizontal size={18} /> Commit
        </strong>
        <input
          aria-label="Commit summary"
          placeholder={amend ? "Summary (blank keeps old message)" : "Commit summary"}
          value={summary}
          onChange={(e) => setSummary(e.target.value)}
        />
        <textarea
          aria-label="Description"
          placeholder="Description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
        <label>
          <input type="checkbox" checked={amend} onChange={(e) => setAmend(e.target.checked)} />{" "}
          Amend last commit
        </label>
        {onPush && (
          <label>
            <input type="checkbox" checked={push} onChange={(e) => setPush(e.target.checked)} />{" "}
            Review push after committing
          </label>
        )}
        <button className="git-action" disabled={!canCommit}>
          {conflicted.length
            ? "Resolve conflicts to commit"
            : !staged.length && !amend && !merging
              ? "Stage changes to commit"
              : amend
                ? "Amend last commit"
                : `Commit ${staged.length} file${staged.length === 1 ? "" : "s"}`}
        </button>
      </form>
    </div>
  );
};
