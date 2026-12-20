import { createStore, type StoreApi } from "zustand/vanilla";
import { JarvisClient, type ConnectedMessage } from "@shared/protocol";
import { toBridgeError, type BridgeEvent, type NativeBridge, type StatusEvent } from "@/lib/bridge";
import { describeBridgeError, describeStatus, type ConnectionFailure } from "@/lib/errors";
import { normalisePlatform, type Platform } from "@/lib/platform";
import { RelaySocket } from "@/lib/relaySocket";

export type Phase =
  | "booting"
  | "needs-setup"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "failed";

export interface ConnectionState {
  phase: Phase;
  url: string | null;
  hasStoredKey: boolean;
  connected: ConnectedMessage | null;
  failure: ConnectionFailure | null;
  attempt: number;
  retryInMs: number | null;
  persistWarning: string | null;
  invalidFrames: number;
  client: JarvisClient | null;
  platform: Platform;
  appVersion: string;
  boot(): Promise<void>;
  connectWith(url: string, key: string): Promise<void>;
  reconnect(): Promise<void>;
  disconnect(): Promise<void>;
  forget(): Promise<void>;
  dismissPersistWarning(): void;
}

export type ConnectionStore = StoreApi<ConnectionState>;

const FRESH = {
  connected: null,
  failure: null,
  attempt: 0,
  retryInMs: null,
  client: null,
} satisfies Partial<ConnectionState>;

export function createConnectionStore(bridge: NativeBridge): ConnectionStore {
  let session = 0;
  let relay: RelaySocket | null = null;
  let pendingPersist = false;
  let userClosed = false;

  return createStore<ConnectionState>()((set, get) => {
    const dropRelay = (code: number, reason: string) => {
      const current = relay;
      relay = null;
      current?.finish(code, reason);
    };

    const startSession = (): number => {
      session += 1;
      userClosed = false;
      dropRelay(1000, "replaced");
      return session;
    };

    const attachClient = (id: number) => {
      const socket = new RelaySocket({
        sendText: (text) => {
          bridge.sendText(text).catch(() => undefined);
        },
        sendBinary: (data) => {
          bridge.sendBinary(data).catch(() => undefined);
        },
      });
      relay = socket;
      const client = new JarvisClient({
        url: "relay://local",
        socketFactory: () => socket,
        reconnect: false,
      });
      client.on("open", (message) => {
        if (id !== session) return;
        set({ phase: "connected", connected: message, failure: null, attempt: 0, retryInMs: null });
        if (pendingPersist) {
          pendingPersist = false;
          bridge
            .persist()
            .then(() => set({ hasStoredKey: true, persistWarning: null }))
            .catch((error) => {
              if (id === session) set({ persistWarning: toBridgeError(error).message });
            });
        }
      });
      client.on("invalid", () => {
        set((state) => ({ invalidFrames: state.invalidFrames + 1 }));
      });
      set({ client });
      client.connect().catch(() => undefined);
    };

    const handleStatus = (id: number, event: StatusEvent) => {
      switch (event.state) {
        case "connecting":
          if (get().phase !== "reconnecting") set({ phase: "connecting" });
          break;
        case "open":
          attachClient(id);
          break;
        case "reconnecting":
          dropRelay(event.code ?? 1006, event.reason ?? "");
          set({
            phase: "reconnecting",
            connected: null,
            client: null,
            failure: describeStatus(event),
            attempt: event.attempt,
            retryInMs: event.delayMs,
          });
          break;
        case "closed":
          dropRelay(event.code ?? 1006, event.reason ?? "");
          pendingPersist = false;
          if (userClosed) {
            set({ ...FRESH, phase: "disconnected" });
          } else {
            set({ ...FRESH, phase: "failed", failure: describeStatus(event) });
          }
          break;
        default:
          break;
      }
    };

    const handleEvent = (id: number, event: BridgeEvent) => {
      if (id !== session) return;
      if (event.kind === "status") handleStatus(id, event);
      else if (event.kind === "text") relay?.receiveText(event.data);
      else relay?.receiveBinary(event.data);
    };

    const failToStart = (error: unknown) => {
      const { code, message } = toBridgeError(error);
      const failure = describeBridgeError(code, message);
      set({
        ...FRESH,
        phase: failure.needsCredentials || code === "no_credentials" ? "needs-setup" : "failed",
        failure: code === "no_credentials" ? null : failure,
      });
    };

    const begin = async (request: { url?: string; key?: string; retryInitial: boolean }) => {
      const id = startSession();
      set({ ...FRESH, phase: "connecting" });
      try {
        await bridge.connect(request, (event) => handleEvent(id, event));
      } catch (error) {
        if (id === session) failToStart(error);
      }
    };

    return {
      phase: "booting",
      url: null,
      hasStoredKey: false,
      ...FRESH,
      persistWarning: null,
      invalidFrames: 0,
      platform: "other",
      appVersion: "",

      async boot() {
        try {
          const info = await bridge.info();
          set({ platform: normalisePlatform(info.platform), appVersion: info.version });
        } catch {
          set({ platform: "other" });
        }
        let stored;
        try {
          stored = await bridge.stored();
        } catch (error) {
          failToStart(error);
          return;
        }
        set({ url: stored.url, hasStoredKey: stored.hasKey });
        if (stored.keychainError) {
          set({
            phase: "needs-setup",
            failure: describeBridgeError("keychain_unavailable", stored.keychainError),
          });
          return;
        }
        if (stored.url && stored.hasKey) {
          pendingPersist = false;
          await begin({ retryInitial: true });
        } else {
          set({ phase: "needs-setup" });
        }
      },

      async connectWith(url, key) {
        pendingPersist = true;
        set({ url });
        await begin({ url, key, retryInitial: false });
      },

      async reconnect() {
        pendingPersist = false;
        await begin({ retryInitial: true });
      },

      async disconnect() {
        userClosed = true;
        const client = get().client;
        client?.close();
        await bridge.disconnect().catch(() => undefined);
        dropRelay(1000, "disconnected");
        set({ ...FRESH, phase: "disconnected" });
      },

      async forget() {
        session += 1;
        dropRelay(1000, "forgotten");
        pendingPersist = false;
        try {
          await bridge.forget();
          set({ ...FRESH, phase: "needs-setup", url: null, hasStoredKey: false });
        } catch (error) {
          const { code, message } = toBridgeError(error);
          set({
            ...FRESH,
            phase: "needs-setup",
            failure: describeBridgeError(code, message),
          });
        }
      },

      dismissPersistWarning() {
        set({ persistWarning: null });
      },
    };
  });
}
