import { createStore, type StoreApi } from "zustand/vanilla";
import {
  ServerError,
  type JarvisClient,
  type ModelInfo,
  type ModelRole,
  type ProviderInfo,
  type RoleAssignments,
} from "@shared/protocol";
import { watchLink } from "@/lib/link";
import type { ConnectionStore } from "./connectionStore";

export interface CatalogState {
  models: ModelInfo[];
  roles: RoleAssignments | null;
  canEdit: boolean;
  providers: ProviderInfo[];
  providersLoaded: boolean;
  providersLoading: boolean;
  providersError: string | null;
  roleBusy: ModelRole | null;
  roleError: string | null;
  restartRequired: boolean;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  start(): () => void;
  load(refresh?: boolean): Promise<void>;
  loadProviders(refresh?: boolean): Promise<void>;
  setRole(role: ModelRole, model: string | null): Promise<boolean>;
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
    canEdit: false,
    providers: [],
    providersLoaded: false,
    providersLoading: false,
    providersError: null,
    roleBusy: null,
    roleError: null,
    restartRequired: false,
    loaded: false,
    loading: false,
    error: null,

    start() {
      return watchLink(connection, {
        attach(client) {
          current = client;
          void get().load();
          void get().loadProviders();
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
          canEdit: roles?.canEdit ?? false,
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

    async loadProviders(refresh = false) {
      const client = current;
      if (!client) return;
      set({ providersLoading: true, providersError: null });
      try {
        const reply = await client.request({ type: "models_providers", refresh });
        if (current !== client) return;
        set({ providers: reply.providers, providersLoaded: true, providersLoading: false });
        if (refresh) await get().load(true);
      } catch (error) {
        if (current !== client) return;
        set({
          providersLoading: false,
          providersLoaded: true,
          providersError: error instanceof Error ? error.message : "Could not check the providers",
        });
      }
    },

    async setRole(role, model) {
      const client = current;
      if (!client) return false;
      set({ roleBusy: role, roleError: null });
      try {
        const reply = await client.request({ type: "models_set_role", role, model });
        if (current !== client) return false;
        if (!reply.ok) {
          set({ roleBusy: null, roleError: reply.error ?? "The server refused the change." });
          return false;
        }
        set((state) => ({
          roleBusy: null,
          roles: reply.roles ?? state.roles,
          restartRequired: state.restartRequired || reply.restartRequired,
        }));
        void get().load();
        return true;
      } catch (error) {
        if (current !== client) return false;
        set({
          roleBusy: null,
          roleError:
            error instanceof ServerError && error.code === "PERMISSION_DENIED"
              ? "This key is not allowed to change model roles."
              : error instanceof Error
                ? error.message
                : "Could not change the role",
        });
        return false;
      }
    },
  }));
}
