import { vi } from "vitest";
import type {
  AppInfo,
  BridgeEvent,
  ConnectRequest,
  NativeBridge,
  StatusEvent,
  StoredConnection,
} from "@/lib/bridge";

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
  open(): void;
  requests: ConnectRequest[];
  handlers: Array<(event: BridgeEvent) => void>;
  sent: string[];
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
}

export function createFakeBridge(options: FakeOptions = {}): FakeBridge {
  let handler: ((event: BridgeEvent) => void) | null = null;
  const requests: ConnectRequest[] = [];
  const sent: string[] = [];
  const handlers: Array<(event: BridgeEvent) => void> = [];
  const persist = vi.fn(async () => {
    if (options.persistError) throw options.persistError;
  });
  const forget = vi.fn(async () => undefined);
  const disconnect = vi.fn(async () => undefined);
  const connect = vi.fn(async (request: ConnectRequest, onEvent: (event: BridgeEvent) => void) => {
    if (options.connectError) throw options.connectError;
    requests.push(request);
    handler = onEvent;
    handlers.push(onEvent);
  });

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
    },
    sendBinary: async () => undefined,
    sendAudio: async () => undefined,
  };

  const emit = (event: BridgeEvent) => handler?.(event);
  const emitStatus = (overrides: Partial<StatusEvent>) =>
    emit({ kind: "status", ...status(overrides) });
  return {
    bridge,
    emit,
    emitStatus,
    open() {
      emitStatus({ state: "open" });
      emit({ kind: "text", data: CONNECTED_FRAME });
    },
    requests,
    handlers,
    sent,
    mocks: { persist, forget, disconnect, connect },
  };
}
