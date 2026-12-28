import { useEffect, useMemo, useRef, useState } from "react";
import { HoloCore } from "@/components/core/HoloCore";
import { useCoreIntensity } from "@/components/core/useCoreIntensity";
import { useSystemReducedMotion } from "@/components/core/useReducedMotion";
import { AlertList } from "@/components/alerts/AlertList";
import { BriefingCard } from "@/components/briefing/BriefingCard";
import { ApprovalCard } from "@/components/presence/ApprovalCard";
import { QuickInput } from "@/components/presence/QuickInput";
import { tailText, usePresence } from "@/components/presence/usePresence";
import { Icon } from "@/components/ui";
import { AutonomyBadge } from "@/components/shell/AutonomyBadge";
import { ConnectionIndicator } from "@/components/shell/ConnectionIndicator";
import type { NativeBridge } from "@/lib/bridge";
import { LANGUAGE_NOTICE, MULTILINGUAL_VOICE_MODEL } from "@/lib/voice";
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
  useVoice,
  useVoiceStore,
} from "@/state/context";
import { StoresProvider } from "@/state/StoresProvider";
import { useSpokenTurns } from "@/state/useSpokenTurns";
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

const LISTENING_LABEL: Record<string, string> = {
  listening: "Listening",
  transcribing: "Transcribing",
  speaking: "Speaking",
  followUp: "Listening for a follow-up",
};

function VoiceStrip() {
  const voice = useVoiceStore();
  const phase = useVoice((state) => state.info?.phase ?? "off");
  const partial = useVoice((state) => state.partial);
  const level = useVoice((state) => state.level);
  if (phase !== "listening" && phase !== "transcribing" && phase !== "followUp") return null;
  return (
    <div className="overlay__voice" role="status" aria-live="polite">
      <span className="overlay__meter" aria-hidden="true">
        <span className="overlay__meter-fill" style={{ transform: `scaleX(${level})` }} />
      </span>
      <p className="overlay__partial">
        {partial !== ""
          ? partial
          : phase === "followUp"
            ? "Listening for a follow-up…"
            : phase === "listening"
              ? "Listening. Speak now."
              : "Turning your speech into text."}
      </p>
      <button
        type="button"
        className="overlay__chip"
        onClick={() => voice.getState().cancel()}
        title="Cancel (Esc)"
      >
        Cancel
      </button>
    </div>
  );
}

function VoiceNotice() {
  const bridge = useBridge();
  const voice = useVoiceStore();
  const notice = useVoice((state) => state.notice);
  if (!notice || notice.source === "test" || notice.code === "cancelled") return null;
  const needsSettings = /model_missing|mic_/.test(notice.code);
  const needsLanguageVoice = notice.code === LANGUAGE_NOTICE;
  return (
    <p className="overlay__note overlay__note--error" role="alert">
      {notice.message}
      {needsLanguageVoice ? (
        <>
          {" "}
          <button
            type="button"
            className="overlay__link"
            onClick={() => {
              void voice.getState().downloadModel(MULTILINGUAL_VOICE_MODEL);
              voice.getState().dismissNotice();
            }}
          >
            Download
          </button>
        </>
      ) : null}
      {needsSettings ? (
        <>
          {" "}
          <button
            type="button"
            className="overlay__link"
            onClick={() => {
              voice.getState().dismissNotice();
              void bridge.desktop.hideOverlay();
              void bridge.desktop.showMain("settings");
            }}
          >
            Voice settings
          </button>
        </>
      ) : null}
    </p>
  );
}

export function OverlayView() {
  const bridge = useBridge();
  const voice = useVoiceStore();
  const voicePhase = useVoice((state) => state.info?.phase ?? "off");
  const micLive = useVoice((state) => state.info?.micLive ?? false);
  const paused = useVoice((state) => state.info?.paused ?? false);
  const wakeEnabled = useVoice((state) => state.settings.wakeEnabled);
  const pttEnabled = useVoice((state) => state.settings.pttEnabled);
  const [sendFailed, setSendFailed] = useState(false);
  useSpokenTurns(true, () => setSendFailed(true));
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
        const phase = voice.getState().info?.phase;
        if (
          phase === "listening" ||
          phase === "transcribing" ||
          phase === "speaking" ||
          phase === "followUp"
        ) {
          voice.getState().cancel();
          return;
        }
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
  }, [bridge, voice, presence.approval]);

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
        <HoloCore
          className="overlay__core"
          state={presence.core}
          intensity={intensity}
          level={presence.level}
        />
        <div className="overlay__title" data-tauri-drag-region>
          <span className="overlay__state" role="status" aria-live="polite">
            {LISTENING_LABEL[voicePhase] ?? look.label}
          </span>
          <div className="overlay__badges">
            <ConnectionIndicator />
            <AutonomyBadge compact lowerable />
          </div>
        </div>
        <div className="overlay__tools">
          {micLive ? (
            <span className="overlay__mic" role="status" title="The microphone is on">
              <span className="overlay__mic-dot" aria-hidden="true" />
              Mic on
            </span>
          ) : null}
          {wakeEnabled ? (
            <button
              type="button"
              className="overlay__chip"
              aria-pressed={paused}
              onClick={() => void voice.getState().pause(!paused)}
              title={paused ? "Resume listening for the wake word" : "Pause listening"}
            >
              <Icon name="voice" size={14} />
              {paused ? "Resume" : "Pause"}
            </button>
          ) : null}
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
        <AlertList interruptsOnly compact />
        <BriefingCard compact />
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
        <VoiceStrip />
        {voicePhase === "speaking" ? (
          <p className="overlay__note">
            Reading the reply aloud.{" "}
            <button
              type="button"
              className="overlay__link"
              onClick={() => voice.getState().stopSpeaking()}
            >
              Stop
            </button>
          </p>
        ) : null}
        <VoiceNotice />
        {sendFailed ? (
          <p className="overlay__note overlay__note--error" role="alert">
            I heard you but could not send it. Check the connection.
          </p>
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
          <kbd className="kbd">Esc</kbd>{" "}
          {voicePhase === "off" || voicePhase === "armed" ? "hide" : "cancel"}
          <span aria-hidden="true"> · </span>
          {displayChord(hotkey, platform).map((part, index) => (
            <span key={`${part}-${index}`}>
              {index > 0 ? "+" : ""}
              <kbd className="kbd">{part}</kbd>
            </span>
          ))}{" "}
          {pttEnabled ? "tap to toggle, hold to talk" : "toggles"}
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
  const stores = useMemo(
    () => createStores(connection, ui, bridge, undefined, {}, undefined, "overlay"),
    [connection, ui, bridge],
  );
  useEffect(() => stores.startOverlay(), [stores]);
  return (
    <StoresProvider stores={stores}>
      <OverlayRoot />
    </StoresProvider>
  );
}
