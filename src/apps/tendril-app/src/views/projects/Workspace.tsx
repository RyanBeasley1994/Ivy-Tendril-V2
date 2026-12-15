import React from "react";
import { serviceStore } from "../../state/serviceStore";
import { chatStore } from "../../state/chatStore";
import { isManagerNote, rememberedTab } from "./managerChat";
import { bridge } from "../../api/bridge";
import { describeBridgeError } from "../../types/api";
import { PrimaryButton } from "../../components/page/kit";

export function Splitter({ width, resize }: { width: number; resize: (n: number) => void }) {
  return (
    <div
      role="separator"
      aria-label="Manager width"
      aria-orientation="vertical"
      aria-valuenow={width}
      aria-valuemin={32}
      aria-valuemax={72}
      tabIndex={0}
      title="Drag to resize · Double-click to reset"
      onDoubleClick={() => resize(50)}
      onKeyDown={(e) => {
        if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
          e.preventDefault();
          resize(
            e.key === "Home"
              ? 32
              : e.key === "End"
                ? 72
                : width + (e.key === "ArrowRight" ? 2 : -2),
          );
        }
      }}
      onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const box = e.currentTarget.parentElement!.getBoundingClientRect();
        resize(Math.round(((e.clientX - box.left) * 100) / box.width));
      }}
      className="group relative hidden w-2 shrink-0 cursor-col-resize touch-none select-none items-center justify-center focus-visible:bg-primary/20 lg:flex"
    >
      <span className="absolute inset-y-0 w-px bg-border group-hover:bg-primary" />
      <span className="z-10 h-9 w-1 rounded-full bg-input group-hover:bg-primary" />
    </div>
  );
}

type Preview = { at: number; lines: { role: string; text: string }[] };
const key = "forge.managerPreviews.v1";
const scope = (name: string, tab: string) => {
  const info = serviceStore.getState().info;
  if (info?.state !== "Connected" || (!info.tendrilHome && !info.host)) return null;
  return JSON.stringify([
    info.scheme,
    info.host,
    info.ownership === "Remote" ? info.port : null,
    info.tendrilHome,
    name,
    tab,
  ]);
};
const read = (): Record<string, Preview> => {
  try {
    return JSON.parse(localStorage.getItem(key) || "{}") ?? {};
  } catch {
    return {};
  }
};
export function forgetPreview(name: string, tab: string) {
  try {
    const id = scope(name, tab);
    if (id) {
      const data = read();
      delete data[id];
      localStorage.setItem(key, JSON.stringify(data));
    }
  } catch {
    /* optional cache */
  }
}
export function usePreview(name: string, tab: string, sessionId: string | null, ready: boolean) {
  React.useEffect(() => {
    if (!ready || !sessionId) return;
    const id = scope(name, tab);
    if (!id) return;
    let previous = "";
    const save = () => {
      const { activeSession: s, isGenerating } = chatStore.getState();
      if (!s || s.id !== sessionId || isGenerating || scope(name, tab) !== id) return;
      const last = s.messages.at(-1);
      const version = [s.updatedAt, last?.id, last?.content.length].join("-");
      if (version === previous) return;
      previous = version;
      const lines = s.messages
        .slice(-32)
        .filter(
          (m) => !isManagerNote(m) && m.content.trim() && ["assistant", "user"].includes(m.role),
        )
        .slice(-6)
        .map((m) => ({ role: m.role, text: m.content.slice(0, 1600) }));
      const data = read();
      data[id] = { at: Date.now(), lines };
      const recent = Object.entries(data)
        .filter(([, v]) => Date.now() - v.at < 7 * 86400000)
        .sort((a, b) => b[1].at - a[1].at)
        .slice(0, 15);
      try {
        localStorage.setItem(key, JSON.stringify(Object.fromEntries(recent)));
      } catch {
        /* in-memory cache still works */
      }
    };
    save();
    return chatStore.subscribe(save);
  }, [name, tab, sessionId, ready]);
}
export function PreviewPane({ name, tab }: { name: string; tab?: string }) {
  const id = scope(name, tab || rememberedTab(name) || "main");
  const preview = id ? read()[id] : null;
  if (!preview?.lines?.length || Date.now() - preview.at >= 7 * 86400000)
    return <p className="p-6 text-sm text-muted-foreground">Opening the manager…</p>;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
      <p role="status" className="text-xs text-muted-foreground">
        Saved preview · Refreshing conversation…
      </p>
      <div className="flex min-h-0 flex-1 flex-col justify-end gap-4 overflow-hidden">
        {preview.lines.map((m, i) => (
          <p
            key={i}
            className={
              "shrink-0 whitespace-pre-wrap break-words text-sm " +
              (m.role === "user" ? "ml-auto max-w-[85%] rounded-xl bg-secondary p-3" : "")
            }
          >
            {m.text}
          </p>
        ))}
      </div>
    </div>
  );
}

export function MemoryEditor({
  project,
  files,
  refresh,
}: {
  project: string;
  files: string[];
  refresh: () => void;
}) {
  const [file, pick] = React.useState("");
  const [kind, choose] = React.useState("Decision");
  const [text, edit] = React.useState("");
  const [original, setOriginal] = React.useState("");
  const [pending, set] = React.useState(false);
  const [notice, tell] = React.useState("");
  const load = async (name: string) => {
    if (text !== original && !window.confirm("Discard unsaved edits?")) return;
    set(true);
    tell("");
    try {
      const next = name ? (await bridge.getProjectMemory(project, name)).content : "";
      edit(next);
      setOriginal(next);
      pick(name);
    } catch (e) {
      tell(describeBridgeError(e));
    } finally {
      set(false);
    }
  };
  const save = async () => {
    set(true);
    try {
      if (file && (await bridge.getProjectMemory(project, file)).content !== original)
        throw new Error("This note changed elsewhere. Copy your edits and reopen the file.");
      const name = file || kind.toLowerCase() + "-" + Date.now() + ".md";
      const content = file
        ? text
        : "# " + kind + " · " + text.trim().split("\n")[0].slice(0, 65) + "\n\n" + text.trim();
      await bridge.saveProjectMemory(project, name, content);
      refresh();
      pick("");
      edit("");
      setOriginal("");
      tell("Saved to project memory.");
    } catch (e) {
      tell(describeBridgeError(e));
    } finally {
      set(false);
    }
  };
  return (
    <div className="space-y-3 p-4 text-xs">
      <div className="flex flex-wrap gap-2">
        <select
          aria-label="Project note"
          disabled={pending}
          className="max-w-full rounded-md border border-input bg-background p-2"
          value={file}
          onChange={(e) => void load(e.target.value)}
        >
          <option value="">New note</option>
          {files.map((f) => (
            <option key={f}>{f}</option>
          ))}
        </select>
        {!file && (
          <select
            aria-label="Note type"
            className="rounded-md border border-input bg-background p-2"
            value={kind}
            onChange={(e) => choose(e.target.value)}
          >
            {["Decision", "Preference", "Recurring issue", "Procedure"].map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        )}
      </div>
      <textarea
        aria-label="Memory content"
        placeholder="What should the manager remember across conversations?"
        disabled={pending}
        rows={file ? 10 : 4}
        value={text}
        onChange={(e) => edit(e.target.value)}
        className="w-full rounded-lg border border-input bg-background p-3 text-sm"
      />
      <PrimaryButton
        disabled={pending || !text.trim() || text === original}
        onClick={() => void save()}
      >
        Save memory
      </PrimaryButton>
      <p role="status" className="text-muted-foreground">
        {notice}
      </p>
    </div>
  );
}
