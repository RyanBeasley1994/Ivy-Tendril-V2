import React from "react";
import { invoke } from "@tauri-apps/api/core";
import { Mic, Square, AudioLines } from "lucide-react";
import { chatStore } from "../../state/chatStore";
import { describeBridgeError } from "../../types/api";

type Status = {phase: "listening"|"permission"|"idle"|"speaking"|"heard"|"error"; text:string; voice:string};
const voice = (action:string,text?:string) => invoke<Status>("cmd_global_voice",{action,text:text??null});
const delay = (ms:number) => new Promise(resolve=>setTimeout(resolve,ms));

export function spokenReply(content:string) {
  const cleaned = content.replace(/```[\s\S]*?(```|$)/g," ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g,"$1").replace(/https?:\/\/\S+/g,"link")
    .replace(/[*#_`>]/g,"").replace(/\s+/g," ").trim();
  if (!cleaned) return "See the details in chat.";
  if (cleaned.length <= 1100) return cleaned;
  return cleaned.slice(0,1100).replace(/\s+\S*$/,"") + ". More in chat.";
}

export function VoiceMode({session}:{session:string}) {
  const [phase,setPhase] = React.useState("");
  const [detail,setDetail] = React.useState("");
  const [name,setName] = React.useState("");
  const [error,setError] = React.useState("");
  const run = React.useRef(0);
  const active = React.useRef(false);
  const stop = React.useCallback(()=>{
    if (!active.current) return;
    active.current = false;
    run.current++;
    setPhase("");
    setDetail("");
    void voice("stop").catch(()=>{});
  },[]);
  React.useEffect(()=>{
    const hidden=()=>{if(document.hidden) stop();};
    const escape=(e:KeyboardEvent)=>{if(e.key==="Escape") stop();};
    document.addEventListener("visibilitychange",hidden);
    window.addEventListener("keydown",escape);
    return ()=>{
      document.removeEventListener("visibilitychange",hidden);
      window.removeEventListener("keydown",escape);
      stop();
    };
  },[stop]);

  async function start() {
    if (active.current) return;
    active.current = true;
    const token = ++run.current;
    const live=()=>token===run.current && chatStore.getState().activeSessionId===session && !document.hidden;
    setError("");
    try {
      while(live()) {
        if(chatStore.getState().isGenerating) throw new Error("Wait for this response or steer it with a message.");
        setPhase("Starting");
        setDetail("");
        let status=await voice("listen");
        while(live() && ["permission","listening"].includes(status.phase)) {
          setName(status.voice);
          setPhase(status.phase==="permission"?"Allow microphone and speech access":"Listening");
          setDetail(status.text);
          await delay(200);
          if(live()) status=await voice("status");
        }
        if(!live()) break;
        if(status.phase==="error") throw new Error(status.text);
        const prompt=status.text.trim();
        if(status.phase!=="heard" || !prompt || /^(stop listening|end voice mode)[.!?]*$/i.test(prompt)) break;
        setPhase("Sending shortly");
        setDetail(prompt);
        await delay(1500);
        if(!live()) break;
        if(chatStore.getState().isGenerating) throw new Error("Another turn started. Voice message was not sent.");
        const prior=chatStore.getState().activeSession?.messages.at(-1)?.id;
        setPhase("Waiting for reply");
        setDetail("");
        await chatStore.sendMessage(prompt);
        const until=Date.now()+300000;
        while(live() && chatStore.getState().isGenerating && Date.now()<until) await delay(300);
        if(!live()) break;
        const state=chatStore.getState();
        const reply=state.activeSession?.messages.at(-1);
        if(state.isGenerating || !reply || reply.role!=="assistant" || reply.id===prior || !reply.content.trim())
          throw new Error("Check the manager’s reply in chat.");
        setPhase("Speaking");
        status=await voice("speak",spokenReply(reply.content));
        while(live() && status.phase==="speaking") {
          await delay(300);
          if(live()) status=await voice("status");
        }
        if(status.phase==="error") throw new Error(status.text);
        await delay(400);
      }
    } catch(e) {
      if(live()) setError(describeBridgeError(e));
    } finally {
      if(token===run.current) stop();
    }
  }

  return <div className="flex max-w-full flex-wrap items-center justify-end gap-2 text-xs">
    {error && <span role="alert" className="max-w-sm text-destructive">{error}</span>}
    {phase && <span role="status" className="flex items-center gap-2 text-muted-foreground">
      <AudioLines className="size-4 text-primary motion-safe:animate-pulse"/>{phase} · {name || "British English"}
    </span>}
    {phase==="Speaking" && <button className="text-primary" onClick={()=>void voice("stop")}>Skip reply</button>}
    <button type="button" className="inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 hover:bg-muted"
      title="On-device dictation. Transcripts send automatically to your manager after a pause. Escape stops voice mode."
      onClick={()=>phase?stop():void start()}>
      {phase?<><Square className="size-3 fill-current"/>End voice</>:<><Mic className="size-4"/>Voice mode</>}
    </button>
    {phase && <span className="basis-full max-w-md truncate text-right text-muted-foreground">{detail || "Speech sends automatically after a pause · Esc to end"}</span>}
  </div>;
}
