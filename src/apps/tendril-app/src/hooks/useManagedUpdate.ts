import { invoke } from "@tauri-apps/api/core";
import { useEffect } from "react";
import { isTauri } from "../utils/tauri";

export function useManagedUpdate() {
  useEffect(() => {
    if (!isTauri()) return;
    let stopped = false;
    let lastActive = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    const active = () => {
      lastActive = Date.now();
    };
    const beat = async () => {
      const idle =
        !document.hasFocus() &&
        Date.now() - lastActive > 300000 &&
        !document.querySelector(
          "dialog[open], [role=dialog], [contenteditable=true]:not(:empty)",
        ) &&
        !Array.from(document.querySelectorAll("textarea")).some((field) => field.value.trim());
      const managed = await invoke<boolean>("cmd_managed_heartbeat", { idle }).catch(() => false);
      if (managed && !stopped) timer = setTimeout(beat, 10000);
    };
    window.addEventListener("blur", active);
    void beat();
    return () => {
      stopped = true;
      window.removeEventListener("blur", active);
      clearTimeout(timer);
    };
  }, []);
}
