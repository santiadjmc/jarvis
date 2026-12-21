import { createStore, type StoreApi } from "zustand/vanilla";
import {
  ServerError,
  type JarvisClient,
  type VoiceCapabilitiesResponseMessage,
} from "@shared/protocol";
import { serverHttpUrl } from "@/lib/address";
import type { NativeBridge } from "@/lib/bridge";
import { liveClient, watchLink } from "@/lib/link";
import { createAudioPlayer, type AudioPlayer, type Playback } from "@/lib/speech";
import type { ConnectionStore } from "./connectionStore";

export type VoiceCaps = Omit<VoiceCapabilitiesResponseMessage, "type" | "id" | "requestId">;

export type Autonomy = "ask" | "on" | "full";

export function isAutonomy(value: unknown): value is Autonomy {
  return value === "ask" || value === "on" || value === "full";
}

export interface ServerState {
  autoApprove: boolean | null;
  autonomy: Autonomy | null;
  admin: boolean | null;
  autonomyBusy: boolean;
  autonomyError: string | null;
  google: boolean | null;
  googleBusy: boolean;
  googleError: string | null;
  voice: VoiceCaps | null;
  voiceError: string | null;
  speakingKey: string | null;
  speakError: string | null;
  start(): () => void;
  setAutonomy(level: Autonomy): Promise<boolean>;
  lowerAutonomy(): Promise<boolean>;
  connectGoogle(): Promise<boolean>;
  loadVoice(): Promise<void>;
  speechAvailable(): boolean;
  speak(key: string, text: string): Promise<boolean>;
  stopSpeaking(): void;
}

export type ServerStore = StoreApi<ServerState>;

export function describeServerError(error: unknown, fallback: string): string {
  if (error instanceof ServerError) {
    if (error.code === "PERMISSION_DENIED") return "This key is not allowed to do that.";
    return error.message || fallback;
  }
  return error instanceof Error && error.message ? error.message : fallback;
}

export interface ServerDeps {
  connection: ConnectionStore;
  bridge: NativeBridge;
  player?: AudioPlayer;
}

export const SPEAK_LIMIT = 4000;

export function createServerStore({
  connection,
  bridge,
  player = createAudioPlayer(),
}: ServerDeps): ServerStore {
  let playback: Playback | null = null;
  return createStore<ServerState>()((set, get) => {
    const attach = (client: JarvisClient) => {
      const legacy = client.connected?.autonomy === undefined;
      set({
        autonomy: client.connected?.autonomy ?? null,
        admin: client.connected?.admin ?? null,
      });
      const offConfig = client.on("config_response", (frame) => {
        if (frame.key === "autonomy" && isAutonomy(frame.value)) {
          set({ autonomy: frame.value });
        }
        if (frame.key === "autoApprove" && typeof frame.value === "boolean") {
          set({ autoApprove: frame.value });
          if (legacy) set({ autonomy: frame.value ? "on" : "ask" });
        }
      });
      const offGoogle = client.on("google_account_status", (frame) => {
        set({ google: frame.connected, googleBusy: false, googleError: null });
      });
      client
        .request({ type: "config", action: "get", key: "autoApprove" })
        .then((reply) => {
          if (typeof reply.value !== "boolean") return;
          set({ autoApprove: reply.value });
          if (legacy) set({ autonomy: reply.value ? "on" : "ask" });
        })
        .catch(() => undefined);
      if (client.connected?.features.includes("voice")) void get().loadVoice();
      else set({ voice: null, voiceError: null });
      return () => {
        offConfig();
        offGoogle();
      };
    };

    return {
      autoApprove: null,
      autonomy: null,
      admin: null,
      autonomyBusy: false,
      autonomyError: null,
      google: null,
      googleBusy: false,
      googleError: null,
      voice: null,
      voiceError: null,
      speakingKey: null,
      speakError: null,

      start() {
        return watchLink(connection, {
          attach,
          lost: () => {
            get().stopSpeaking();
            set({ autoApprove: null, autonomy: null, admin: null, voice: null });
          },
        });
      },

      async setAutonomy(level) {
        const client = liveClient(connection);
        if (!client) return false;
        const legacy = client.connected?.autonomy === undefined;
        if (legacy && level === "full") {
          set({ autonomyError: "This server is too old for full autonomy. Update it first." });
          return false;
        }
        set({ autonomyBusy: true, autonomyError: null });
        try {
          const reply = await client.request(
            legacy
              ? { type: "config", action: "set", key: "autoApprove", value: level === "on" }
              : { type: "config", action: "set", key: "autonomy", value: level },
          );
          if (isAutonomy(reply.value)) set({ autonomy: reply.value });
          else if (legacy) set({ autonomy: level });
          set({ autonomyBusy: false });
          return true;
        } catch (error) {
          set({
            autonomyBusy: false,
            autonomyError: describeServerError(error, "Could not change autonomy."),
          });
          return false;
        }
      },

      async lowerAutonomy() {
        const level = get().autonomy;
        if (level === null || level === "ask") return false;
        return get().setAutonomy("ask");
      },

      async connectGoogle() {
        const client = liveClient(connection);
        if (!client) return false;
        set({ googleBusy: true, googleError: null });
        try {
          const reply = await client.request({
            type: "config",
            action: "get",
            key: "googleConnectUrl",
          });
          if (typeof reply.value !== "string" || reply.value === "") {
            throw new Error("The server did not return a connect link.");
          }
          const url = serverHttpUrl(connection.getState().url, reply.value);
          if (!url) throw new Error("The server address is not valid.");
          await bridge.openExternal(url);
          set({ googleBusy: false });
          return true;
        } catch (error) {
          set({
            googleBusy: false,
            googleError: describeServerError(error, "Could not start the Google connection."),
          });
          return false;
        }
      },

      async loadVoice() {
        const client = liveClient(connection);
        if (!client) return;
        try {
          const reply = await client.request({ type: "voice_capabilities" });
          set({
            voice: { stt: reply.stt, tts: reply.tts, limits: reply.limits },
            voiceError: null,
          });
        } catch (error) {
          set({ voice: null, voiceError: describeServerError(error, "Voice is not available.") });
        }
      },

      speechAvailable() {
        const tts = get().voice?.tts;
        return Boolean(tts?.enabled && tts.engines.some((engine) => engine.available));
      },

      async speak(key, text) {
        const client = liveClient(connection);
        if (!client) return false;
        get().stopSpeaking();
        set({ speakingKey: key, speakError: null });
        try {
          const reply = await client.request({ type: "speak", text: text.slice(0, SPEAK_LIMIT) });
          if (get().speakingKey !== key) return false;
          if (!reply.audio) throw new Error("The server sent no audio.");
          if (reply.format && reply.format !== "wav") {
            throw new Error(`The server sent ${reply.format} audio, which this app cannot play.`);
          }
          const active = player.play(reply.audio, "audio/wav");
          playback = active;
          await active.done;
          if (playback === active) {
            playback = null;
            set({ speakingKey: null });
          }
          return true;
        } catch (error) {
          if (get().speakingKey === key) {
            set({
              speakingKey: null,
              speakError: describeServerError(error, "Could not read that aloud."),
            });
          }
          return false;
        }
      },

      stopSpeaking() {
        playback?.stop();
        playback = null;
        if (get().speakingKey !== null) set({ speakingKey: null });
      },
    };
  });
}
