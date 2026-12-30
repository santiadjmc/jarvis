import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";

export interface PcOutcome {
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface PcCallMeta {
  sessionId?: string;
  risk?: string;
}

export interface PcApprovalRelay {
  callId: string;
  action: "approve" | "deny";
}

export interface PcApi {
  capabilities(): Promise<string[]>;
  execute(
    callId: string,
    tool: string,
    params: Record<string, unknown>,
    meta?: PcCallMeta,
  ): Promise<PcOutcome>;
  relayApproval(relay: PcApprovalRelay): Promise<void>;
  onApprovalRelay(handler: (relay: PcApprovalRelay) => void): Promise<() => void>;
}

const APPROVAL_RELAY_EVENT = "jarvis://pc-approval";

export function createTauriPc(): PcApi {
  return {
    async capabilities() {
      try {
        return await invoke<string[]>("pc_capabilities");
      } catch {
        return [];
      }
    },
    async execute(callId, tool, params, meta) {
      try {
        return await invoke<PcOutcome>("pc_execute", {
          callId,
          name: tool,
          params,
          sessionId: meta?.sessionId ?? null,
          risk: meta?.risk ?? null,
        });
      } catch (error) {
        return { success: false, error: errorText(error) };
      }
    },
    async relayApproval(relay) {
      await emit(APPROVAL_RELAY_EVENT, relay);
    },
    onApprovalRelay(handler) {
      return listen<PcApprovalRelay>(APPROVAL_RELAY_EVENT, (message) => handler(message.payload));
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
    relayApproval: async () => undefined,
    onApprovalRelay: async () => () => undefined,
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
