import React from "react";
import { Check, AlertTriangle } from "lucide-react";
import type { ToolUsePresentation } from "@ivy-interactive/components/tendril";
import type { ParsedTurn } from "./TurnActivity";

export function turnTools(turn: ParsedTurn | null) {
  return (
    turn?.nodes.flatMap((node) =>
      node.kind === "tool-group"
        ? node.tools
        : node.event.kind === "tool-use"
          ? [node.event.tool]
          : [],
    ) ?? []
  );
}

export function toolLabel(tool: ToolUsePresentation) {
  if (tool.description?.trim()) return tool.description.trim();
  // Show a basename for file tools. Shell commands and tool output can contain credentials.
  const path = tool.input?.file_path ?? tool.input?.path ?? tool.input?.filePath;
  const file = typeof path === "string" ? path.split(/[\\/]/).pop() : "";
  const name = tool.name?.toLowerCase() ?? "tool";
  const command = tool.input?.command ?? tool.input?.cmd;
  if (["bash", "shell", "exec_command"].includes(name) && typeof command === "string") {
    const cmd = command.trim().replace(/^(?:\/bin\/)?(?:ba|z)?sh -[lc]+ ["']?/, "");
    if (/^(?:git (?:status|diff|log|show)|gh pr (?:view|checks))\b/.test(cmd))
      return "Checking repository changes";
    if (/^(?:rg|grep|find|ls)\b/.test(cmd)) return "Searching files";
    if (/^(?:cat|head|tail|sed)\b/.test(cmd)) return "Inspecting files";
    if (/^(?:playwright|(?:npx|pnpm exec) playwright)\b/.test(cmd)) return "Running browser checks";
    if (/^(?:pytest|vitest|cargo test|(?:npm|pnpm|yarn) (?:run )?test)\b/.test(cmd))
      return "Running tests";
    if (/^(?:cargo|pnpm|npm|yarn) (?:run )?build\b/.test(cmd)) return "Building the project";
    if (/^(?:cargo check|tsc|pnpm typecheck)\b/.test(cmd)) return "Checking types";
  }
  const verb: Record<string, string> = {
    read: "Reading",
    read_file: "Reading",
    edit: "Editing",
    write: "Writing",
    write_file: "Writing",
    grep: "Searching",
    glob: "Finding files",
    bash: "Running a command",
    shell: "Running a command",
    exec_command: "Running a command",
    websearch: "Searching the web",
  };
  return [verb[name] || tool.name || "Using a tool", file].filter(Boolean).join(" ");
}

function Elapsed({ timestamp }: { timestamp?: string }) {
  const [start] = React.useState(Date.now);
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - (Date.parse(timestamp ?? "") || start)) / 1000));
  return (
    <span className="ml-auto font-mono text-[11px] tabular-nums text-muted-foreground">
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </span>
  );
}

export function LiveActivity({
  turn,
  timestamp,
  writing = false,
}: {
  turn: ParsedTurn | null;
  timestamp?: string;
  writing?: boolean;
}) {
  const tools = React.useMemo(() => turnTools(turn), [turn]);
  const active = tools.filter((t) => t.result === undefined && !t.isError);
  const recent = tools.filter((t) => t.result !== undefined || t.isError).slice(-2);
  const last = turn?.nodes.at(-1);
  const event = last?.kind === "single" ? last.event : null;
  const label =
    event?.kind === "error"
      ? "Agent reported an error"
      : event?.kind === "result"
        ? "Finishing the turn"
        : event?.kind === "status" && !/^working[.… ]*$/i.test(event.text)
          ? event.text
          : active.length
            ? toolLabel(active[active.length - 1])
            : event?.kind === "assistant-text" || (!event && writing)
              ? "Writing a reply"
              : event?.kind === "thinking"
                ? "Thinking"
                : recent.length
                  ? "Reviewing results"
                  : "Waiting for the first update";
  return (
    <div className="my-2 min-w-0 rounded-lg border border-border/70 bg-muted/25 px-3 py-2 text-xs">
      <div className="flex items-center gap-2">
        <span
          className="flex h-4 shrink-0 items-center gap-0.5 text-emerald-600 dark:text-emerald-400"
          aria-hidden="true"
        >
          {[7, 14, 10, 5].map((height, i) => (
            <span
              key={height}
              className="w-0.5 rounded-full bg-current motion-safe:animate-pulse"
              style={{ height, animationDelay: i * 140 + "ms", animationDuration: "1.1s" }}
            />
          ))}
        </span>
        <span role="status" title={label} className="min-w-0 truncate font-medium text-foreground">
          {label}
        </span>
        {active.length > 1 && (
          <span className="shrink-0 text-muted-foreground">{active.length} active</span>
        )}
        <Elapsed timestamp={timestamp} />
      </div>
      {recent.length > 0 && (
        <ol className="mt-1.5 space-y-1 border-l border-border pl-3 ml-1">
          {recent.map((t) => (
            <li
              key={t.toolUseId}
              className="flex items-center gap-1.5 text-[11px] text-muted-foreground"
            >
              {t.isError ? (
                <AlertTriangle aria-label="Failed" className="size-3 shrink-0 text-destructive" />
              ) : (
                <Check aria-label="Returned" className="size-3 shrink-0 text-emerald-600" />
              )}
              <span className="truncate">{toolLabel(t)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
