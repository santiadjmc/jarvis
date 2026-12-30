import { createImageLoader } from "@/lib/attachmentImages";
import { createMemory, type Memory } from "@/lib/memory";
import { createNotifier, type Notifier } from "@/lib/notify";
import type { NativeBridge } from "@/lib/bridge";
import { createAgendaStore } from "./agendaStore";
import { createAlertsStore, type AlertRole } from "./alertsStore";
import { createBriefingStore } from "./briefingStore";
import { createCatalogStore } from "./catalogStore";
import { createControlStore } from "./controlStore";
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
  role: AlertRole = "main",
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
      plan: (spoken, speak, language) => voice.getState().plan(spoken, speak, language),
      speak: (text, language) => voice.getState().speak(text, language),
      speakMore: (text, language) => voice.getState().speakMore(text, language),
      replyExpects: (expects) => voice.getState().replyExpects(expects),
      noteTurn: (spoken) => voice.getState().noteTurn(spoken),
      interrupt: () => voice.getState().stopSpeaking(),
    },
    deviceOwner: role === "main",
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
  const alerts = createAlertsStore({
    connection,
    ui,
    role,
    notify: (title, body) => void notifier.send(title, body),
    windowFocused: () => document.visibilityState === "visible" && document.hasFocus(),
    notificationsPaused: () => desktop.getState().settings.notificationsPaused,
    speak: (text) => voice.getState().speak(text),
    stopSpeaking: () => voice.getState().stopSpeaking(),
    showOverlay: () => void bridge.desktop.showOverlay().catch(() => undefined),
    hideOverlay: () => void bridge.desktop.hideOverlay().catch(() => undefined),
    openMain: () => void bridge.desktop.showMain("presence").catch(() => undefined),
    setTrayCount: (count) => void bridge.desktop.setTrayAlerts(count).catch(() => undefined),
  });
  const control = createControlStore({ connection, api: bridge.control });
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
      alerts.getState().start(),
      server.getState().start(),
      subagents.getState().start(),
      control.getState().start(),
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
      alerts.getState().start(),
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
    alerts,
    server,
    subagents,
    control,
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
