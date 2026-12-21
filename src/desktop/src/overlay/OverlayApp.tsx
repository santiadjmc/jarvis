import { useEffect, useMemo, useRef } from "react";
import { HoloCore } from "@/components/core/HoloCore";
import { useCoreIntensity } from "@/components/core/useCoreIntensity";
import { useSystemReducedMotion } from "@/components/core/useReducedMotion";
import { ApprovalCard } from "@/components/presence/ApprovalCard";
import { QuickInput } from "@/components/presence/QuickInput";
import { tailText, usePresence } from "@/components/presence/usePresence";
import { Icon } from "@/components/ui";
import { ConnectionIndicator } from "@/components/shell/ConnectionIndicator";
import type { NativeBridge } from "@/lib/bridge";
import { CORE_LOOKS } from "@/lib/coreState";
import { assistantText } from "@/state/chatModel";
import { displayChord } from "@/lib/hotkey";
import { resolvePerformance, resolveReducedMotion } from "@/lib/platform";
import {
  useBridge,
  useChat,
  useChatStore,
  useConnection,
  useConnectionStore,
  useDesktop,
  useUi,
  useUiStore,
} from "@/state/context";
import { StoresProvider } from "@/state/StoresProvider";
import { createStores } from "@/state/createStores";
import type { ConnectionStore } from "@/state/connectionStore";
import type { UiStore } from "@/state/uiStore";

export interface OverlayAppProps {
  connection: ConnectionStore;
  ui: UiStore;
  bridge: NativeBridge;
}

function useOverlayPrefs() {
  const performance = useUi((state) => state.performance);
  const motion = useUi((state) => state.motion);
  const platform = useConnection((state) => state.platform);
  const systemReduced = useSystemReducedMotion();
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add("overlay-window");
    root.dataset.perf = resolvePerformance(performance, platform);
    root.dataset.motion = resolveReducedMotion(motion, systemReduced) ? "reduced" : "full";
    root.dataset.platform = platform;
  }, [performance, motion, platform, systemReduced]);
}

function focusEntry(root: HTMLElement | null) {
  if (!root) return;
  const card = root.querySelector<HTMLElement>(".presence-card--approval");
  if (card) {
    card.focus({ preventScroll: true });
    return;
  }
  root.querySelector<HTMLInputElement>(".presence-input__field")?.focus();
}

export function OverlayView() {
  const bridge = useBridge();
  const chat = useChatStore();
  const connection = useConnectionStore();
  const presence = usePresence();
  const intensity = useCoreIntensity();
  const phase = useConnection((state) => state.phase);
  const platform = useConnection((state) => state.platform);
  const hotkey = useDesktop((state) => state.settings.hotkey);
  const items = useChat((state) => state.chats[state.activeId]?.items.length ?? 0);
  const settled = useChat((state) => {
    const list = state.chats[state.activeId]?.items ?? [];
    const last = list[list.length - 1];
    return last && last.kind === "assistant" && last.status === "done"
      ? tailText(assistantText(last), 600)
      : "";
  });
  const reply = presence.reply !== "" ? presence.reply : settled;
  const root = useRef<HTMLDivElement>(null);
  const look = CORE_LOOKS[presence.core];
  const fresh = items === 0;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        void bridge.desktop.hideOverlay();
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey || event.key.length !== 1) return;
      const target = event.target as HTMLElement | null;
      if (target && /^(input|textarea|select|button)$/i.test(target.tagName)) return;
      if (presence.approval && /^[ad]$/i.test(event.key)) return;
      root.current?.querySelector<HTMLInputElement>(".presence-input__field")?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [bridge, presence.approval]);

  useEffect(() => {
    let stop: (() => void) | null = null;
    let stopped = false;
    bridge.desktop
      .onOverlayShown(() => {
        const link = connection.getState().phase;
        if (link === "needs-setup" || link === "failed" || link === "disconnected") {
          void connection.getState().boot();
        }
        void chat.getState().restore();
        requestAnimationFrame(() => focusEntry(root.current));
      })
      .then((unlisten) => (stopped ? unlisten() : (stop = unlisten)))
      .catch(() => undefined);
    return () => {
      stopped = true;
      stop?.();
    };
  }, [bridge, chat, connection]);

  const needsSetup = phase === "needs-setup" || phase === "failed" || phase === "disconnected";

  return (
    <div className="overlay theme-halo" ref={root} data-core={presence.core}>
      <header className="overlay__head" data-tauri-drag-region>
        <HoloCore className="overlay__core" state={presence.core} intensity={intensity} level={0} />
        <div className="overlay__title" data-tauri-drag-region>
          <span className="overlay__state" role="status" aria-live="polite">
            {look.label}
          </span>
          <ConnectionIndicator />
        </div>
        <div className="overlay__tools">
          <span className="overlay__target" aria-label="Where messages go">
            {fresh ? "New chat" : "Current chat"}
          </span>
          <button
            type="button"
            className="overlay__chip"
            disabled={fresh || !presence.online}
            onClick={() => chat.getState().newChat()}
            title="Start a new chat"
          >
            <Icon name="plus" size={14} />
            New
          </button>
          <button
            type="button"
            className="overlay__icon"
            aria-label="Open Jarvis"
            title="Open Jarvis"
            onClick={() => {
              void bridge.desktop.hideOverlay();
              void bridge.desktop.showMain();
            }}
          >
            <Icon name="external" size={16} />
          </button>
        </div>
      </header>

      <div className="overlay__body">
        {needsSetup ? (
          <p className="overlay__note">
            Jarvis is not connected. Open the app to set up or reconnect.
          </p>
        ) : null}
        {!needsSetup && !presence.online ? (
          <p className="overlay__note">
            Offline. Jarvis picks up again when the connection is back.
          </p>
        ) : null}
        {presence.online && presence.core === "thinking" && presence.reply === "" ? (
          <p className="overlay__note">Working on it.</p>
        ) : null}
        {reply !== "" ? (
          <p className="overlay__reply" aria-live="off">
            {reply}
            {presence.replying ? (
              <span className="presence-reply__caret" aria-hidden="true" />
            ) : null}
          </p>
        ) : null}
        {presence.tools.length > 0 ? (
          <ul className="presence-list" aria-label="Running tools">
            {presence.tools.map((tool) => (
              <li key={tool.callId} className="presence-list__item">
                <Icon name="tool" size={14} />
                <span className="presence-list__name">{tool.name}</span>
                {tool.summary !== "" ? (
                  <span className="presence-list__detail mono">{tool.summary}</span>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {presence.error ? (
          <p className="overlay__note overlay__note--error">{presence.error}</p>
        ) : null}
        {presence.online &&
        reply === "" &&
        presence.tools.length === 0 &&
        presence.core === "idle" &&
        !presence.error ? (
          <p className="overlay__note">
            Ask Jarvis anything. It goes to your {fresh ? "new" : "current"} chat.
          </p>
        ) : null}
      </div>

      {presence.approval ? (
        <ApprovalCard
          key={`${presence.approval.requestId}:${presence.approval.callId}`}
          approval={presence.approval}
          waiting={presence.approvalsWaiting}
        />
      ) : null}

      <footer className="overlay__foot">
        <QuickInput blurOnSend={false} autoFocus placeholder="Ask or tell Jarvis" />
        <p className="overlay__hint">
          <kbd className="kbd">Esc</kbd> hide
          <span aria-hidden="true"> · </span>
          {displayChord(hotkey, platform).map((part, index) => (
            <span key={`${part}-${index}`}>
              {index > 0 ? "+" : ""}
              <kbd className="kbd">{part}</kbd>
            </span>
          ))}{" "}
          toggles
        </p>
      </footer>
    </div>
  );
}

function OverlayRoot() {
  const connection = useConnectionStore();
  const ui = useUiStore();
  const started = useRef(false);
  useOverlayPrefs();
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void ui.getState().loadPrefs();
    void connection.getState().boot();
  }, [connection, ui]);
  return <OverlayView />;
}

export function OverlayApp({ connection, ui, bridge }: OverlayAppProps) {
  const stores = useMemo(() => createStores(connection, ui, bridge), [connection, ui, bridge]);
  useEffect(() => stores.startOverlay(), [stores]);
  return (
    <StoresProvider stores={stores}>
      <OverlayRoot />
    </StoresProvider>
  );
}
