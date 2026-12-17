import { invoke } from "@tauri-apps/api/core";
import { useEffect } from "react";
import { isTauri } from "../utils/tauri";

export function useManagedUpdate() {
  useEffect(() => {
    if (!isTauri()) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const beat = async () => {
      const managed = await invoke<boolean>("cmd_managed_heartbeat").catch(() => false);
      if (managed && !stopped) timer = setTimeout(beat, 2000);
    };
    void beat();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);
}
