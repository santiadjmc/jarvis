import { createContext, useContext } from "react";
import { useStore } from "zustand";
import type { ImageLoader } from "@/lib/attachmentImages";
import type { NativeBridge } from "@/lib/bridge";
import type { CatalogState, CatalogStore } from "./catalogStore";
import type { ChatState, ChatStore } from "./chatStore";
import type { ConnectionState, ConnectionStore } from "./connectionStore";
import type { ProactiveState, ProactiveStore } from "./proactiveStore";
import type { SessionsState, SessionsStore } from "./sessionsStore";
import type { UiState, UiStore } from "./uiStore";

export interface Stores {
  connection: ConnectionStore;
  ui: UiStore;
  bridge: NativeBridge;
  images: ImageLoader;
  catalog: CatalogStore;
  sessions: SessionsStore;
  chat: ChatStore;
  proactive: ProactiveStore;
}

export const StoresContext = createContext<Stores | null>(null);

function useStores(): Stores {
  const stores = useContext(StoresContext);
  if (!stores) throw new Error("StoresProvider is missing");
  return stores;
}

export function useConnection<T>(selector: (state: ConnectionState) => T): T {
  return useStore(useStores().connection, selector);
}

export function useConnectionStore(): ConnectionStore {
  return useStores().connection;
}

export function useUi<T>(selector: (state: UiState) => T): T {
  return useStore(useStores().ui, selector);
}

export function useUiStore(): UiStore {
  return useStores().ui;
}

export function useBridge(): NativeBridge {
  return useStores().bridge;
}

export function useChat<T>(selector: (state: ChatState) => T): T {
  return useStore(useStores().chat, selector);
}

export function useChatStore(): ChatStore {
  return useStores().chat;
}

export function useSessions<T>(selector: (state: SessionsState) => T): T {
  return useStore(useStores().sessions, selector);
}

export function useSessionsStore(): SessionsStore {
  return useStores().sessions;
}

export function useCatalog<T>(selector: (state: CatalogState) => T): T {
  return useStore(useStores().catalog, selector);
}

export function useProactive<T>(selector: (state: ProactiveState) => T): T {
  return useStore(useStores().proactive, selector);
}

export function useProactiveStore(): ProactiveStore {
  return useStores().proactive;
}

export function useImages(): ImageLoader {
  return useStores().images;
}
