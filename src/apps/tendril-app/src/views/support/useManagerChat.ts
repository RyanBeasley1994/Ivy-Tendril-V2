import { useEffect, useReducer, useState } from "react";
import { ChatStore } from "../../state/chatStore";
import { describeBridgeError } from "../../types/api";

// The ticket panel owns this subscription across tab switches. Never share a
// writable store with the project behind the panel or with another ticket.
export function useManagerChat(scope: string, sessionId?: string) {
  const [attempt, retry] = useReducer((n: number) => n + 1, 0);
  const [result, setResult] = useState<{
    id: string;
    store?: ChatStore;
    error?: string;
  }>();
  useEffect(() => {
    setResult(undefined);
    if (!sessionId) return;
    let live = true;
    const store = new ChatStore({
      planId: scope,
      folderName: scope,
      sessionTitle: sessionId,
      sessionId,
    });
    void store
      .init()
      .then(() => {
        if (!live) return;
        const state = store.getState();
        if (state.activeSession?.id !== sessionId || state.activeSessionId !== sessionId) {
          throw new Error(state.error || "The manager conversation is unavailable.");
        }
        setResult({ id: sessionId, store });
      })
      .catch((error) => {
        if (live) setResult({ id: sessionId, error: describeBridgeError(error) });
      });
    return () => {
      live = false;
      store.destroy();
    };
  }, [scope, sessionId, attempt]);
  const current = result?.id === sessionId ? result : undefined;
  return { store: current?.store, error: current?.error, retry };
}
