import { invoke } from "@tauri-apps/api/core";

export interface PcOutcome {
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface PcApi {
  capabilities(): Promise<string[]>;
  execute(callId: string, tool: string, params: Record<string, unknown>): Promise<PcOutcome>;
}

export function createTauriPc(): PcApi {
  return {
    async capabilities() {
      try {
        return await invoke<string[]>("pc_capabilities");
      } catch {
        return [];
      }
    },
    async execute(callId, tool, params) {
      try {
        return await invoke<PcOutcome>("pc_execute", { callId, name: tool, params });
      } catch (error) {
        return { success: false, error: errorText(error) };
      }
    },
  };
}

export function createBrowserPc(): PcApi {
  return {
    capabilities: async () => [],
    execute: async (_callId, tool) => ({
      success: false,
      error: `${tool} only works in the desktop app.`,
    }),
  };
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return "The action failed.";
}
