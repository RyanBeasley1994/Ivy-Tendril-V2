import React from "react";
import type { SamplePrompt } from "./samplePrompts";

/**
 * V1's empty thread, `ContentView`'s greeting/headline/prompts block. Rendered once, by the
 * conversation, and holding no state of its own.
 */
export const ChatEmptyState: React.FC<{
  embedded: boolean;
  greeting: string;
  headline: string;
  samplePrompts: SamplePrompt[];
  applyComposerText: (text: string) => void;
  requestComposerFocus: () => void;
}> = ({ embedded, greeting, headline, samplePrompts, applyComposerText, requestComposerFocus }) => (
  <div
    className={`flex h-full flex-col items-center overflow-y-auto px-4 [&>*]:shrink-0 [&>:first-child]:mt-auto [&>:last-child]:mb-auto text-center ${
      embedded ? "mx-auto w-full max-w-2xl gap-1 py-6" : "mx-auto w-full max-w-3xl gap-1 py-12"
    }`}
  >
    <div
      className={
        embedded
          ? "w-full truncate text-sm font-medium text-muted-foreground"
          : "text-2xl font-normal leading-tight text-muted-foreground"
      }
      title={embedded ? greeting : undefined}
    >
      {greeting}
    </div>
    <div
      className={
        embedded
          ? "text-xl font-semibold leading-snug tracking-tight text-foreground"
          : "text-2xl font-semibold leading-tight text-foreground"
      }
    >
      {headline}
    </div>
    <div className="mt-5 flex w-full flex-wrap justify-center gap-2.5" data-testid="sample-prompts">
      {samplePrompts.map((item) => (
        <button
          key={item.label}
          type="button"
          title={item.prompt}
          onClick={() => {
            applyComposerText(item.prompt);
            requestComposerFocus();
          }}
          className="max-w-full rounded-xl border border-border bg-card px-3.5 py-2.5 text-left text-[13px] font-medium text-foreground transition-colors hover:border-primary/50 hover:bg-secondary/60"
        >
          {item.label}
        </button>
      ))}
    </div>
  </div>
);
