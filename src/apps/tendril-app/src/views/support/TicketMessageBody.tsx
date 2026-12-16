import React from "react";
import { Pencil, Trash2 } from "lucide-react";
import { supportApi, type TicketMessage } from "../../api/support";

interface Props {
  ticketId: string;
  message: TicketMessage;
  act: (run: () => Promise<unknown>) => Promise<void>;
}

export function TicketMessageBody({ ticketId, message, act }: Props) {
  const [mode, setMode] = React.useState<"view" | "edit" | "delete">("view");
  const [draft, setDraft] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const allowed = message.canManage && message.authorType !== "PARTNER";
  const text = draft.trim();
  const canSave = !!text && text !== message.content.trim();
  const commit = async () => {
    if (!allowed || busy || mode === "view" || (mode === "edit" && !canSave)) return;
    setBusy(true);
    try {
      await act(() =>
        mode === "edit"
          ? supportApi.editMessage(ticketId, message.id, text)
          : supportApi.deleteMessage(ticketId, message.id),
      );
      setMode("view");
    } catch {
      // The panel presents the server error. Keep the draft and controls for retry.
    } finally {
      setBusy(false);
    }
  };
  const content = (
    <div className="whitespace-pre-wrap text-[12.5px] text-foreground [overflow-wrap:anywhere]">
      {message.content}
    </div>
  );
  if (!allowed) return content;
  if (mode === "view")
    return (
      <>
        {content}
        <div className="flex justify-end gap-1 text-xs text-muted-foreground">
          <button
            type="button"
            aria-label="Edit message"
            className="flex items-center gap-1 rounded-md px-2 py-1.5 hover:bg-background/60 hover:text-foreground"
            onClick={() => {
              setDraft(message.content);
              setMode("edit");
            }}
          >
            <Pencil className="size-3" />
            Edit
          </button>
          <button
            type="button"
            aria-label="Delete message"
            className="flex items-center gap-1 rounded-md px-2 py-1.5 hover:bg-background/60 hover:text-destructive"
            onClick={() => setMode("delete")}
          >
            <Trash2 className="size-3" />
            Delete
          </button>
        </div>
      </>
    );
  return (
    <form
      className="w-80 max-w-full space-y-2 py-1 text-xs"
      onSubmit={(event) => {
        event.preventDefault();
        void commit();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          if (!busy) setMode("view");
        }
      }}
    >
      {mode === "edit" ? (
        <textarea
          autoFocus
          aria-label="Edit sent message"
          className="block min-h-24 w-full resize-y rounded-lg border border-border bg-background p-2 text-sm focus-visible:ring-2 focus-visible:ring-ring"
          value={draft}
          disabled={busy}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void commit();
            }
          }}
        />
      ) : (
        <>
          {content}
          <p role="alert" className="font-medium">
            Delete this {message.isInternal ? "internal note" : "sent reply"}? This cannot be
            undone.
          </p>
        </>
      )}
      <div className="flex justify-end gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => setMode("view")}
          className="rounded-md px-3 py-2 hover:bg-secondary"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={busy || (mode === "edit" && !canSave)}
          className={`rounded-md px-3 py-2 font-medium disabled:opacity-50 ${mode === "edit" ? "bg-primary text-primary-foreground" : "bg-destructive text-destructive-foreground"}`}
        >
          {mode === "edit"
            ? busy
              ? "Saving…"
              : "Save changes"
            : busy
              ? "Deleting…"
              : "Confirm delete"}
        </button>
      </div>
    </form>
  );
}
