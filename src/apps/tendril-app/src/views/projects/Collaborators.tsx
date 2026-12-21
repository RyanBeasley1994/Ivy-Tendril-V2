import React from "react";
import { AlertTriangle, Check, Copy, Link2, Send, Unlink, Users } from "lucide-react";
import { cn } from "@ivy-interactive/components/ui";
import type { PeerEntry, PeerFeed, PeerStatus } from "../../types/projectAssets";
import { bridge } from "../../api/bridge";
import { formatAge } from "../../utils/commandCenter";
import { Card, GhostButton, Label, Pill, PrimaryButton, type Tone } from "../../components/page/kit";

/**
 * Who else is working on this repo, and what their agents are doing. Polled while the page is open: it
 * feeds both the header chip and the Collaborators panel, so one request serves both.
 */
export const usePeers = (project: string): { status: PeerStatus | null; reload: () => Promise<void> } => {
  const [status, setStatus] = React.useState<PeerStatus | null>(null);
  const reload = React.useCallback(
    () =>
      bridge
        .peerStatus(project)
        .then(setStatus)
        // A daemon without the route, or one that cannot be reached, just has nobody linked.
        .catch(() => setStatus(null)),
    [project],
  );
  React.useEffect(() => {
    setStatus(null);
    void reload();
    const timer = window.setInterval(() => void reload(), 8_000);
    return () => window.clearInterval(timer);
  }, [reload]);
  return { status, reload };
};

const running = (f?: PeerFeed | null) =>
  f ? f.missions.filter((m) => m.state === "Running" || m.state === "Review").length + f.tasks.length : 0;

const ago = (iso: string) => `${formatAge(Math.max(0, Date.now() - Date.parse(iso)))} ago`;

const initial = (name: string) => (name.trim()[0] ?? "?").toUpperCase();

/** A small avatar with a presence dot. */
export const Avatar: React.FC<{ name: string; online?: boolean; className?: string }> = ({ name, online, className }) => (
  <span className={cn("relative grid size-7 shrink-0 place-items-center rounded-full bg-primary/15 text-[12px] font-semibold text-primary", className)} title={name}>
    {initial(name)}
    {online !== undefined && (
      <span className={cn("absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full border-2 border-background", online ? "bg-emerald-400" : "bg-muted-foreground/50")} />
    )}
  </span>
);

/** The header chip: who is here and how busy they are; clicking opens the panel. */
export const PresenceChip: React.FC<{ status: PeerStatus | null; onOpen: () => void }> = ({ status, onOpen }) => {
  if (!status || status.peers.length === 0) return null;
  const unread = status.peers.reduce((n, p) => n + p.unread, 0);
  const clashes = status.peers.reduce((n, p) => n + p.overlaps.length, 0);
  return (
    <button type="button" onClick={onOpen} data-testid="presence-chip" title="Open collaborators"
      className="flex h-8 shrink-0 items-center gap-2 rounded-lg border border-border/80 bg-card px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
      <span className="flex -space-x-1.5">
        {status.peers.slice(0, 3).map((p) => <Avatar key={p.peer.id} name={p.peer.name} online={p.online} className="size-5 text-[10px]" />)}
      </span>
      <span className="hidden sm:inline">
        {status.peers.length === 1 ? `${status.peers[0].peer.name}${status.peers[0].online ? ` · ${running(status.peers[0].feed)} running` : " · offline"}` : `${status.peers.length} collaborators`}
      </span>
      {clashes > 0 && <AlertTriangle className="size-3.5 text-amber-400" aria-label="Overlapping work" />}
      {unread > 0 && <span className="rounded-full bg-primary px-1.5 text-[10px] font-semibold text-primary-foreground">{unread}</span>}
    </button>
  );
};

/** A thin strip for the Overview: what each collaborator has running right now, nothing when it is quiet. */
export const OthersStrip: React.FC<{ status: PeerStatus | null; onOpen: () => void }> = ({ status, onOpen }) => {
  const rows = (status?.peers ?? [])
    .filter((p) => p.online && p.feed)
    .map((p) => ({
      id: p.peer.id,
      name: p.peer.name,
      items: [
        ...p.feed!.missions.filter((m) => m.state === "Running" || m.state === "Review" || m.state === "Paused").map((m) => m.title),
        ...p.feed!.tasks.map((t) => t.title),
      ],
    }))
    .filter((r) => r.items.length > 0);
  if (rows.length === 0) return null;
  return (
    <button type="button" onClick={onOpen} data-testid="others-strip" title="Open collaborators"
      className="mx-4 mt-4 flex shrink-0 flex-col gap-1 rounded-lg border border-border/70 bg-card px-3 py-2 text-left hover:bg-accent/40">
      {rows.map((r) => (
        <span key={r.id} className="flex min-w-0 items-center gap-2 text-[12px]">
          <Avatar name={r.name} online className="size-5 text-[10px]" />
          <span className="shrink-0 font-medium text-foreground">{r.name}</span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            {r.items.slice(0, 3).join(" · ")}{r.items.length > 3 ? ` · +${r.items.length - 3}` : ""}
          </span>
        </span>
      ))}
    </button>
  );
};

const stateTone = (s: string): Tone => (s === "Running" ? "ok" : s === "Paused" || s === "Review" ? "warn" : s === "Completed" ? "info" : "mute");

/** Missions that are over: nobody co-programming needs to watch them. */
const FINISHED = new Set(["Completed", "Done", "Cancelled", "Canceled"]);

const Lane: React.FC<{ title: string; feed?: PeerFeed | null; sub?: string; clashPaths: Set<string> }> = ({ title, feed: all, sub, clashPaths }) => {
  const feed = all && { ...all, missions: all.missions.filter((m) => !FINISHED.has(m.state)) };
  return (
  <div className="min-w-0 flex-1 basis-64 space-y-2">
    <div className="flex items-center gap-2"><Label>{title}</Label>{sub && <span className="text-[11px] text-muted-foreground">{sub}</span>}</div>
    {!feed || (feed.missions.length === 0 && feed.tasks.length === 0) ? (
      <div className="rounded-lg border border-dashed border-border/70 px-3 py-4 text-[12px] text-muted-foreground">Nothing running.</div>
    ) : (
      <>
        {feed.missions.map((m) => (
          <div key={m.id} className="rounded-lg border border-border/70 bg-card px-3 py-2.5">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">{m.title}</span>
              <Pill tone={stateTone(m.state)} dot live={m.state === "Running"}>{m.state}</Pill>
            </div>
            <div className="mt-2 flex items-center gap-2">
              <div className="h-1 flex-1 overflow-hidden rounded-full bg-muted"><div className="h-full bg-primary" style={{ width: `${m.total ? (m.passed / m.total) * 100 : 0}%` }} /></div>
              <span className="font-mono text-[10.5px] text-muted-foreground">{m.passed}/{m.total}</span>
            </div>
            {m.step && <div className="mt-1.5 truncate text-[11.5px] text-muted-foreground">{m.step}</div>}
            <Touching files={m.files} clash={clashPaths} />
          </div>
        ))}
        {feed.tasks.map((t) => (
          <div key={t.id} className="rounded-lg border border-border/70 bg-card px-3 py-2.5">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">{t.title}</span>
              <Pill tone="info">Agent</Pill>
            </div>
            <Touching files={t.files} clash={clashPaths} />
          </div>
        ))}
      </>
    )}
  </div>
  );
};

const Touching: React.FC<{ files: string[]; clash: Set<string> }> = ({ files, clash }) =>
  files.length === 0 ? null : (
    <div className="mt-1.5 flex flex-wrap gap-1">
      {files.slice(0, 6).map((f) => (
        <span key={f} className={cn("max-w-full truncate rounded px-1.5 py-0.5 font-mono text-[10.5px]", clash.has(f) ? "bg-amber-400/15 text-amber-300" : "bg-muted text-muted-foreground")} title={f}>{f}</span>
      ))}
      {files.length > 6 && <span className="text-[10.5px] text-muted-foreground">+{files.length - 6} more</span>}
    </div>
  );

const Thread: React.FC<{ project: string; entry: PeerEntry; status: PeerStatus; reload: () => Promise<void> }> = ({ project, entry, status, reload }) => {
  const [text, setText] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState<string | null>(null);
  const list = React.useRef<HTMLDivElement>(null);
  const messages = status.messages.filter((m) => m.peerId === entry.peer.id);
  React.useEffect(() => { if (list.current) list.current.scrollTop = list.current.scrollHeight; }, [messages.length]);
  React.useEffect(() => {
    if (entry.unread > 0) void bridge.peerRead(project, entry.peer.id).then(reload).catch(() => undefined);
  }, [entry.unread, entry.peer.id, project, reload]);

  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await bridge.peerSend(project, entry.peer.id, text.trim());
      setText("");
      await reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col">
      <div ref={list} className="max-h-72 space-y-1.5 overflow-y-auto px-4 py-3" data-testid="peer-thread">
        {messages.length === 0 && <div className="text-[12px] text-muted-foreground">No messages yet. Say what you're working on, so you don't collide.</div>}
        {messages.map((m) =>
          m.kind === "event" ? (
            <div key={m.id} className="text-center text-[11px] text-muted-foreground">{m.text} · {ago(m.at)}</div>
          ) : (
            <div key={m.id} className={cn("flex", m.fromMe && "justify-end")}>
              <div className={cn("max-w-[80%] rounded-xl px-3 py-1.5 text-[13px]", m.fromMe ? "bg-primary text-primary-foreground" : "bg-muted text-foreground")}>
                {m.text}
                <div className={cn("mt-0.5 text-[10px]", m.fromMe ? "text-primary-foreground/70" : "text-muted-foreground")}>{m.fromMe ? (m.delivered ? "sent" : "waiting to send") : m.author} · {ago(m.at)}</div>
              </div>
            </div>
          ),
        )}
      </div>
      {err && <div className="px-4 pb-1 text-[11.5px] text-destructive">{err}</div>}
      <div className="flex items-center gap-2 border-t border-border/60 px-3 py-2">
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder={`Message ${entry.peer.name}`} aria-label={`Message ${entry.peer.name}`}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }}
          className="h-8 min-w-0 flex-1 rounded-lg border border-input bg-background px-3 text-[13px] outline-none focus:border-primary" />
        <PrimaryButton size="sm" disabled={busy || !text.trim()} onClick={() => void send()}><Send className="size-3.5" aria-hidden="true" />Send</PrimaryButton>
      </div>
    </div>
  );
};

const UnlinkButton: React.FC<{ name: string; onConfirm: () => void }> = ({ name, onConfirm }) => {
  const [sure, setSure] = React.useState(false);
  return sure ? (
    <span className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
      Stop sharing with {name}?
      <GhostButton size="sm" className="text-destructive" onClick={onConfirm}>Unlink</GhostButton>
      <GhostButton size="sm" onClick={() => setSure(false)}>Keep</GhostButton>
    </span>
  ) : (
    <GhostButton size="sm" title="Unlink this collaborator" onClick={() => setSure(true)}><Unlink className="size-3.5" aria-hidden="true" />Unlink</GhostButton>
  );
};

const saved = (key: string) => { try { return window.localStorage.getItem(key) ?? ""; } catch { return ""; } };
const save = (key: string, v: string) => { try { window.localStorage.setItem(key, v); } catch { /* private mode */ } };

const field = "h-8 w-full rounded-lg border border-input bg-background px-3 text-[13px] outline-none focus:border-primary";

const Share: React.FC<{ project: string }> = ({ project }) => {
  const [name, setName] = React.useState(() => saved("tendril.peer.name"));
  const [url, setUrl] = React.useState(() => saved("tendril.peer.url"));
  const [link, setLink] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState(false);
  const [err, setErr] = React.useState<string | null>(null);
  const make = async () => {
    setErr(null);
    save("tendril.peer.name", name);
    save("tendril.peer.url", url);
    try {
      setLink((await bridge.peerInvite(project, { url, name })).link);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <div className="space-y-2 px-4 py-3">
      <div className="text-[12.5px] text-muted-foreground">Make a one-time link (valid 24 hours) for a friend who has the same repo. They accept it in their own Tendril.</div>
      <input className={field} value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" aria-label="Your name" />
      <input className={field} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Your Tendril's public address, e.g. https://you.trycloudflare.com" aria-label="Your public address" />
      <PrimaryButton size="sm" disabled={!url.trim()} onClick={() => void make()}><Link2 className="size-3.5" aria-hidden="true" />Create share link</PrimaryButton>
      {err && <div className="text-[11.5px] text-destructive">{err}</div>}
      {link && (
        <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/40 p-2">
          <code className="min-w-0 flex-1 truncate text-[11px]" data-testid="peer-link">{link}</code>
          <GhostButton size="sm" onClick={() => { void navigator.clipboard?.writeText(link); setCopied(true); window.setTimeout(() => setCopied(false), 1500); }}>
            {copied ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}{copied ? "Copied" : "Copy"}
          </GhostButton>
        </div>
      )}
    </div>
  );
};

const Join: React.FC<{ project: string; reload: () => Promise<void> }> = ({ project, reload }) => {
  const [link, setLink] = React.useState("");
  const [name, setName] = React.useState(() => saved("tendril.peer.name"));
  const [url, setUrl] = React.useState(() => saved("tendril.peer.url"));
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState<string | null>(null);
  const join = async () => {
    setBusy(true);
    setErr(null);
    save("tendril.peer.name", name);
    save("tendril.peer.url", url);
    try {
      await bridge.peerAccept(project, { link: link.trim(), name, url });
      setLink("");
      await reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2 px-4 py-3">
      <div className="text-[12.5px] text-muted-foreground">Paste a link a friend sent you. It must be the same repository as this project.</div>
      <input className={field} value={link} onChange={(e) => setLink(e.target.value)} placeholder="tendril-peer:v1:…" aria-label="Share link" />
      <input className={field} value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" aria-label="Your name" />
      <input className={field} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Your public address, if you have one. Leave blank on a laptop: you will still see each other" aria-label="Your public address" />
      <PrimaryButton size="sm" disabled={busy || !link.trim()} onClick={() => void join()}><Users className="size-3.5" aria-hidden="true" />Join</PrimaryButton>
      {err && <div className="text-[11.5px] text-destructive">{err}</div>}
    </div>
  );
};

export const Collaborators: React.FC<{ project: string; status: PeerStatus | null; reload: () => Promise<void> }> = ({ project, status, reload }) => {
  const [adding, setAdding] = React.useState<"share" | "join" | null>(null);
  const peers = status?.peers ?? [];
  return (
    <div className="space-y-4 p-4" data-testid="collaborators">
      {peers.map((entry) => {
        const clash = new Set(entry.overlaps.map((o) => o.path));
        return (
          <Card key={entry.peer.id} title={<span className="flex items-center gap-2"><Avatar name={entry.peer.name} online={entry.online} />{entry.peer.name}</span>}
            meta={<Pill tone={entry.online ? "ok" : "mute"} dot live={entry.online}>{entry.online ? `${running(entry.feed)} running` : "Offline"}</Pill>}
            actions={<UnlinkButton name={entry.peer.name} onConfirm={() => void bridge.peerUnlink(project, entry.peer.id).then(reload)} />}
            bodyClassName="divide-y divide-border/60" testId="peer-card">
            {entry.overlaps.length > 0 && (
              <div className="flex gap-2 bg-amber-400/10 px-4 py-2.5 text-[12.5px] text-amber-200" role="alert">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <div>
                  You're both changing {entry.overlaps.slice(0, 3).map((o) => o.path).join(", ")}{entry.overlaps.length > 3 ? ` and ${entry.overlaps.length - 3} more` : ""}. Agree who goes first to avoid a merge conflict.
                </div>
              </div>
            )}
            {entry.error && !entry.online && <div className="px-4 py-2 text-[12px] text-muted-foreground">{entry.error}. Last seen {entry.peer.lastSeen ? ago(entry.peer.lastSeen) : "never"}.</div>}
            <div className="flex flex-wrap gap-4 px-4 py-3">
              <Lane title={entry.peer.name} feed={entry.feed} sub={entry.online ? "live" : "offline"} clashPaths={clash} />
            </div>
            {status && <Thread project={project} entry={entry} status={status} reload={reload} />}
          </Card>
        );
      })}
      <Card title="Co-programming" meta={peers.length ? <Pill>{peers.length}</Pill> : undefined} bodyClassName="divide-y divide-border/60">
        {peers.length === 0 && (
          <div className="px-4 py-3 text-[12.5px] text-muted-foreground">
            Work on this repo with a friend. You each see the other's missions and agents (never transcripts or secrets), can message each other, and get a warning when you touch the same files.
          </div>
        )}
        <div className="flex gap-2 px-4 py-2.5">
          <GhostButton size="sm" onClick={() => setAdding(adding === "share" ? null : "share")}><Link2 className="size-3.5" aria-hidden="true" />Share this project</GhostButton>
          <GhostButton size="sm" onClick={() => setAdding(adding === "join" ? null : "join")}><Users className="size-3.5" aria-hidden="true" />Join with a link</GhostButton>
        </div>
        {adding === "share" && <Share project={project} />}
        {adding === "join" && <Join project={project} reload={async () => { await reload(); setAdding(null); }} />}
      </Card>
    </div>
  );
};
