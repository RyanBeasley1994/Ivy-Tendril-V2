import React from "react";
import { useAttachmentPreview } from "../../hooks/useAttachmentPreview";

export function difference(before: Uint8ClampedArray, after: Uint8ClampedArray) {
  let changed = 0;
  for (let i = 0; i < before.length; i += 4) {
    const delta = Math.max(
      Math.abs(before[i] - after[i]),
      Math.abs(before[i + 1] - after[i + 1]),
      Math.abs(before[i + 2] - after[i + 2]),
      Math.abs(before[i + 3] - after[i + 3]),
    );
    if (delta > 16) {
      changed++;
      after[i] = 255;
      after[i + 1] = 65;
      after[i + 2] = 115;
      after[i + 3] = 255;
    } else {
      after[i + 3] = Math.round(after[i + 3] * 0.4);
    }
  }
  return changed;
}

export function Comparison({ before, after }: { before: string; after: string }) {
  const first = useAttachmentPreview(before, true);
  const ref = React.useRef<HTMLCanvasElement>(null);
  const [mode, pick] = React.useState<"pair" | "changes">("pair");
  const [note, tell] = React.useState("");
  React.useEffect(() => {
    let live = true;
    tell("");
    if (!first.url || mode !== "changes") return;
    const a = new Image(),
      b = new Image();
    a.src = first.url;
    b.src = after;
    void Promise.all([a.decode(), b.decode()])
      .then(() => {
        const canvas = ref.current;
        if (!live || !canvas) return;
        if (a.naturalWidth !== b.naturalWidth || a.naturalHeight !== b.naturalHeight) {
          tell("Different viewport sizes. Use side by side to compare.");
          return;
        }
        const scale = Math.min(1, 1920 / Math.max(a.naturalWidth, a.naturalHeight));
        const w = (canvas.width = Math.max(1, Math.round(a.naturalWidth * scale)));
        const h = (canvas.height = Math.max(1, Math.round(a.naturalHeight * scale)));
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) throw new Error();
        const pixels = (img: HTMLImageElement) => {
          ctx.clearRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          return ctx.getImageData(0, 0, w, h);
        };
        const left = pixels(a),
          right = pixels(b);
        const count = difference(left.data, right.data);
        ctx.putImageData(right, 0, 0);
        tell(
          ((100 * count) / (w * h)).toFixed(2) +
            "% changed · pink highlights differences" +
            (scale < 1 ? " · scaled preview" : ""),
        );
      })
      .catch(() => {
        if (live) tell("Cannot compare these captures. Try side by side.");
      });
    return () => {
      live = false;
    };
  }, [first.url, after, mode]);
  return (
    <div className="flex h-full w-full min-w-0 flex-col items-center gap-3 text-xs text-white">
      <button
        className="rounded-md border border-white/40 px-3 py-1.5"
        onClick={() => pick(mode === "pair" ? "changes" : "pair")}
      >
        {mode === "pair" ? "Highlight differences" : "Side by side"}
      </button>
      {first.failed ? (
        "Could not open the reference image."
      ) : !first.url ? (
        "Loading reference…"
      ) : mode === "pair" ? (
        <div className="grid min-h-0 w-full flex-1 grid-cols-2 gap-3">
          {[first.url, after].map((url, i) => (
            <div className="flex min-h-0 flex-col items-center gap-2" key={url}>
              {i ? "Current" : "Reference"}
              <img
                className="min-h-0 flex-1 object-contain"
                src={url}
                alt={i ? "Current" : "Reference"}
              />
            </div>
          ))}
        </div>
      ) : (
        <>
          <canvas
            key={before + after.length}
            ref={ref}
            className="min-h-0 max-w-full flex-1 object-contain"
            aria-label="Changed pixels"
          />
          <span role="status">{note}</span>
        </>
      )}
    </div>
  );
}
