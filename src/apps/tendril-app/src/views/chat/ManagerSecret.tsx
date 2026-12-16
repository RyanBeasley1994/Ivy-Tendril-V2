import { useEffect, useRef, useState } from "react";
import { Check, LockKeyhole, MessageSquare, KeyRound, Trash2 } from "lucide-react";
import { cn, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@ivy-interactive/components/ui";
import { bridge, type PrivateRequest } from "../../api/bridge";

const field = "mt-2 w-full font-normal rounded-lg border border-border bg-background px-3 py-2.5 text-sm text-foreground focus:border-primary focus:outline-none";

export function ManagerSecret({ id, title, busy, close }: {
  id: string; title: string; busy: boolean; close: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [workers, setWorkers] = useState<string[]>([]);
  const [worker, setWorker] = useState("");
  const [names, setNames] = useState<string[]>([]);
  const [selected, setSelected] = useState("");
  const [keep, setKeep] = useState(false);
  const [name, setName] = useState("");
  const [instruction, setInstruction] = useState("");
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const saving = !selected && keep;
  useEffect(() => {
    let live = true;
    bridge.managerPrivateInput(id, { action: "list" }).then((list) => {
      if (live) { setNames(list); setReady(true); }
    }).catch(() => {
      if (live) setError("Secrets unavailable. Check your connection and server version. Remote access requires HTTPS.");
    }).finally(() => { if (live) setPending(false); });
    bridge.managerPrivateInput(id, { action: "workers" }).then(list => {
      if (live) setWorkers(list);
    }).catch(() => { /* Older servers support only direct manager requests. */ });
    return () => { live = false; };
  }, [id]);

  async function submit(request: PrivateRequest) {
    if (pending || !ready) return;
    setError("");
    setPending(true);
    if (input.current) input.current.value = "";
    setHasValue(false);
    try {
      const labels = await bridge.managerPrivateInput(id, request);
      if (request.action === "once" || request.action === "use") { close(); return; }
      setNames(labels);
      setSaved(labels.length > 0);
      setSelected(request.action === "save" ? request.name : labels[0] ?? "");
      setKeep(false);
      setName("");
      setConfirm(false);
    } catch {
      setError("Couldn’t confirm the request. Check this manager before trying again.");
    } finally { setPending(false); }
  }

  const [saved, setSaved] = useState(false);
  const [hasValue, setHasValue] = useState(false);
  const duplicate = names.includes(name.trim());
  const selectMode = (mode: "once" | "save" | "saved") => {
    if (saved !== (mode === "saved")) setHasValue(false);
    setSaved(mode === "saved");
    setKeep(mode === "save");
    setSelected(mode === "saved" ? names[0] ?? "" : "");
    setConfirm(false);
    setError("");
  };
  const disabled = pending || (saving
    ? !hasValue || !name.trim() || duplicate
    : (busy && !worker) || !instruction.trim() || (!selected && !hasValue));

  return (
    <Dialog open onOpenChange={(open) => { if (!open && (!pending || !ready)) close(); }}>
      <DialogContent className="max-w-[480px] overflow-y-auto max-sm:top-[4%] max-sm:max-h-[92vh]" onPaste={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
        <DialogHeader className="border-b border-border pb-4">
          <div className="flex items-center gap-3">
            <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary"><KeyRound className="size-5" /></div>
            <div className="min-w-0">
              <DialogTitle>Manager secrets</DialogTitle>
              <DialogDescription className="break-all text-xs">{title}</DialogDescription>
            </div>
          </div>
        </DialogHeader>
        {!ready && <p className="p-5 text-sm text-muted-foreground" role="status">{error || "Loading saved secrets…"}</p>}
        {ready && <form className="flex flex-col gap-4 p-5 text-sm max-sm:gap-3 max-sm:p-4" autoComplete="off" onSubmit={e => {
          e.preventDefault();
          e.stopPropagation();
          if (disabled || confirm) return;
          const task = instruction.trim();
          const recipient = worker ? { worker } : {};
          if (selected) return void submit({ action: "use", name: selected, instruction: task, ...recipient });
          const value = input.current?.value ?? "";
          if (!value.trim() || instruction.includes(value) || (saving && name.includes(value))) {
            setError("Put the credential only in the secret value field.");
            return;
          }
          void submit(saving ? { action: "save", name: name.trim(), value } : { action: "once", value, instruction: task, ...recipient });
        }}>
          <div role="group" aria-label="Secret options" className="flex rounded-xl border border-border bg-background p-1">
            {(["once","save","saved"] as const).map(mode => (
              <button key={mode} type="button" disabled={pending || (mode === "saved" && !names.length)}
                aria-pressed={mode === (saved ? "saved" : saving ? "save" : "once")}
                className="min-h-8 flex-1 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground aria-pressed:bg-primary/15 aria-pressed:text-primary disabled:opacity-50"
                onClick={() => selectMode(mode)}>
                {mode === "once" ? "Use once" : mode === "save" ? "Save new" : `Saved (${names.length})`}
              </button>
            ))}
          </div>
          {saved ? <div className="max-h-40 overflow-y-auto rounded-xl border border-border">
            {names.map(n => <div key={n} className={cn("flex items-center gap-2 px-3 py-1", selected === n && "bg-primary/10")}>
              <button type="button" disabled={pending} aria-pressed={selected === n}
                className="flex min-w-0 flex-1 items-center gap-2 py-2 text-left"
                onClick={() => {setSelected(n); setConfirm(false); setError("");}}>
                <KeyRound className="size-4 shrink-0 text-muted-foreground" /><span className="truncate">{n}</span>
                {selected === n && <Check className="ml-auto size-4 shrink-0 text-primary" />}
              </button>
              <button type="button" aria-label={`Remove ${n}`} disabled={pending} className="rounded-md p-2 text-muted-foreground hover:bg-destructive/10 hover:text-destructive" onClick={() => {setSelected(n); setConfirm(true);}}><Trash2 className="size-4" /></button>
            </div>)}
          </div> : <>
            <label className="block font-medium">
              <span className="flex items-center justify-between">Secret value<span aria-hidden className="flex items-center gap-1 text-xs font-normal text-primary"><LockKeyhole className="size-3" />Private</span></span>
              <input ref={input} aria-label="Secret value" type="password" autoComplete="new-password" spellCheck={false} autoCapitalize="none"
                onChange={e => {setHasValue(!!e.target.value.trim()); setError("");}} required maxLength={16384} className={field} placeholder="Paste a token or password" />
            </label>
            {saving && <label className="block font-medium">Name
              <input className={field} required maxLength={48} pattern="[A-Za-z0-9 ._\-]+" placeholder="Staging API" value={name} onChange={e => setName(e.target.value)} />
              {duplicate && <span className="text-xs text-destructive">Choose a different name.</span>}
            </label>}
          </>}
          {confirm ? <div className="space-y-4">
            <p className="break-words">Remove <strong>{selected}</strong> from this manager?</p>
            <div className="flex justify-end gap-2">
              <button type="button" className="px-3" onClick={() => setConfirm(false)}>Cancel</button>
              <button type="button" className="rounded-lg bg-destructive px-4 py-2 text-destructive-foreground" disabled={pending} onClick={() => void submit({ action: "remove", name: selected })}>Remove</button>
            </div>
          </div> : <>
            {!saving && workers.length > 0 && <label className="block font-medium">Run with
              <select className={field} value={worker} disabled={pending} onChange={e => setWorker(e.target.value)}>
                <option value="">This manager</option>
                {workers.map(w => <option key={w} value={w.split(" · ")[0]}>Worker · {w}</option>)}
              </select>
            </label>}
            {!saving && <label className="block font-medium">
              <span className="flex items-center justify-between">Instruction<span className="flex items-center gap-1 text-xs font-normal text-muted-foreground"><MessageSquare className="size-3" />Visible in chat</span></span>
              <textarea required maxLength={4000} rows={2} className={field + " block resize-y"} value={instruction} onChange={e => setInstruction(e.target.value)} placeholder="Check whether staging is healthy" />
            </label>}
            <p className="text-xs leading-relaxed text-muted-foreground">
              {saving ? "Kept for this manager until you remove it or the server restarts. Choose who uses it each time." : worker ? "Only this worker and its tools receive the value for one request. The manager gets the report." : saved ? "The manager and its tools can use the selected secret for this request. The value stays out of chat." : "The manager and its tools can use this value for one request. It stays out of chat."}
            </p>
            {busy && !saving && !worker && <p className="text-xs text-primary" role="status">You can send this when the manager finishes.</p>}
            <div className="sticky bottom-0 flex justify-end gap-2 border-t border-border bg-card py-3 -mb-3">
              <button type="button" className="rounded-lg px-4 py-2 text-muted-foreground hover:bg-secondary hover:text-foreground" disabled={pending} onClick={close}>Cancel</button>
              <button type="submit" disabled={disabled} className="rounded-lg bg-primary px-4 py-2 font-medium text-primary-foreground hover:brightness-110 disabled:opacity-50">
                {pending ? "Please wait…" : saving ? "Save secret" : worker ? "Send to worker" : selected ? "Use secret" : "Send request"}
              </button>
            </div>
          </>}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </form>}
      </DialogContent>
    </Dialog>
  );
}
