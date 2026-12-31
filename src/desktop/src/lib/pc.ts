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

export interface PcNotificationAction {
  ref: string;
  event: "invoked" | "closed";
  action?: string | null;
  reason?: number | null;
  title?: string;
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
  onNotificationAction(handler: (action: PcNotificationAction) => void): Promise<() => void>;
}

const APPROVAL_RELAY_EVENT = "jarvis://pc-approval";
const NOTIFICATION_ACTION_EVENT = "jarvis://pc-notification-action";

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
    onNotificationAction(handler) {
      return listen<PcNotificationAction>(NOTIFICATION_ACTION_EVENT, (message) =>
        handler(message.payload),
      );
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
    onNotificationAction: async () => () => undefined,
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
