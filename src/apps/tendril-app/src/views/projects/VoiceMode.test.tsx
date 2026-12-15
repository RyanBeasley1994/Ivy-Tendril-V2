import { fireEvent, render, screen, act } from "@testing-library/react";
import { test, vi, expect } from "vitest";
import { VoiceMode, spokenReply } from "./VoiceMode";

const mocks = vi.hoisted(()=>({
  invoke: vi.fn(),
  sendMessage: vi.fn(),
  state: {activeSessionId:"manager-_global",isGenerating:false, activeSession:{messages:[] as {id:string;role:string;content:string}[]}},
}));
vi.mock("@tauri-apps/api/core",()=>({invoke:mocks.invoke}));
vi.mock("../../state/chatStore",()=>({chatStore:{getState:()=>mocks.state,sendMessage:mocks.sendMessage}}));

test("spoken output skips code blocks and link destinations",()=>{
  expect(spokenReply("**Done** [view](https://example.com)\n```js\nsecret\n```")).toBe("Done view");
});

test("voice mode only listens after a click, speaks one response and stops on escape",async()=>{
  vi.useFakeTimers();
  let starts=0;
  mocks.invoke.mockImplementation(async (_cmd,{action})=>{
    if(action==="listen") return ++starts===1 ? {phase:"heard",text:"Any blockers?"} : {phase:"listening",text:"",voice:"Daniel"};
    if(action==="speak") return {phase:"speaking"};
    return {phase:"idle"};
  });
  mocks.sendMessage.mockImplementation(async ()=>{
    mocks.state.activeSession.messages.push({role:"assistant",id:"new",content:"Two open reviews."});
  });
  const view=render(<VoiceMode session="manager-_global"/>);
  try {
    expect(mocks.invoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Voice mode"));
    await act(async()=>{await vi.advanceTimersByTimeAsync(2250);});
    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith("Any blockers?");
    expect(mocks.invoke).toHaveBeenCalledWith("cmd_global_voice",{action:"speak",text:"Two open reviews."});
    expect(starts).toBe(2);
    fireEvent.keyDown(window,{key:"Escape"});
    expect(mocks.invoke).toHaveBeenLastCalledWith("cmd_global_voice",{action:"stop",text:null});
    await act(async()=>{await vi.advanceTimersByTimeAsync(5000);});
    expect(starts).toBe(2);
  } finally {view.unmount();vi.useRealTimers();}
});
