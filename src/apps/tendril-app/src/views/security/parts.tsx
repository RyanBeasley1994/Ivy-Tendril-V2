import React from "react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { Check, Copy } from "lucide-react";
import { describeBridgeError } from "../../types/api";
import { notificationsStore } from "../../state/notificationsStore";
import { isTauri } from "../../utils/tauri";
import { markdownToPdf } from "./pdf";

export const FINISHED = ["done", "failed", "stopped"];

/** Strix prints colour codes and box drawing; the log view wants plain text. */
export const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");

/** One command with a copy button. */
export const Cmd: React.FC<{ text: string; testId?: string }> = ({ text, testId }) => {
  const [copied, setCopied] = React.useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* The command is on screen to select by hand. */
    }
  };
  return (
    <div className="flex items-stretch overflow-hidden rounded-lg border border-border/80 bg-muted/60">
      <code className="min-w-0 flex-1 select-all whitespace-pre-wrap break-all px-3 py-2 font-mono text-[12px] leading-relaxed" data-testid={testId}>
        {text}
      </code>
      <button
        type="button"
        onClick={() => void copy()}
        aria-label={copied ? "Copied" : "Copy the command"}
        className="flex w-16 shrink-0 items-center justify-center gap-1 border-l border-border/80 text-[11px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
      >
        {copied ? <Check className="size-3.5 text-success" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
};

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const inlineMd = (s: string): string =>
  escapeHtml(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, "<em>$1</em>")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, text: string, href: string) => `<a href="${escapeHtml(href)}">${text}</a>`);

/** Just enough markdown for a Strix report to read well printed: headings, lists, code fences,
 * quotes, bold/italic/code/links. Not a general-purpose renderer, only for the PDF export below. */
export function markdownToHtml(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let listType: "ul" | "ol" | null = null;
  const closeList = () => {
    if (listType) out.push(`</${listType}>`);
    listType = null;
  };
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    const fence = /^```(\w*)\s*$/.exec(line);
    if (fence) {
      closeList();
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        body.push(lines[i]);
        i++;
      }
      i++;
      out.push(`<pre><code>${escapeHtml(body.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      closeList();
      out.push(`<h${heading[1].length}>${inlineMd(heading[2])}</h${heading[1].length}>`);
      i++;
      continue;
    }
    if (/^\s*([-*]\s*){3,}$/.test(line) && line.trim().length >= 3) {
      closeList();
      out.push("<hr/>");
      i++;
      continue;
    }
    const ul = /^\s*[-*]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+\.\s+(.*)$/.exec(line);
    if (ul || ol) {
      const wantType = ul ? "ul" : "ol";
      if (listType !== wantType) {
        closeList();
        out.push(`<${wantType}>`);
        listType = wantType;
      }
      out.push(`<li>${inlineMd((ul ?? ol)![1])}</li>`);
      i++;
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      closeList();
      out.push(`<blockquote>${inlineMd(quote[1])}</blockquote>`);
      i++;
      continue;
    }
    if (line.trim() === "") {
      closeList();
      i++;
      continue;
    }
    closeList();
    out.push(`<p>${inlineMd(line)}</p>`);
    i++;
  }
  closeList();
  return out.join("\n");
}

/** Hands bytes to the user as a file: a save dialog in the desktop app, a download in a browser. */
async function saveFile(name: string, bytes: Uint8Array, type: string, filter: { name: string; extensions: string[] }): Promise<void> {
  try {
    if (isTauri()) {
      const path = await save({ defaultPath: name, filters: [filter] });
      if (!path) return;
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      await invoke("cmd_save_file", { path, dataBase64: btoa(bin) });
      notificationsStore.notifySuccess("Saved", `Saved ${name}.`);
      return;
    }
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (e) {
    notificationsStore.notifyError(describeBridgeError(e), `Could not save ${name}`);
  }
}

const safeName = (title: string) => title.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "security-report";

/** Saves a report as a PDF. The PDF is built here (see pdf.ts) because the desktop webview has no print
 * panel to "Save as PDF" from. */
export async function exportReportAsPdf(title: string, markdown: string): Promise<void> {
  await saveFile(`${safeName(title)}.pdf`, markdownToPdf(markdown), "application/pdf", { name: "PDF", extensions: ["pdf"] });
}

/** Saves a report as a Markdown file. */
export async function exportReportAsMarkdown(title: string, markdown: string): Promise<void> {
  await saveFile(`${safeName(title)}.md`, new TextEncoder().encode(markdown), "text/markdown", { name: "Markdown", extensions: ["md"] });
}

export interface Fix {
  title: string;
  why: string;
  commands: string[];
}

/** Where every command runs. */
export const ON_SERVER = "On the server, in the coding-env folder:";

const REBUILD = "./scripts/compose.sh --profile strix up -d --build strix";
const RECREATE = "./scripts/compose.sh --profile strix up -d --force-recreate strix";
const CHOWN = "docker run --rm -v coding-env_strix-data:/d alpine chown $(id -u):$(id -g) /d";

/**
 * Turns an error or a scan log into the commands that usually fix it. Matches are on text the scanner,
 * Strix and Docker are known to print; anything else gets the generic "read the scanner's log" fix.
 */
export function diagnose(raw: string | null | undefined): Fix | null {
  const t = stripAnsi(raw ?? "").toLowerCase();
  if (!t.trim()) return null;
  if (t.includes("docker not installed") || t.includes("'docker' cli was not found")) {
    return {
      title: "The scanner image is out of date",
      why: "It was built before the Docker command was added to it. Pull the latest and rebuild it.",
      commands: ["git pull", REBUILD],
    };
  }
  if (t.includes("permission denied (os error 13)") || (t.includes("permission denied") && t.includes("/strix-data"))) {
    return {
      title: "The shared scanner folder belongs to root",
      why: "Tendril cannot write into it. This hands it to your server user, then you can save again.",
      commands: [CHOWN],
    };
  }
  if (t.includes("permission denied") && t.includes("docker")) {
    return {
      title: "The scanner cannot use the Docker guard socket",
      why: "The scanner container was started before the guard socket existed, so it lacks the socket's group. Recreate it.",
      commands: [RECREATE, "docker logs strix --tail 30"],
    };
  }
  if (t.includes("cannot connect to the docker daemon") || t.includes("error while fetching server api version") || t.includes("docker daemon")) {
    return {
      title: "The scanner cannot reach Docker",
      why: "Check the guard is up, then recreate the scanner so it reconnects.",
      commands: ["docker logs docker-guard --tail 30", "./scripts/compose.sh up -d docker-guard", RECREATE],
    };
  }
  if (t.includes("no such network") || t.includes("strix-code") && t.includes("not found") || t.includes("strix-web") && t.includes("not found")) {
    return {
      title: "The scanner's networks are missing",
      why: "Starting the scanner creates them.",
      commands: [REBUILD],
    };
  }
  if (t.includes("forbidden") || t.includes("denied by") || t.includes("403")) {
    return {
      title: "The Docker guard refused something",
      why: "It blocks risky container settings. This shows what it refused, so it can be fixed or allowed on purpose.",
      commands: ["docker logs docker-guard 2>&1 | grep DENY | tail -20"],
    };
  }
  if (t.includes("trusted access") || t.includes("cannot assist") || t.includes("can't assist") || t.includes("unable to help") || t.includes("refus")) {
    return {
      title: "The model refused the task",
      why: "OpenAI models turn down offensive-security work unless the account has Trusted Access for Cyber. Request it, or choose another model in Setup.",
      commands: [],
    };
  }
  if (t.includes("401") || t.includes("invalid api key") || t.includes("incorrect api key") || t.includes("authentication") || t.includes("not logged in")) {
    return {
      title: "The model sign-in or key was rejected",
      why: "Open Setup, step 2, and sign in again or paste the key again.",
      commands: [],
    };
  }
  return {
    title: "Read what the scanner says",
    why: "Nothing here matches a known problem. The scanner's own log usually names it.",
    commands: ["docker logs strix --tail 80"],
  };
}

/** A fix as a card: what is wrong, why, then the commands to copy. */
export const FixCard: React.FC<{ fix: Fix }> = ({ fix }) => (
  <div className="space-y-2.5 rounded-xl border border-warning/40 bg-warning/5 p-3.5" data-testid="fix-card">
    <p className="text-sm font-medium">{fix.title}</p>
    <p className="text-[13px] text-muted-foreground">{fix.why}</p>
    {fix.commands.length > 0 && (
      <>
        <p className="text-xs text-muted-foreground">{ON_SERVER}</p>
        {fix.commands.map((c) => (
          <Cmd key={c} text={c} />
        ))}
      </>
    )}
  </div>
);
