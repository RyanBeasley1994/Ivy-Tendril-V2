import { useEffect, useRef, useState } from "react";
import { KeyRound, Trash2 } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@ivy-interactive/components/ui";
import { bridge, type PrivateRequest } from "../../api/bridge";

const field = "mt-1.5 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground focus:border-primary focus:outline-none";

export function ManagerSecret({ id, title, busy, close }: {
  id: string; title: string; busy: boolean; close: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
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
    return () => { live = false; };
  }, [id]);

  async function submit(request: PrivateRequest) {
    if (pending || !ready) return;
    setError("");
    setPending(true);
    if (input.current) input.current.value = "";
    try {
      const labels = await bridge.managerPrivateInput(id, request);
      if (request.action === "once" || request.action === "use") { close(); return; }
      setNames(labels);
      setSelected(request.action === "save" ? request.name : "");
      setKeep(false);
      setName("");
      setConfirm(false);
    } catch {
      setError("Couldn’t confirm the request. Check this manager before trying again.");
    } finally { setPending(false); }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) close(); }}>
      <DialogContent className="max-w-md" onPaste={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><KeyRound className="size-4 text-primary" />Give secret</DialogTitle>
          <DialogDescription className="break-words">{title} · Only this manager can use it.</DialogDescription>
        </DialogHeader>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {!ready && pending && <p role="status">Checking availability…</p>}
        {ready && <form className="space-y-4 text-sm" autoComplete="off" onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (pending || confirm || (busy && !saving)) return;
          const task = instruction.trim();
          if (selected) return void submit({ action: "use", name: selected, instruction: task });
          const value = input.current?.value ?? "";
          if (!value.trim() || instruction.includes(value) || (saving && name.includes(value))) {
            setError("Put the credential only in the secret value field.");
            return;
          }
          void submit(saving ? { action: "save", name: name.trim(), value } : { action: "once", value, instruction: task });
        }}>
          {names.length > 0 && <div className="flex items-end gap-2">
            <label className="min-w-0 flex-1">Secret
              <select className={field} value={selected} disabled={pending} onChange={e => {
                setSelected(e.target.value); setConfirm(false); setError(""); setKeep(false);
              }}>
                <option value="">New secret</option>
                {names.map(n => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            {selected && <button type="button" aria-label="Remove secret" disabled={pending} className="rounded-lg p-2.5 text-muted-foreground hover:bg-accent hover:text-destructive" onClick={() => setConfirm(true)}><Trash2 className="size-4" /></button>}
          </div>}
          {confirm ? <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border p-3">
            <p className="w-full break-words">Remove {selected} from this manager?</p>
            <button type="button" onClick={() => setConfirm(false)}>Cancel</button>
            <button type="button" className="text-destructive" disabled={pending} onClick={() => void submit({ action: "remove", name: selected })}>Remove</button>
          </div> : <>
            {!selected && <>
              <label className="block">Secret value
                <input ref={input} type="password" autoComplete="new-password" spellCheck={false} autoCapitalize="none" required maxLength={16384} className={field} placeholder="Paste a token or password" />
              </label>
              <label className="flex items-center gap-2"><input type="checkbox" checked={keep} onChange={e => setKeep(e.target.checked)} />Keep for this manager</label>
              {saving && <label className="block">Name
                <input className={field} required maxLength={48} pattern="[A-Za-z0-9 ._\-]+" placeholder="Staging API" value={name} onChange={e => setName(e.target.value)} />
              </label>}
            </>}
            {!saving && <label className="block">Instruction · visible in chat
              <textarea required maxLength={4000} rows={2} className={field} value={instruction} onChange={e => setInstruction(e.target.value)} placeholder="Use this token to check staging health" />
            </label>}
            <p className="text-xs leading-relaxed text-muted-foreground">
              {saving || selected ? "Kept in server memory until removed or the server restarts. Select it for each use." : "Used for one request only."} The agent and its tools can access the value. Forge keeps it out of chat and hides tool output for this request.
            </p>
            {busy && !saving && <p role="status">Wait for the current turn to finish. Secrets can’t be queued.</p>}
            <div className="flex justify-end gap-3">
              <button type="button" disabled={pending} onClick={close}>Cancel</button>
              <button type="submit" disabled={pending || (saving ? !name.trim() || names.includes(name.trim()) : busy || !instruction.trim())}
                className="rounded-lg bg-primary px-4 py-2 font-medium text-primary-foreground disabled:opacity-50">
                {pending ? "Please wait…" : saving ? "Save secret" : selected ? "Use secret" : "Use once"}
              </button>
            </div>
          </>}
        </form>}
      </DialogContent>
    </Dialog>
  );
}
