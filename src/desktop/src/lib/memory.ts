import { load, type Store } from "@tauri-apps/plugin-store";
import { isTauri } from "./bridge";

export interface Memory {
  get(key: string): Promise<string | null>;
  set(key: string, value: string | null): Promise<void>;
}

const FILE = "state.json";
const LOCAL_PREFIX = "jarvis.state.";

function tauriMemory(): Memory {
  let store: Promise<Store> | null = null;
  const open = () => (store ??= load(FILE, { defaults: {}, autoSave: false }));
  return {
    async get(key) {
      const value = await (await open()).get<string>(key);
      return typeof value === "string" ? value : null;
    },
    async set(key, value) {
      const handle = await open();
      if (value === null) await handle.delete(key);
      else await handle.set(key, value);
      await handle.save();
    },
  };
}

function browserMemory(): Memory {
  return {
    async get(key) {
      try {
        return localStorage.getItem(LOCAL_PREFIX + key);
      } catch {
        return null;
      }
    },
    async set(key, value) {
      try {
        if (value === null) localStorage.removeItem(LOCAL_PREFIX + key);
        else localStorage.setItem(LOCAL_PREFIX + key, value);
      } catch {
        return;
      }
    },
  };
}

export function createMemory(): Memory {
  return isTauri() ? tauriMemory() : browserMemory();
}

export function createMemoryStub(initial: Record<string, string> = {}): Memory {
  const data = new Map(Object.entries(initial));
  return {
    async get(key) {
      return data.get(key) ?? null;
    },
    async set(key, value) {
      if (value === null) data.delete(key);
      else data.set(key, value);
    },
  };
}
