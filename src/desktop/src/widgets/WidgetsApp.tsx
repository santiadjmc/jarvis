import { useEffect, useMemo, useRef } from "react";
import { BriefingCard } from "@/components/briefing/BriefingCard";
import { useSystemReducedMotion } from "@/components/core/useReducedMotion";
import { WidgetTile } from "@/components/widgets/WidgetPanels";
import { resolvePerformance, resolveReducedMotion } from "@/lib/platform";
import type { NativeBridge } from "@/lib/bridge";
import {
  useBridge,
  useConnection,
  useConnectionStore,
  useUi,
  useUiStore,
  useWidgets,
} from "@/state/context";
import { StoresProvider } from "@/state/StoresProvider";
import { createStores } from "@/state/createStores";
import type { ConnectionStore } from "@/state/connectionStore";
import type { UiStore } from "@/state/uiStore";

export interface WidgetsAppProps {
  connection: ConnectionStore;
  ui: UiStore;
  bridge: NativeBridge;
}

function useWidgetPrefs() {
  const performance = useUi((state) => state.performance);
  const motion = useUi((state) => state.motion);
  const platform = useConnection((state) => state.platform);
  const systemReduced = useSystemReducedMotion();
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add("widgets-window");
    root.dataset.perf = resolvePerformance(performance, platform);
    root.dataset.motion = resolveReducedMotion(motion, systemReduced) ? "reduced" : "full";
    root.dataset.platform = platform;
  }, [performance, motion, platform, systemReduced]);
}

function useReportHeight(target: React.RefObject<HTMLElement | null>) {
  const bridge = useBridge();
  useEffect(() => {
    const node = target.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    let last = 0;
    const observer = new ResizeObserver(() => {
      const height = Math.ceil(node.getBoundingClientRect().height) + 16;
      if (Math.abs(height - last) < 2) return;
      last = height;
      void bridge.widgets.resize(height).catch(() => undefined);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [bridge, target]);
}

export function WidgetsView() {
  const settings = useWidgets((state) => state.settings);
  const phase = useConnection((state) => state.phase);
  const root = useRef<HTMLDivElement>(null);
  const bridge = useBridge();
  useReportHeight(root);
  return (
    <div
      className="wg-window theme-glass"
      ref={root}
      style={{ opacity: settings.opacity }}
      data-click-through={settings.clickThrough || undefined}
    >
      <div className="wg-window__grip" data-tauri-drag-region title="Drag to move">
        <span className="wg-window__dots" aria-hidden="true" data-tauri-drag-region />
        <button
          type="button"
          className="wg-window__open"
          onClick={() => void bridge.desktop.showMain()}
        >
          Open Jarvis
        </button>
      </div>
      <BriefingCard compact />
      {phase === "needs-setup" || phase === "failed" || phase === "disconnected" ? (
        <p className="wg__muted wg-window__note">Not connected. Open Jarvis to set up.</p>
      ) : null}
      {settings.items.map((kind) => (
        <WidgetTile key={kind} kind={kind} />
      ))}
    </div>
  );
}

function useAttachWhenConnected() {
  const bridge = useBridge();
  const connection = useConnectionStore();
  useEffect(() => {
    let stop: (() => void) | null = null;
    let stopped = false;
    bridge.desktop
      .onConnectionStarted(() => {
        const phase = connection.getState().phase;
        if (phase === "needs-setup" || phase === "failed" || phase === "disconnected") {
          void connection.getState().boot();
        }
      })
      .then((unlisten) => (stopped ? unlisten() : (stop = unlisten)))
      .catch(() => undefined);
    return () => {
      stopped = true;
      stop?.();
    };
  }, [bridge, connection]);
}

function WidgetsRoot() {
  const connection = useConnectionStore();
  const ui = useUiStore();
  useAttachWhenConnected();
  const started = useRef(false);
  useWidgetPrefs();
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void ui.getState().loadPrefs();
    void connection.getState().boot();
  }, [connection, ui]);
  return <WidgetsView />;
}

export function WidgetsApp({ connection, ui, bridge }: WidgetsAppProps) {
  const stores = useMemo(() => createStores(connection, ui, bridge), [connection, ui, bridge]);
  useEffect(() => stores.startWidgets(), [stores]);
  return (
    <StoresProvider stores={stores}>
      <WidgetsRoot />
    </StoresProvider>
  );
}
