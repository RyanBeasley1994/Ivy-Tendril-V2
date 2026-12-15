import React from "react";
import { ArrowUpRight, ChevronRight, CircleHelp, LoaderCircle, Workflow } from "lucide-react";
import type { ParsedTurn } from "./TurnActivity";
import { extractPlanQuestions } from "../../utils/questionMarkdown";

interface Props {
  content: string;
  live: boolean;
  turn: ParsedTurn | null;
  renderText: (text: string, key: string) => React.ReactNode;
  draft: (prompt: string) => void;
}

// The plain list is also readable in notifications and on clients without action cards.
export function managerActions(text: string) {
  const match = /(?:^|\n)Next actions:\r?\n((?:- [^\r\n]+(?:\r?\n|$)){1,3})$/i.exec(text.trimEnd());
  if (!match || match[1].includes("```")) return { body: text, actions: [] };
  const actions = match[1]
    .trim()
    .split(/\r?\n/)
    .map((s) => s.slice(2).trim());
  if (actions.some((s) => !s || s.length > 180 || s.startsWith("/")))
    return { body: text, actions: [] };
  return { body: text.slice(0, match.index).trimEnd(), actions: [...new Set(actions)] };
}

export function ManagerReply({ content, live, turn, renderText, draft }: Props) {
  const tools = React.useMemo(
    () =>
      turn?.nodes.flatMap((node) =>
        node.kind === "tool-group"
          ? node.tools
          : node.event.kind === "tool-use"
            ? [node.event.tool]
            : [],
      ) ?? [],
    [turn],
  );
  const active = tools
    .slice()
    .reverse()
    .find((t) => t.result === undefined && !t.isError);
  const { body, actions } = live ? { body: content, actions: [] } : managerActions(content);
  const questions = React.useMemo(
    () => (body.includes("questions") ? extractPlanQuestions(body) : []),
    [body],
  );
  const status = active
    ? active.description || active.name
    : tools.length
      ? "Reviewing results"
      : "Thinking";
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {(live || tools.length > 0) && (
        <details className="group/work overflow-hidden rounded-xl border border-border/80 bg-muted/25 text-xs">
          <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 hover:bg-muted/50">
            {live ? (
              <LoaderCircle className="size-4 shrink-0 text-emerald-600 motion-safe:animate-spin" />
            ) : (
              <Workflow className="size-4 shrink-0 text-muted-foreground" />
            )}
            <span role="status" className="min-w-0 flex-1 truncate font-medium">
              {live ? status : "Activity"}
            </span>
            {!!tools.length && (
              <span className="font-mono text-[11px] text-muted-foreground">
                {tools.length} {tools.length === 1 ? "call" : "calls"}
              </span>
            )}
            <ChevronRight className="size-3.5 text-muted-foreground group-open/work:rotate-90 motion-safe:transition-transform" />
          </summary>
          <ol className="max-h-48 overflow-auto border-t border-border/60 px-3 py-1">
            {!tools.length && (
              <li className="py-2 text-muted-foreground">Waiting for the first tool call.</li>
            )}
            {tools.map((t, i) => (
              <li key={t.toolUseId || i} className="flex items-baseline gap-2 py-1.5">
                <span className="font-mono text-[10px] text-muted-foreground">{i + 1}</span>
                <span className="min-w-0 flex-1 break-words">{t.description || t.name}</span>
                <span className={t.isError ? "text-destructive" : "text-muted-foreground"}>
                  {t.isError
                    ? "Failed"
                    : t.result !== undefined
                      ? "Returned"
                      : live
                        ? "Running"
                        : "No result"}
                </span>
              </li>
            ))}
          </ol>
          {live && (
            <div aria-hidden="true" className="h-0.5 bg-emerald-500/50 motion-safe:animate-pulse" />
          )}
        </details>
      )}
      {body &&
        (questions.length ? (
          <section
            aria-label="Manager question"
            className="rounded-xl border border-amber-500/40 bg-amber-500/5 p-3"
          >
            <div className="mb-2 flex items-center gap-2 text-xs font-medium">
              <CircleHelp className="size-4 text-amber-600" />
              Manager question
            </div>
            {renderText(body, "body")}
          </section>
        ) : (
          renderText(body, "body")
        ))}
      {!!actions.length && (
        <section aria-label="Suggested actions" className="flex flex-col gap-1.5">
          <span className="text-[11px] font-medium text-muted-foreground">
            Next actions · click to draft
          </span>
          {actions.map((action) => (
            <button
              type="button"
              key={action}
              onClick={() => draft(action)}
              className="flex w-full items-center gap-3 rounded-lg border border-border bg-background px-3 py-2.5 text-left text-xs font-medium hover:border-primary/50 hover:bg-muted"
            >
              <span className="min-w-0 flex-1 break-words">{action}</span>
              <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground" />
            </button>
          ))}
        </section>
      )}
    </div>
  );
}
