import { createImageLoader } from "@/lib/attachmentImages";
import { createMemory, type Memory } from "@/lib/memory";
import { createNotifier, type Notifier } from "@/lib/notify";
import type { NativeBridge } from "@/lib/bridge";
import { createAgendaStore } from "./agendaStore";
import { createBriefingStore } from "./briefingStore";
import { createCatalogStore } from "./catalogStore";
import { createChatStore, type ChatDeps } from "./chatStore";
import type { Stores } from "./context";
import type { ConnectionStore } from "./connectionStore";
import { createDataStore } from "./dataStore";
import { createDesktopStore } from "./desktopStore";
import { createProactiveStore } from "./proactiveStore";
import { createServerStore } from "./serverStore";
import { createSessionsStore } from "./sessionsStore";
import { createSubagentsStore } from "./subagentsStore";
import { createVoiceStore } from "./voiceStore";
import { createWeatherStore } from "./weatherStore";
import { createWidgetsStore } from "./widgetsStore";
import type { UiStore } from "./uiStore";

export function createStores(
  connection: ConnectionStore,
  ui: UiStore,
  bridge: NativeBridge,
  memory: Memory = createMemory(),
  overrides: Pick<ChatDeps, "schedule" | "now" | "uuid"> = {},
  notifier: Notifier = createNotifier(),
): Stores & {
  startAll(): () => void;
  startOverlay(): () => void;
  startWidgets(): () => void;
} {
  const desktop = createDesktopStore(bridge.desktop);
  const catalog = createCatalogStore(connection);
  const sessions = createSessionsStore(connection);
  const server = createServerStore({ connection, bridge });
  const voice = createVoiceStore({
    api: bridge.voice,
    ui,
    serverCanSpeak: () => server.getState().speechAvailable(),
  });
  const chat = createChatStore({
    connection,
    catalog,
    ui,
    bridge,
    memory,
    voice: {
      plan: (spoken) => voice.getState().plan(spoken),
      speak: (text) => voice.getState().speak(text),
      interrupt: () => voice.getState().stopSpeaking(),
    },
    ...overrides,
  });
  const proactive = createProactiveStore({
    connection,
    ui,
    openJarvis: () => {
      ui.getState().setView("chat");
      void chat.getState().openSession("jarvis-proactive");
    },
    notify: (title, body) => {
      if (desktop.getState().settings.notificationsPaused) return;
      void notifier.send(title, body);
    },
    windowFocused: () => document.visibilityState === "visible" && document.hasFocus(),
  });
  const subagents = createSubagentsStore(connection);
  const data = createDataStore({ connection, bridge });
  const agenda = createAgendaStore(connection);
  const weather = createWeatherStore(connection);
  const widgets = createWidgetsStore(bridge.widgets);
  const briefing = createBriefingStore({
    api: bridge.briefing,
    connection,
    agenda,
    proactive,
    weather,
    voice,
    ui,
    desktop,
    widgets,
    notify: (title, body) => void notifier.send(title, body),
    windowFocused: () => document.visibilityState === "visible" && document.hasFocus(),
  });
  const feedFromProactive = () => {
    const state = proactive.getState();
    widgets.getState().publishFeed({
      proactive: state.recent[0] ?? null,
      unread: state.unread.length,
    });
  };
  const startAll = () => {
    const stops = [
      catalog.getState().start(),
      sessions.getState().start(),
      chat.getState().start(),
      proactive.getState().start(),
      server.getState().start(),
      subagents.getState().start(),
      data.getState().start(),
      agenda.getState().start(),
      desktop.getState().start(),
      voice.getState().start(),
      weather.getState().start(),
      widgets.getState().start(),
      briefing.getState().start(true),
      proactive.subscribe((state, previous) => {
        if (
          state.recent[0] !== previous.recent[0] ||
          state.unread.length !== previous.unread.length
        ) {
          feedFromProactive();
        }
      }),
    ];
    return () => stops.forEach((stop) => stop());
  };
  const startOverlay = () => {
    const stops = [
      catalog.getState().start(),
      chat.getState().start(),
      desktop.getState().start(),
      server.getState().start(),
      voice.getState().start(),
      briefing.getState().start(),
    ];
    return () => stops.forEach((stop) => stop());
  };
  const startWidgets = () => {
    const stops = [
      catalog.getState().start(),
      server.getState().start(),
      subagents.getState().start(),
      agenda.getState().start(),
      desktop.getState().start(),
      voice.getState().start(),
      weather.getState().start(),
      widgets.getState().start(),
      briefing.getState().start(),
    ];
    return () => stops.forEach((stop) => stop());
  };
  const images = createImageLoader(bridge);
  return {
    connection,
    ui,
    bridge,
    images,
    catalog,
    sessions,
    chat,
    proactive,
    server,
    subagents,
    data,
    agenda,
    desktop,
    voice,
    weather,
    widgets,
    briefing,
    startAll,
    startOverlay,
    startWidgets,
  };
}
