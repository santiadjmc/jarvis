import { createContext, useContext } from "react";
import { useStore } from "zustand";
import type { ImageLoader } from "@/lib/attachmentImages";
import type { NativeBridge } from "@/lib/bridge";
import type { AgendaState, AgendaStore } from "./agendaStore";
import type { AlertsState, AlertsStore } from "./alertsStore";
import type { BriefingState, BriefingStore } from "./briefingStore";
import type { CatalogState, CatalogStore } from "./catalogStore";
import type { ChatState, ChatStore } from "./chatStore";
import type { ConnectionState, ConnectionStore } from "./connectionStore";
import type { ControlState, ControlStore } from "./controlStore";
import type { DataState, DataStore } from "./dataStore";
import type { DesktopState, DesktopStore } from "./desktopStore";
import type { ProactiveState, ProactiveStore } from "./proactiveStore";
import type { ServerState, ServerStore } from "./serverStore";
import type { SessionsState, SessionsStore } from "./sessionsStore";
import type { SubagentsState, SubagentsStore } from "./subagentsStore";
import type { UiState, UiStore } from "./uiStore";
import type { VoiceState, VoiceStore } from "./voiceStore";
import type { WeatherState, WeatherStore } from "./weatherStore";
import type { WidgetsState, WidgetsStore } from "./widgetsStore";

export interface Stores {
  connection: ConnectionStore;
  ui: UiStore;
  bridge: NativeBridge;
  images: ImageLoader;
  catalog: CatalogStore;
  sessions: SessionsStore;
  chat: ChatStore;
  proactive: ProactiveStore;
  alerts: AlertsStore;
  server: ServerStore;
  subagents: SubagentsStore;
  control: ControlStore;
  data: DataStore;
  agenda: AgendaStore;
  desktop: DesktopStore;
  voice: VoiceStore;
  weather: WeatherStore;
  widgets: WidgetsStore;
  briefing: BriefingStore;
}

export const StoresContext = createContext<Stores | null>(null);

function useStores(): Stores {
  const stores = useContext(StoresContext);
  if (!stores) throw new Error("StoresProvider is missing");
  return stores;
}

export function useConnection<T>(selector: (state: ConnectionState) => T): T {
  return useStore(useStores().connection, selector);
}

export function useConnectionStore(): ConnectionStore {
  return useStores().connection;
}

export function useUi<T>(selector: (state: UiState) => T): T {
  return useStore(useStores().ui, selector);
}

export function useUiStore(): UiStore {
  return useStores().ui;
}

export function useBridge(): NativeBridge {
  return useStores().bridge;
}

export function useChat<T>(selector: (state: ChatState) => T): T {
  return useStore(useStores().chat, selector);
}

export function useChatStore(): ChatStore {
  return useStores().chat;
}

export function useControl<T>(selector: (state: ControlState) => T): T {
  return useStore(useStores().control, selector);
}

export function useControlStore(): ControlStore {
  return useStores().control;
}

export function useSessions<T>(selector: (state: SessionsState) => T): T {
  return useStore(useStores().sessions, selector);
}

export function useSessionsStore(): SessionsStore {
  return useStores().sessions;
}

export function useCatalog<T>(selector: (state: CatalogState) => T): T {
  return useStore(useStores().catalog, selector);
}

export function useCatalogStore(): CatalogStore {
  return useStores().catalog;
}

export function useServer<T>(selector: (state: ServerState) => T): T {
  return useStore(useStores().server, selector);
}

export function useServerStore(): ServerStore {
  return useStores().server;
}

export function useSubagents<T>(selector: (state: SubagentsState) => T): T {
  return useStore(useStores().subagents, selector);
}

export function useSubagentsStore(): SubagentsStore {
  return useStores().subagents;
}

export function useData<T>(selector: (state: DataState) => T): T {
  return useStore(useStores().data, selector);
}

export function useDataStore(): DataStore {
  return useStores().data;
}

export function useAgenda<T>(selector: (state: AgendaState) => T): T {
  return useStore(useStores().agenda, selector);
}

export function useAgendaStore(): AgendaStore {
  return useStores().agenda;
}

export function useProactive<T>(selector: (state: ProactiveState) => T): T {
  return useStore(useStores().proactive, selector);
}

export function useAlerts<T>(selector: (state: AlertsState) => T): T {
  return useStore(useStores().alerts, selector);
}

export function useAlertsStore(): AlertsStore {
  return useStores().alerts;
}

export function useProactiveStore(): ProactiveStore {
  return useStores().proactive;
}

export function useImages(): ImageLoader {
  return useStores().images;
}

export function useDesktop<T>(selector: (state: DesktopState) => T): T {
  return useStore(useStores().desktop, selector);
}

export function useDesktopStore(): DesktopStore {
  return useStores().desktop;
}

export function useVoice<T>(selector: (state: VoiceState) => T): T {
  return useStore(useStores().voice, selector);
}

export function useVoiceStore(): VoiceStore {
  return useStores().voice;
}

export function useWeather<T>(selector: (state: WeatherState) => T): T {
  return useStore(useStores().weather, selector);
}

export function useWeatherStore(): WeatherStore {
  return useStores().weather;
}

export function useWidgets<T>(selector: (state: WidgetsState) => T): T {
  return useStore(useStores().widgets, selector);
}

export function useWidgetsStore(): WidgetsStore {
  return useStores().widgets;
}

export function useBriefing<T>(selector: (state: BriefingState) => T): T {
  return useStore(useStores().briefing, selector);
}

export function useBriefingStore(): BriefingStore {
  return useStores().briefing;
}
