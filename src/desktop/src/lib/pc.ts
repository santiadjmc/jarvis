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

export interface PcScreenConfig {
  longEdge: number;
  redactApps: string[];
  sensitiveApps: string[];
}

export interface PcSharingStatus {
  state: "unsupported" | "needs_consent" | "ready" | "revoked";
  reason?: string | null;
  grantedAt?: number;
  renewedAt?: number;
  uses?: number;
}

export interface PcScreenStatus {
  session: "wayland" | "x11";
  methods: string[];
  windows: "kwin" | "wmctrl" | "none";
  redaction: boolean;
  sharing: PcSharingStatus;
  config: PcScreenConfig;
}

export interface PcApi {
  capabilities(): Promise<string[]>;
  screenStatus(): Promise<PcScreenStatus | null>;
  saveScreenConfig(config: PcScreenConfig): Promise<PcScreenConfig>;
  grantScreenSharing(): Promise<PcSharingStatus>;
  forgetScreenSharing(): Promise<void>;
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
    async screenStatus() {
      try {
        return (await invoke<PcScreenStatus | null>("pc_screen_status")) ?? null;
      } catch {
        return null;
      }
    },
    async saveScreenConfig(config) {
      return await invoke<PcScreenConfig>("pc_screen_config_set", { config });
    },
    async grantScreenSharing() {
      return await invoke<PcSharingStatus>("pc_screen_consent");
    },
    async forgetScreenSharing() {
      await invoke<void>("pc_screen_forget");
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
    screenStatus: async () => null,
    saveScreenConfig: async (config) => config,
    grantScreenSharing: async () => ({ state: "unsupported" }),
    forgetScreenSharing: async () => undefined,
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
