import { Channel, invoke, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";

export type LinkState = "idle" | "connecting" | "open" | "reconnecting" | "closed";

export type FailureKind =
  "refused" | "dns" | "timeout" | "tls" | "http" | "protocol" | "dropped" | "network" | "other";

export interface StatusEvent {
  state: LinkState;
  attempt: number;
  delayMs: number | null;
  code: number | null;
  reason: string | null;
  willReconnect: boolean;
  failure: FailureKind | null;
  detail: string | null;
  httpStatus: number | null;
}

export type BridgeEvent =
  | ({ kind: "status" } & StatusEvent)
  | { kind: "text"; data: string }
  | { kind: "binary"; data: Uint8Array };

export interface StoredConnection {
  url: string | null;
  hasKey: boolean;
  keychainError: string | null;
}

export interface AppInfo {
  platform: string;
  version: string;
}

export interface ConnectRequest {
  url?: string;
  key?: string;
  retryInitial: boolean;
}

export interface UploadedAttachment {
  ref: string;
  name: string;
  mime: string;
  size: number;
}

export interface BridgeError {
  code: string;
  message: string;
}

export interface NativeBridge {
  info(): Promise<AppInfo>;
  stored(): Promise<StoredConnection>;
  connect(request: ConnectRequest, onEvent: (event: BridgeEvent) => void): Promise<void>;
  persist(): Promise<void>;
  forget(): Promise<void>;
  disconnect(): Promise<void>;
  status(): Promise<StatusEvent>;
  sendText(text: string): Promise<void>;
  sendBinary(data: Uint8Array): Promise<void>;
  sendAudio(requestId: string, seq: number, payload: Uint8Array): Promise<void>;
  uploadAttachment(name: string, mime: string, data: Uint8Array): Promise<UploadedAttachment>;
  fetchAttachment(ref: string): Promise<Uint8Array>;
  openExternal(url: string): Promise<void>;
  saveExport(name: string, data: Uint8Array): Promise<string>;
}

export function toBridgeError(error: unknown): BridgeError {
  if (error && typeof error === "object" && "code" in error && "message" in error) {
    const { code, message } = error as { code: unknown; message: unknown };
    return { code: String(code), message: String(message) };
  }
  return { code: "unknown", message: error instanceof Error ? error.message : String(error) };
}

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

type ChannelMessage =
  ArrayBuffer | ({ kind: "status" } & StatusEvent) | { kind: "text"; data: string };

export function createTauriBridge(): NativeBridge {
  const call = async <T>(
    command: string,
    args?: InvokeArgs,
    options?: InvokeOptions,
  ): Promise<T> => {
    try {
      return await invoke<T>(command, args, options);
    } catch (error) {
      throw toBridgeError(error);
    }
  };

  return {
    info: () => call("app_info"),
    stored: () => call("connection_stored"),
    async connect(request, onEvent) {
      const channel = new Channel<ChannelMessage>();
      channel.onmessage = (message) => {
        if (message instanceof ArrayBuffer) {
          onEvent({ kind: "binary", data: new Uint8Array(message) });
        } else {
          onEvent(message);
        }
      };
      await call("connection_connect", {
        onEvent: channel,
        url: request.url ?? null,
        key: request.key ?? null,
        retryInitial: request.retryInitial,
      });
    },
    persist: () => call("connection_persist"),
    forget: () => call("connection_forget"),
    disconnect: () => call("connection_disconnect"),
    status: () => call("connection_status"),
    sendText: (text) => call("connection_send_text", { text }),
    sendBinary: (data) => call("connection_send_binary", data),
    sendAudio: (requestId, seq, payload) =>
      call("connection_send_audio", payload, {
        headers: { "x-request-id": requestId, "x-seq": String(seq) },
      }),
    uploadAttachment: (name, mime, data) =>
      call("attachment_upload", data, {
        headers: { "x-file-name": encodeURIComponent(name), "x-file-mime": mime },
      }),
    async fetchAttachment(ref) {
      const raw = await call<ArrayBuffer | number[]>("attachment_fetch", { reference: ref });
      return raw instanceof ArrayBuffer ? new Uint8Array(raw) : Uint8Array.from(raw);
    },
    saveExport: (name, data) =>
      call("export_save", data, { headers: { "x-file-name": encodeURIComponent(name) } }),
    async openExternal(url) {
      try {
        await openUrl(url);
      } catch (error) {
        throw toBridgeError(error);
      }
    },
  };
}
