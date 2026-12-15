import React from "react";
import { ArrowLeft, Orbit, RefreshCw } from "lucide-react";
import { bridge, type ChiefBoard } from "../../api/bridge";
import { chatStore } from "../../state/chatStore";
import { describeBridgeError } from "../../types/api";
import { isTauri } from "../../utils/tauri";
import { ChatView } from "../ChatView";
import { isManagerNote } from "./managerChat";
import { VoiceMode } from "./VoiceMode";

const prompts = [
  { label: "What needs me?", prompt: "Check all project managers for blockers and decisions. Group them by project." },
  { label: "Find a decision", prompt: "Search project memories for the last decision about " },
  { label: "Check handoffs", prompt: "Check the latest project assignments. Which are verified, in progress or waiting?" },
];

export function GlobalManager({back, openProject, count}: {
  back: () => void;
  openProject: (name:string) => void;
  count: number;
}) {
  const [attempt, retry] = React.useReducer((n:number) => n + 1, 0);
  const [id, setId] = React.useState("");
  const [error, setError] = React.useState("");
  const [orders, setOrders] = React.useState<ChiefBoard["orders"]>([]);
  const selected = React.useSyncExternalStore(
    React.useCallback((fn:()=>void) => chatStore.subscribe(fn), []),
    () => chatStore.getState().activeSessionId,
  );
  React.useEffect(() => {
    let live = true;
    setError("");
    setId("");
    void (async () => {
      try {
        const {id} = await bridge.globalManager();
        if (!live) return;
        if (!id || id !== "manager-_global") throw new Error("Update the Forge server to enable the global manager.");
        void chatStore.init().catch(() => {});
        await chatStore.selectSession(id);
        if (!live) return;
        const state = chatStore.getState();
        if (state.activeSessionId !== id || state.activeSession?.id !== id)
          throw new Error(state.error || "The global manager could not open.");
        setId(id);
      } catch (e) {
        if (live) setError(describeBridgeError(e));
      }
    })();
    return () => { live = false; };
  },[attempt]);

  React.useEffect(() => {
    if (!id) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const update = async () => {
      try {
        const board = await bridge.chief();
        if (live) setOrders(board.orders.slice(-6).reverse());
      } catch {
        if (live) setOrders([]);
      } finally {
        if (live) timer = setTimeout(update, 12000);
      }
    };
    void update();
    return () => { live = false; clearTimeout(timer); };
  }, [id]);
  const ready = id && selected === id;
  const problem = error || (id && !ready ? "Another conversation is active." : "");
  return <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
    <div className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-3">
      <button className="rounded-lg p-2 hover:bg-muted" aria-label="Back to projects" onClick={back}><ArrowLeft className="size-4"/></button>
      <Orbit className="size-5 text-primary"/>
      <div className="mr-auto"><h2 className="text-sm font-semibold">Global manager</h2>
        <p className="text-xs text-muted-foreground">{count} {count === 1 ? "project" : "projects"} · Manager reports and shared memory</p>
      </div>
      {ready && isTauri() && /Mac/.test(navigator.platform) && <VoiceMode session={id}/>}
    </div>
    {orders.length>0 && <details className="max-h-[30vh] shrink-0 overflow-auto border-b border-border px-5 py-2 text-xs">
      <summary className="cursor-pointer text-muted-foreground">Recent assignments · {orders[0].project} · {orders[0].state}</summary>
      {orders.map(o => <button key={o.id} onClick={()=>openProject(o.project)} className="mt-2 flex w-full items-baseline gap-3 rounded-lg p-2 text-left hover:bg-muted">
        <strong className="text-primary">{o.project}</strong><span>{o.state}</span><span className="line-clamp-2">{o.note || o.instruction}</span>
      </button>)}
    </details>}
    {problem ? <div role="alert" className="m-6 space-y-3 text-sm">
      <p>{problem}</p><p className="text-muted-foreground">Global chat requires the updated Forge server. Your project managers remain available.</p>
      <button onClick={retry} className="flex items-center gap-2 text-primary"><RefreshCw className="size-4"/>Retry</button>
    </div> : ready ? <ChatView embedded greeting="Global manager" headline="What should we coordinate?" samplePrompts={prompts} hideMessage={isManagerNote}/>
      : <p role="status" className="p-6 text-sm text-muted-foreground">Opening global manager…</p>}
  </div>;
}
