import { Comparison } from "./Compare";
import React from "react";
import { ChevronLeft, ChevronRight, Film, ImageOff, X } from "lucide-react";
import { cn } from "@ivy-interactive/components/ui";
import type { EvidenceItem } from "../../types/projectAssets";
import { bridge } from "../../api/bridge";
import { forgetPreview, useAttachmentPreview } from "../../hooks/useAttachmentPreview";
import { describeBridgeError } from "../../types/api";
import { formatAge } from "../../utils/commandCenter";
import { Kbd } from "../../components/page/kit";

export interface FlatItem extends EvidenceItem {
  group: string;
}

export const when = (iso?: string) =>
  iso ? `${formatAge(Math.max(0, Date.now() - new Date(iso).getTime()))} ago` : "";

export const Tile: React.FC<{ item: EvidenceItem; onOpen: () => void }> = ({ item, onOpen }) => (
  <button
    type="button"
    onClick={onOpen}
    className="group flex flex-col gap-1.5 text-left"
    aria-label={item.caption || item.file}
  >
    <div className="relative w-full aspect-video overflow-hidden rounded-lg border border-border bg-background transition-colors group-hover:border-primary/50">
      {item.kind === "image" ? <Thumb path={item.path} /> : (
        <div className="flex size-full flex-col items-center justify-center gap-1.5 bg-gradient-to-br from-secondary to-background text-muted-foreground">
          <Film className="size-6" aria-hidden="true" />
          <span className="font-mono text-[10.5px] uppercase tracking-wide">Recording</span>
        </div>
      )}
    </div>
    <span className="line-clamp-2 text-[12px] leading-snug text-foreground">{item.caption || item.file}</span>
    {item.step && <span className="truncate font-mono text-[10.5px] text-muted-foreground">{item.step}</span>}
  </button>
);

const Thumb: React.FC<{ path: string }> = ({ path }) => {
  const placeholder = React.useRef<HTMLDivElement>(null);
  const [near, setNear] = React.useState(typeof IntersectionObserver === "undefined");
  React.useEffect(() => {
    const node = placeholder.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => setNear(entry.isIntersecting), { rootMargin: "200px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return <div ref={placeholder} className="size-full">{near && <LoadedThumb path={path} />}</div>;
};

const LoadedThumb: React.FC<{ path: string }> = ({ path }) => {
  const { url, failed } = useAttachmentPreview(path, true, 0, true);
  if (failed) {
    return (
      <div className="flex size-full items-center justify-center text-muted-foreground">
        <ImageOff className="size-5" aria-hidden="true" />
      </div>
    );
  }
  if (!url) return <div className="size-full animate-pulse bg-secondary" />;
  return <img src={url} alt="" className="size-full object-cover object-top" />;
};

/** The full-size view: an image, or a recording loaded only now so a page of clips does not all download. */
export const Viewer: React.FC<{
  items: FlatItem[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
}> = ({ items, index, onIndex, onClose }) => {
  const item = items[index];
  const [reference,compare] = React.useState("");
  const choices = items.filter(i=>i.kind==="image"&&i.path!==item.path);
  const comparing = choices.some(i=>i.path===reference);
  const [video, setVideo] = React.useState<{ url: string | null; error: string | null }>({ url: null, error: null });
  const [attempt, retry] = React.useReducer(n => n + 1, 0);
  const [decodeError, setDecodeError] = React.useState("");
  const image = useAttachmentPreview(item.path, item.kind === "image", attempt);

  React.useEffect(() => {
    setDecodeError("");
    setVideo({ url: null, error: null });
    if (item.kind !== "video") return;
    let live = true;
    let objectUrl: string | undefined;
    bridge
      .getLocalFilePreview(item.path)
      .then((data) => {
        if (!live) return;
        const comma = data.indexOf(",");
        const mime = data.slice(5, data.indexOf(";"));
        const raw = atob(data.slice(comma + 1));
        const bytes = new Uint8Array(raw.length);
        for (let n = 0; n < raw.length; n++) bytes[n] = raw.charCodeAt(n);
        objectUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
        setVideo({ url: objectUrl, error: null });
      })
      .catch((e: unknown) => live && setVideo({ url: null, error: describeBridgeError(e) }));
    return () => {
      live = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [item.path, item.kind, attempt]);

  const go = React.useCallback(
    (delta: number) => onIndex((index + delta + items.length) % items.length),
    [index, items.length, onIndex],
  );

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLSelectElement && e.key !== "Escape") return;
      if (e.key === "Escape") {
        // The parent screenshot gallery can itself be a native modal.
        e.preventDefault();
        onClose();
      }
      else if (e.key === "ArrowRight") go(1);
      else if (e.key === "ArrowLeft") go(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, onClose]);

  const url = item.kind === "image" ? image.url : video.url;
  const error = decodeError || (item.kind === "image" ? (image.failed ? image.error : null) : video.error);

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col bg-black/85 backdrop-blur-[3px]"
      role="dialog"
      aria-modal="true"
      aria-label="Evidence"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="flex shrink-0 items-center gap-3 px-5 py-3 text-[12.5px] text-white/80">
        <span className="font-mono text-[11px]">{index + 1} / {items.length}</span>
        <span className="truncate">{item.group}</span>
        {item.kind==="image"&&choices.length>0&&<select aria-label="Compare to screenshot" className="max-w-[38vw] truncate rounded-md border border-white/30 bg-black px-2 py-1.5 text-xs text-white" value={comparing?reference:""} onChange={e=>compare(e.target.value)}>
          <option value="">Compare with…</option>
          {choices.map(c=><option key={c.path} value={c.path}>{c.group} · {c.caption||c.file}</option>)}
        </select>}
        {item.at && <span className="hidden font-mono text-[11px] sm:inline">{when(item.at)}</span>}
        <span className="ml-auto hidden items-center gap-1.5 sm:flex"><Kbd>←</Kbd><Kbd>→</Kbd> browse <Kbd>esc</Kbd> close</span>
        <button type="button" aria-label="Close" onClick={onClose} className="rounded-lg p-1.5 hover:bg-secondary hover:text-foreground">
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>

      <div className="relative flex min-h-0 flex-1 items-center justify-center px-3 sm:px-14" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        {items.length > 1 && (
          <>
            <button type="button" aria-label="Previous" onClick={() => go(-1)} className="absolute left-3 rounded-full bg-secondary/80 p-2 text-foreground hover:bg-secondary">
              <ChevronLeft className="size-5" aria-hidden="true" />
            </button>
            <button type="button" aria-label="Next" onClick={() => go(1)} className="absolute right-3 rounded-full bg-secondary/80 p-2 text-foreground hover:bg-secondary">
              <ChevronRight className="size-5" aria-hidden="true" />
            </button>
          </>
        )}
        {error ? (
          <div className="max-w-md text-center text-[13px] text-white/80">
            <ImageOff className="mx-auto mb-2 size-6" aria-hidden="true" />
            <p className="break-words">Could not load this file: {error}</p>
            <button type="button" className="mt-3 rounded-lg border border-white/30 px-4 py-2 hover:bg-white/10"
              onClick={() => { forgetPreview(item.path); retry(); }}>Retry</button>
          </div>
        ) : !url ? (
          <div className="text-[13px] text-white/80">{item.kind === "video" ? "Loading the recording…" : "Loading…"}</div>
        ) : item.kind === "image" && comparing ? (
          <Comparison key={item.path+reference} before={reference} after={url}/>
        ) : item.kind === "image" ? (
          <img src={url} onError={() => setDecodeError("The image could not be decoded.")} alt={item.caption || item.file} className="max-h-full max-w-full rounded-lg object-contain" />
        ) : (
          <video key={url} src={url} onError={() => setDecodeError("This recording could not be decoded on this device.")} controls muted playsInline autoPlay className={cn("max-h-full max-w-full rounded-lg bg-black")} />
        )}
      </div>

      <div className="shrink-0 px-6 py-4 text-center">
        {item.caption && <div className="text-[14px] text-white">{item.caption}</div>}
        {item.step && <div className="mt-0.5 font-mono text-[11px] text-white/80">{item.step}</div>}
      </div>
    </div>
  );
};
