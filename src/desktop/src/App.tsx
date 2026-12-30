import { useEffect, useMemo, useRef } from "react";
import { AppShell } from "@/components/shell/AppShell";
import { useSystemReducedMotion } from "@/components/core/useReducedMotion";
import { Loader, ToastViewport } from "@/components/ui";
import { resolvePerformance, resolveReducedMotion } from "@/lib/platform";
import {
  useBridge,
  useConnection,
  useConnectionStore,
  useServer,
  useServerStore,
  useUi,
  useUiStore,
} from "@/state/context";
import { StoresProvider } from "@/state/StoresProvider";
import { createStores } from "@/state/createStores";
import type { NativeBridge } from "@/lib/bridge";
import { matchShortcut } from "@/lib/shortcuts";
import { trayStateFor } from "@/lib/trayState";
import { usePresence } from "@/components/presence/usePresence";
import { ChatScreen } from "@/screens/ChatScreen";
import { ControlScreen } from "@/screens/ControlScreen";
import type { ConnectionStore } from "@/state/connectionStore";
import type { UiStore, View } from "@/state/uiStore";
import { ConnectingScreen, DisconnectedScreen } from "@/screens/ConnectingScreen";
import { HomeScreen } from "@/screens/HomeScreen";
import { MemoryScreen } from "@/screens/MemoryScreen";
import { ModelsScreen } from "@/screens/ModelsScreen";
import { PresenceScreen } from "@/screens/PresenceScreen";
import { SettingsScreen } from "@/screens/SettingsScreen";
import { SubagentsScreen } from "@/screens/SubagentsScreen";
import { SetupScreen } from "@/screens/SetupScreen";

function useApplyPrefs() {
  const performance = useUi((state) => state.performance);
  const motion = useUi((state) => state.motion);
  const platform = useConnection((state) => state.platform);
  const systemReduced = useSystemReducedMotion();
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.perf = resolvePerformance(performance, platform);
    root.dataset.motion = resolveReducedMotion(motion, systemReduced) ? "reduced" : "full";
    root.dataset.platform = platform;
  }, [performance, motion, platform, systemReduced]);
}

function usePersistWarning() {
  const warning = useConnection((state) => state.persistWarning);
  const connection = useConnectionStore();
  const ui = useUiStore();
  useEffect(() => {
    if (!warning) return;
    ui.getState().pushToast({
      tone: "warning",
      title: "Connected, but not remembered",
      message: warning,
      durationMs: 12000,
    });
    connection.getState().dismissPersistWarning();
  }, [warning, connection, ui]);
}

function usePresenceShortcut(enabled: boolean) {
  const ui = useUiStore();
  const server = useServerStore();
  const platform = useConnection((state) => state.platform);
  useEffect(() => {
    if (!enabled) return;
    const onKey = (event: KeyboardEvent) => {
      const shortcut = matchShortcut(event, platform);
      if (shortcut === "presence") {
        event.preventDefault();
        ui.getState().togglePresence();
      } else if (shortcut === "autonomyAsk") {
        event.preventDefault();
        void server.getState().lowerAutonomy();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled, platform, ui, server]);
}

const NAVIGABLE: readonly View[] = ["presence", "settings", "chat", "home"];

function useShellEvents() {
  const bridge = useBridge();
  const ui = useUiStore();
  useEffect(() => {
    let stop: (() => void) | null = null;
    let stopped = false;
    bridge.desktop
      .onNavigate((view) => {
        const target = NAVIGABLE.find((candidate) => candidate === view);
        if (target) ui.getState().setView(target);
      })
      .then((unlisten) => (stopped ? unlisten() : (stop = unlisten)))
      .catch(() => undefined);
    return () => {
      stopped = true;
      stop?.();
    };
  }, [bridge, ui]);
}

function useTraySync() {
  const bridge = useBridge();
  const server = useServerStore();
  const phase = useConnection((state) => state.phase);
  const presence = usePresence();
  const autonomy = useServer((state) => state.autonomy);
  const state = trayStateFor(phase, presence.core);
  useEffect(() => {
    void bridge.desktop.setTrayState(state).catch(() => undefined);
  }, [bridge, state]);
  useEffect(() => {
    void bridge.desktop.setTrayAutonomy(autonomy).catch(() => undefined);
  }, [bridge, autonomy]);
  useEffect(() => {
    let stop: (() => void) | null = null;
    let stopped = false;
    bridge.desktop
      .onAutonomyLower(() => void server.getState().lowerAutonomy())
      .then((unlisten) => (stopped ? unlisten() : (stop = unlisten)))
      .catch(() => undefined);
    return () => {
      stopped = true;
      stop?.();
    };
  }, [bridge, server]);
}

function Screen({ view }: { view: View }) {
  switch (view) {
    case "chat":
      return <ChatScreen />;
    case "models":
      return <ModelsScreen />;
    case "subagents":
      return <SubagentsScreen />;
    case "memory":
      return <MemoryScreen />;
    case "control":
      return <ControlScreen />;
    case "settings":
      return <SettingsScreen />;
    case "presence":
      return <PresenceScreen />;
    default:
      return <HomeScreen />;
  }
}

function Root() {
  const connection = useConnectionStore();
  const ui = useUiStore();
  const phase = useConnection((state) => state.phase);
  const view = useUi((state) => state.view);
  const started = useRef(false);
  useApplyPrefs();
  usePersistWarning();
  usePresenceShortcut(phase === "connected" || phase === "reconnecting");
  useShellEvents();
  useTraySync();

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void ui.getState().loadPrefs();
    void connection.getState().boot();
  }, [connection, ui]);

  let body;
  let sidebar = false;
  switch (phase) {
    case "booting":
      body = (
        <div className="center-stage">
          <Loader title="Starting Jarvis" />
        </div>
      );
      break;
    case "connected":
      sidebar = true;
      body = <Screen view={view} />;
      break;
    case "reconnecting":
      sidebar = true;
      body =
        view === "chat" ? (
          <ChatScreen />
        ) : view === "presence" ? (
          <PresenceScreen />
        ) : (
          <ConnectingScreen />
        );
      break;
    case "connecting":
      body = <ConnectingScreen />;
      break;
    case "disconnected":
      body = <DisconnectedScreen />;
      break;
    default:
      body = <SetupScreen />;
  }

  return (
    <>
      <AppShell sidebar={sidebar}>{body}</AppShell>
      <ToastViewport />
    </>
  );
}

export interface AppProps {
  connection: ConnectionStore;
  ui: UiStore;
  bridge: NativeBridge;
}

export function App({ connection, ui, bridge }: AppProps) {
  const stores = useMemo(() => createStores(connection, ui, bridge), [connection, ui, bridge]);
  useEffect(() => stores.startAll(), [stores]);
  useEffect(() => {
    const block = (event: MouseEvent) => {
      const anchor = (event.target as HTMLElement | null)?.closest?.("a[href]");
      if (anchor) event.preventDefault();
    };
    document.addEventListener("click", block, true);
    return () => document.removeEventListener("click", block, true);
  }, []);
  return (
    <StoresProvider stores={stores}>
      <Root />
    </StoresProvider>
  );
}
