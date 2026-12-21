import type { JarvisClient } from "@shared/protocol";
import type { ConnectionStore } from "@/state/connectionStore";

export interface LinkHandlers {
  attach(client: JarvisClient): () => void;
  lost(): void;
}

export function watchLink(connection: ConnectionStore, handlers: LinkHandlers): () => void {
  let current: JarvisClient | null = null;
  let detach: (() => void) | null = null;

  const sync = () => {
    const state = connection.getState();
    const next = state.phase === "connected" && state.connected ? state.client : null;
    if (next === current) return;
    detach?.();
    detach = null;
    const hadLink = current !== null;
    current = next;
    if (next) detach = handlers.attach(next);
    else if (hadLink) handlers.lost();
  };

  const unsubscribe = connection.subscribe(sync);
  sync();
  return () => {
    unsubscribe();
    detach?.();
    detach = null;
    current = null;
  };
}

export function liveClient(connection: ConnectionStore): JarvisClient | null {
  const state = connection.getState();
  return state.phase === "connected" && state.connected ? state.client : null;
}
