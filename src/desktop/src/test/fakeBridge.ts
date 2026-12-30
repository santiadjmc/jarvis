import { vi } from "vitest";
import type {
  AppInfo,
  BridgeEvent,
  ConnectRequest,
  NativeBridge,
  StatusEvent,
  StoredConnection,
  UploadedAttachment,
} from "@/lib/bridge";
import { createBrowserUpdater, type UpdaterApi } from "@/lib/updater";
import { createBrowserDesktop, type DesktopApi } from "@/lib/desktop";
import { createBrowserBriefing, type BriefingApi } from "@/lib/briefing";
import { createBrowserVoice, type VoiceApi } from "@/lib/voice";
import { createBrowserWidgets, type WidgetsApi } from "@/lib/widgets";
import { createBrowserPc, type PcApi } from "@/lib/pc";
import { createBrowserControl, type ControlApi } from "@/lib/control";

export const CONNECTED_FRAME = JSON.stringify({
  type: "connected",
  clientId: "client-1",
  deviceId: null,
  serverTime: 1_766_200_000_000,
  features: ["chat", "voice"],
});

export function status(overrides: Partial<StatusEvent> = {}): StatusEvent {
  return {
    state: "connecting",
    attempt: 0,
    delayMs: null,
    code: null,
    reason: null,
    willReconnect: false,
    failure: null,
    detail: null,
    httpStatus: null,
    ...overrides,
  };
}

export interface FakeBridge {
  bridge: NativeBridge;
  emit(event: BridgeEvent): void;
  emitStatus(overrides: Partial<StatusEvent>): void;
  open(connected?: Record<string, unknown>): void;
  requests: ConnectRequest[];
  handlers: Array<(event: BridgeEvent) => void>;
  sent: string[];
  sentFrames(): Array<Record<string, unknown>>;
  uploads: Array<{ name: string; mime: string; size: number }>;
  opened: string[];
  saved: Array<{ name: string; text: string }>;
  mocks: {
    persist: ReturnType<typeof vi.fn>;
    forget: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    connect: ReturnType<typeof vi.fn>;
  };
}

export interface FakeOptions {
  stored?: Partial<StoredConnection>;
  info?: Partial<AppInfo>;
  connectError?: { code: string; message: string };
  persistError?: { code: string; message: string };
  uploadError?: { code: string; message: string };
  autoReply?: (frame: Record<string, unknown>) => Array<Record<string, unknown>> | undefined;
  attachmentBytes?: Uint8Array;
  desktop?: Partial<DesktopApi>;
  updater?: Partial<UpdaterApi>;
  voice?: Partial<VoiceApi>;
  widgets?: Partial<WidgetsApi>;
  briefing?: Partial<BriefingApi>;
  pc?: Partial<PcApi>;
  control?: Partial<ControlApi>;
}

export function createFakeBridge(options: FakeOptions = {}): FakeBridge {
  let handler: ((event: BridgeEvent) => void) | null = null;
  const requests: ConnectRequest[] = [];
  const sent: string[] = [];
  const handlers: Array<(event: BridgeEvent) => void> = [];
  const persist = vi.fn(async () => {
    if (options.persistError) throw options.persistError;
  });
  const uploads: Array<{ name: string; mime: string; size: number }> = [];
  const opened: string[] = [];
  const saved: Array<{ name: string; text: string }> = [];
  const forget = vi.fn(async () => undefined);
  const disconnect = vi.fn(async () => undefined);
  const connect = vi.fn(async (request: ConnectRequest, onEvent: (event: BridgeEvent) => void) => {
    if (options.connectError) throw options.connectError;
    requests.push(request);
    handler = onEvent;
    handlers.push(onEvent);
  });

  const emit = (event: BridgeEvent) => handler?.(event);
  const bridge: NativeBridge = {
    info: async () => ({ platform: "linux", version: "0.1.0", ...options.info }),
    stored: async () => ({ url: null, hasKey: false, keychainError: null, ...options.stored }),
    connect,
    persist,
    forget,
    disconnect,
    status: async () => status({ state: "idle" }),
    sendText: async (text) => {
      sent.push(text);
      const replies = options.autoReply?.(JSON.parse(text) as Record<string, unknown>) ?? [];
      for (const reply of replies) {
        queueMicrotask(() => emit({ kind: "text", data: JSON.stringify(reply) }));
      }
    },
    sendBinary: async () => undefined,
    sendAudio: async () => undefined,
    uploadAttachment: async (name, mime, data): Promise<UploadedAttachment> => {
      if (options.uploadError) throw options.uploadError;
      uploads.push({ name, mime, size: data.byteLength });
      return { ref: `ref-${uploads.length}`, name, mime, size: data.byteLength };
    },
    fetchAttachment: async () =>
      options.attachmentBytes ?? new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    desktop: { ...createBrowserDesktop(), ...options.desktop },
    voice: { ...createBrowserVoice(), ...options.voice },
    widgets: { ...createBrowserWidgets(), ...options.widgets },
    briefing: { ...createBrowserBriefing(), ...options.briefing },
    pc: { ...createBrowserPc(), ...options.pc },
    control: { ...createBrowserControl(), ...options.control },
    updater: { ...createBrowserUpdater(), ...options.updater },
    openExternal: async (url) => {
      opened.push(url);
    },
    saveExport: async (name, data) => {
      saved.push({ name, text: new TextDecoder().decode(data) });
      return `/home/me/Downloads/${name}`;
    },
  };

  const emitStatus = (overrides: Partial<StatusEvent>) =>
    emit({ kind: "status", ...status(overrides) });
  return {
    bridge,
    emit,
    emitStatus,
    open(connected = {}) {
      emitStatus({ state: "open" });
      emit({
        kind: "text",
        data: JSON.stringify({ ...JSON.parse(CONNECTED_FRAME), ...connected }),
      });
    },
    requests,
    handlers,
    sent,
    sentFrames: () => sent.map((text) => JSON.parse(text) as Record<string, unknown>),
    uploads,
    opened,
    saved,
    mocks: { persist, forget, disconnect, connect },
  };
}
