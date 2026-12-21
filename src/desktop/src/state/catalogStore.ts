import { createStore, type StoreApi } from "zustand/vanilla";
import type { JarvisClient, ModelInfo, RoleAssignments } from "@shared/protocol";
import { watchLink } from "@/lib/link";
import type { ConnectionStore } from "./connectionStore";

export interface CatalogState {
  models: ModelInfo[];
  roles: RoleAssignments | null;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  start(): () => void;
  load(refresh?: boolean): Promise<void>;
}

export type CatalogStore = StoreApi<CatalogState>;

export function findModel(models: ModelInfo[], ref: string | null | undefined): ModelInfo | null {
  if (!ref) return null;
  return (
    models.find((model) => model.ref === ref) ??
    models.find((model) => model.alias === ref) ??
    models.find((model) => model.model === ref) ??
    null
  );
}

export function chatModels(models: ModelInfo[]): ModelInfo[] {
  return models.filter((model) => model.kind === "chat");
}

export function createCatalogStore(connection: ConnectionStore): CatalogStore {
  let current: JarvisClient | null = null;
  return createStore<CatalogState>()((set, get) => ({
    models: [],
    roles: null,
    loaded: false,
    loading: false,
    error: null,

    start() {
      return watchLink(connection, {
        attach(client) {
          current = client;
          void get().load();
          return () => {
            if (current === client) current = null;
          };
        },
        lost: () => undefined,
      });
    },

    async load(refresh = false) {
      const client = current;
      if (!client) return;
      set({ loading: true, error: null });
      try {
        const [list, roles] = await Promise.all([
          client.request({ type: "models_list", refresh }),
          client.request({ type: "models_roles" }).catch(() => null),
        ]);
        if (current !== client) return;
        set({
          models: list.models,
          roles: roles?.roles ?? null,
          loaded: true,
          loading: false,
        });
      } catch (error) {
        if (current !== client) return;
        set({
          loading: false,
          loaded: true,
          error: error instanceof Error ? error.message : "Could not load the model list",
        });
      }
    },
  }));
}
