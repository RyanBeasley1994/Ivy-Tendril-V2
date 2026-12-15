import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import { isTauri } from "../utils/tauri";

const key = "forge.heyForge";
const listeners = new Set<() => void>();
type Wake = { text: string };
type State = { enabled: boolean; listening: boolean; pending?: Wake; error?: string };
let state: State = { enabled: false, listening: false };
let busy = false;
let epoch = 0;
let timer: ReturnType<typeof setTimeout>;
let navigate: (() => void) | undefined;
function update(next: State) {
  state = next;
  listeners.forEach((fn) => fn());
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
export const useWakeWord = () => useSyncExternalStore(subscribe, () => state);
const native = (action: string) =>
  invoke<{ phase: string; text: string }>("cmd_global_voice", { action, text: null });

// Voice chat and standby share one native audio engine. Invalidate outstanding
// reads before handing the microphone over, including permission callbacks.
function cancel() {
  epoch++;
  clearTimeout(timer);
  if (state.enabled && !busy) void native("stop").catch(() => {});
}
function arm() {
  if (!navigate || !state.enabled || busy) return;
  const token = ++epoch;
  async function poll(action: string, retries = 0) {
    if (token !== epoch) return;
    try {
      const result = await native(action);
      if (token !== epoch) return;
      if (result.phase === "error") {
        if (retries >= 2 || /allow|dictation/i.test(result.text)) throw new Error(result.text);
        update({ enabled: true, listening: false });
        timer = setTimeout(() => void poll("standby", retries + 1), 2000 * (retries + 1));
        return;
      }
      if (result.phase === "wake") {
        const pending = { text: result.text };
        update({ enabled: true, listening: false, pending });
        // A failed or slow Global chat load must never replay a stale command.
        timer = setTimeout(() => {
          if (state.pending !== pending) return;
          update({ enabled: true, listening: false });
          arm();
        }, 15000);
        navigate?.();
        return;
      }
      const listening = result.phase === "listening";
      if (state.listening !== listening) update({ enabled: true, listening });
      const restart = result.phase === "idle";
      timer = setTimeout(
        () => void poll(restart ? "standby" : "status", restart ? 0 : retries),
        restart ? 100 : 400,
      );
    } catch (e) {
      if (token !== epoch) return;
      cancel();
      localStorage.removeItem(key);
      update({ enabled: false, listening: false, error: String(e) });
    }
  }
  void poll("standby");
}

export function installWakeWord(open: () => void) {
  if (!isTauri() || !/Mac/.test(navigator.platform)) return;
  navigate = open;
  if (localStorage.getItem(key) === "on") setWakeWord(true);
  return () => {
    cancel();
    navigate = undefined;
    update({ enabled: false, listening: false });
  };
}

export function setWakeWord(enabled: boolean) {
  cancel();
  localStorage.setItem(key, enabled ? "on" : "off");
  update({ enabled, listening: false });
  arm();
}

export function takeVoice(wake?: Wake) {
  if (busy || (wake && state.pending !== wake)) return false;
  cancel();
  busy = true;
  update({ enabled: state.enabled, listening: false });
  return true;
}

export function releaseVoice() {
  busy = false;
  if (state.enabled) timer = setTimeout(arm, 500);
}
