import { createContext, useContext } from "react";
import { useStore } from "zustand";
import type { ConnectionState, ConnectionStore } from "./connectionStore";
import type { UiState, UiStore } from "./uiStore";

export interface Stores {
  connection: ConnectionStore;
  ui: UiStore;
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
