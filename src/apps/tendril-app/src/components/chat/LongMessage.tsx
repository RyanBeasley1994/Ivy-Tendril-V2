import React, { useState } from "react";
import { Check, ChevronDown, Copy } from "lucide-react";
import { useTranslation } from "../../i18n";

/**
 * A message you sent that is long or written in markdown (a Strix finding, a pasted report, a list).
 * The plain bubble shows those as one wall of raw `###` and `**`, so they get a titled card instead:
 * the first heading or line as its title, the body rendered as markdown, and a fade with "Show all"
 * when it runs long. Short, plain messages keep the ordinary bubble.
 */

/** Long, many-lined, or carrying a markdown heading or code fence. */
export function isStructuredMessage(content: string): boolean {
  if (content.length > 400) return true;
  if (content.split("\n").length > 6) return true;
  return /^(#{1,6}\s|```)/m.test(content);
}

const stripMarkdown = (s: string) =>
  s
    .replace(/^#{1,6}\s+/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();

/** The first heading, else the first line of prose, trimmed to a headline's length. */
export function messageTitle(content: string): string {
  const heading = /^#{1,6}\s+(.+)$/m.exec(content)?.[1];
  const first = heading ?? content.split("\n").find((l) => l.trim() && !l.startsWith("```")) ?? "";
  const title = stripMarkdown(first);
  return title.length > 110 ? `${title.slice(0, 107)}...` : title;
}

export const LongMessage: React.FC<{
  content: string;
  /** Renders the markdown the way the rest of the thread does. */
  renderMarkdown: (content: string, key: string) => React.ReactNode;
}> = ({ content, renderMarkdown }) => {
  const { t } = useTranslation("chat");
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const lines = content.split("\n").length;
  const long = content.length > 1200 || lines > 22;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* The text is on screen to select by hand. */
    }
  };

  return (
    <div className="w-full self-stretch text-left" data-testid="long-message">
      <div className="flex items-start gap-3 border-b border-border/60 pb-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold leading-snug text-foreground" title={messageTitle(content)}>
            {messageTitle(content)}
          </p>
          <p className="mt-0.5 font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
            {t("messageRow.longMessage.lines", { count: lines })}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void copy()}
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          {copied ? <Check className="size-3 text-success" aria-hidden /> : <Copy className="size-3" aria-hidden />}
          {copied ? t("messageRow.longMessage.copied") : t("messageRow.longMessage.copy")}
        </button>
      </div>
      <div
        className={`mt-2 overflow-hidden ${long && !open ? "max-h-72" : ""}`}
        style={long && !open ? { maskImage: "linear-gradient(to bottom, black 65%, transparent)", WebkitMaskImage: "linear-gradient(to bottom, black 65%, transparent)" } : undefined}
        data-testid="long-message-body"
      >
        {renderMarkdown(content, "body")}
      </div>
      {long && (
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
          data-testid="long-message-toggle"
        >
          <ChevronDown className={`size-3.5 transition-transform ${open ? "rotate-180" : ""}`} aria-hidden />
          {open ? t("messageRow.longMessage.showLess") : t("messageRow.longMessage.showMore")}
        </button>
      )}
    </div>
  );
};
