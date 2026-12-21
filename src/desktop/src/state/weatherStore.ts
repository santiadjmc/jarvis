import { createStore, type StoreApi } from "zustand/vanilla";
import type { JarvisClient } from "@shared/protocol";
import type { WeatherInfo } from "@/lib/briefing";
import { liveClient, watchLink } from "@/lib/link";
import type { ConnectionStore } from "./connectionStore";

export const WEATHER_TTL_MS = 10 * 60_000;

export interface WeatherReport extends WeatherInfo {
  humidityPercent: number;
  windKmph: number;
}

export interface WeatherState {
  report: WeatherReport | null;
  place: string;
  loadedAt: number;
  loading: boolean;
  unsupported: boolean;
  error: string | null;
  start(): () => void;
  load(location: string, options?: { force?: boolean }): Promise<WeatherReport | null>;
}

export type WeatherStore = StoreApi<WeatherState>;

export function createWeatherStore(
  connection: ConnectionStore,
  now: () => number = () => Date.now(),
): WeatherStore {
  let current: JarvisClient | null = null;
  let inflight: Promise<WeatherReport | null> | null = null;
  return createStore<WeatherState>()((set, get) => ({
    report: null,
    place: "",
    loadedAt: 0,
    loading: false,
    unsupported: false,
    error: null,

    start() {
      return watchLink(connection, {
        attach(client) {
          current = client;
          return () => {
            if (current === client) current = null;
          };
        },
        lost: () => undefined,
      });
    },

    async load(location, options = {}) {
      const state = get();
      const fresh = now() - state.loadedAt < WEATHER_TTL_MS;
      if (state.report && fresh && state.place === location && !options.force) {
        return state.report;
      }
      if (inflight) return inflight;
      const client = current ?? liveClient(connection);
      if (!client) return state.report;
      set({ loading: true });
      inflight = (async () => {
        try {
          const reply = await client.request({
            type: "weather_get",
            ...(location !== "" ? { location } : {}),
          });
          const report: WeatherReport = {
            location: reply.location,
            tempC: reply.tempC,
            feelsLikeC: reply.feelsLikeC,
            description: reply.description,
            humidityPercent: reply.humidityPercent,
            windKmph: reply.windKmph,
          };
          set({
            report,
            place: location,
            loadedAt: now(),
            loading: false,
            unsupported: false,
            error: null,
          });
          return report;
        } catch (error) {
          const code = (error as { code?: string }).code;
          set({
            loading: false,
            unsupported: code === "UNKNOWN_TYPE" || code === "VALIDATION_ERROR",
            error: error instanceof Error ? error.message : "Weather is not available",
          });
          return null;
        } finally {
          inflight = null;
        }
      })();
      return inflight;
    },
  }));
}
