import { useEffect, useState } from "react";
import { HoloCore } from "@/components/core/HoloCore";
import { useCoreIntensity } from "@/components/core/useCoreIntensity";
import { AutonomyBadge } from "@/components/shell/AutonomyBadge";
import { ConnectionIndicator } from "@/components/shell/ConnectionIndicator";
import { AlertList } from "@/components/alerts/AlertList";
import { DigestPanel } from "@/components/alerts/DigestPanel";
import { BriefingCard } from "@/components/briefing/BriefingCard";
import { WidgetStrip } from "@/components/widgets/WidgetStrip";
import { ApprovalCard } from "@/components/presence/ApprovalCard";
import { PresenceClock } from "@/components/presence/Clock";
import { useNow } from "@/components/presence/useNow";
import { PresenceMic } from "@/components/presence/PresenceMic";
import { QuickInput } from "@/components/presence/QuickInput";
import { usePresence } from "@/components/presence/usePresence";
import { Icon } from "@/components/ui";
import { CORE_LOOKS } from "@/lib/coreState";
import { LANGUAGE_NOTICE, MULTILINGUAL_VOICE_MODEL } from "@/lib/voice";
import { hostLabel, relativeTime } from "@/lib/format";
import {
  useChatStore,
  useConnection,
  useProactiveStore,
  useUi,
  useUiStore,
  useVoice,
  useVoiceStore,
} from "@/state/context";
import { useSpokenTurns } from "@/state/useSpokenTurns";

function Activity({ presence }: { presence: ReturnType<typeof usePresence> }) {
  const offline = !presence.online;
  const idle =
    !offline &&
    presence.core !== "thinking" &&
    presence.core !== "approval" &&
    presence.tools.length === 0 &&
    presence.runs.length === 0 &&
    presence.reply === "";
  return (
    <section className="presence-card" aria-label="Current activity">
      <header className="presence-card__head">
        <Icon name="zap" size={16} />
        <h2 className="presence-card__title">Right now</h2>
      </header>
      {offline ? (
        <p className="presence-card__empty">
          Offline. Jarvis picks up again as soon as the connection is back.
        </p>
      ) : null}
      {idle ? (
        <p className="presence-card__empty">
          {presence.error ?? "Nothing in progress. Jarvis is ready when you are."}
        </p>
      ) : null}
      {presence.core === "approval" && presence.reply === "" && presence.tools.length === 0 ? (
        <p className="presence-card__empty">Waiting for your answer.</p>
      ) : null}
      {presence.core === "thinking" && presence.reply === "" && presence.runs.length === 0 ? (
        <p className="presence-card__empty">Working on your request.</p>
      ) : null}
      {presence.reply !== "" ? (
        <p className="presence-reply" aria-live="off">
          {presence.reply}
          {presence.replying ? <span className="presence-reply__caret" aria-hidden="true" /> : null}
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
      {presence.runs.length > 0 ? (
        <ul className="presence-list" aria-label="Running subagents">
          {presence.runs.map((run) => (
            <li key={run.runId} className="presence-list__item">
              <Icon name="bot" size={14} />
              <span className="presence-list__name">{run.agent}</span>
              <span className="presence-list__detail">
                {run.tool ? `using ${run.tool}` : run.task.slice(0, 80)}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function Proactive({ presence }: { presence: ReturnType<typeof usePresence> }) {
  const ui = useUiStore();
  const chat = useChatStore();
  const proactive = useProactiveStore();
  const entry = presence.proactive;
  const now = useNow(30_000);
  const open = () => {
    ui.getState().setView("chat");
    void chat.getState().openSession("jarvis-proactive");
    proactive.getState().reportSeen();
  };
  return (
    <section className="presence-card" aria-label="Latest message from Jarvis">
      <header className="presence-card__head">
        <Icon name="bell" size={16} />
        <h2 className="presence-card__title">Latest from Jarvis</h2>
        {presence.unread ? <span className="badge">New</span> : null}
      </header>
      {entry ? (
        <>
          <p className="presence-card__lead">
            {entry.title.trim() !== "" ? entry.title : "Jarvis"}
          </p>
          <p className="presence-note">{entry.content.replace(/\s+/g, " ").slice(0, 220)}</p>
          <div className="presence-card__foot">
            <span className="muted">{relativeTime(entry.firedAt, now)}</span>
            <button type="button" className="link-button" onClick={open}>
              Open
            </button>
          </div>
        </>
      ) : (
        <p className="presence-card__empty">No proactive messages yet.</p>
      )}
    </section>
  );
}

export function PresenceScreen() {
  const presence = usePresence();
  const intensity = useCoreIntensity();
  const ui = useUiStore();
  const chat = useChatStore();
  const url = useConnection((state) => state.url);
  const showFps = useUi((state) => state.showFrameRate);
  const voice = useVoiceStore();
  const notice = useVoice((state) => state.notice);
  const [fps, setFps] = useState(0);
  const [sendFailed, setSendFailed] = useState(false);
  const look = CORE_LOOKS[presence.core];

  useSpokenTurns(false, () => setSendFailed(true));

  useEffect(() => {
    voice.getState().setPresence(true);
    return () => voice.getState().setPresence(false);
  }, [voice]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (document.querySelector('[role="dialog"]')) return;
      if (chat.getState().stopActive()) event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [chat]);

  return (
    <section className="presence theme-halo" aria-label="Presence" data-core={presence.core}>
      <header className="presence__top">
        <div className="presence__status">
          <ConnectionIndicator />
          <AutonomyBadge lowerable />
          <span className="presence__host mono">{hostLabel(url)}</span>
        </div>
        <PresenceClock />
      </header>
      <div className="presence__stage">
        <div className="presence__side presence__side--left">
          <Activity presence={presence} />
        </div>
        <div className="presence__center">
          <HoloCore
            className="presence__core"
            state={presence.core}
            intensity={intensity}
            level={presence.level}
            onFps={showFps ? setFps : undefined}
          />
          <p className="presence__state" role="status" aria-live="polite">
            <span className="presence__state-dot" aria-hidden="true" />
            {look.label}
          </p>
          {showFps ? (
            <p className="presence__fps mono" aria-label="Frame rate">
              {intensity === "off" ? "static" : `${fps} fps`}
            </p>
          ) : null}
        </div>
        <div className="presence__side presence__side--right">
          {presence.approval ? (
            <ApprovalCard
              key={`${presence.approval.requestId}:${presence.approval.callId}`}
              approval={presence.approval}
              waiting={presence.approvalsWaiting}
            />
          ) : null}
          <AlertList compact />
          <BriefingCard />
          <Proactive presence={presence} />
          <DigestPanel />
        </div>
      </div>
      <WidgetStrip className="presence__strip" />
      <footer className="presence__bottom">
        <PresenceMic />
        <QuickInput speakReplies />
        {sendFailed ? (
          <span className="presence-input__error" role="alert">
            Could not send what you said.
          </span>
        ) : notice && notice.source !== "test" && notice.code !== "cancelled" ? (
          <span className="presence-input__error" role="alert">
            {notice.message}
            {notice.code === LANGUAGE_NOTICE ? (
              <>
                {" "}
                <button
                  type="button"
                  className="presence-input__link"
                  onClick={() => {
                    void voice.getState().downloadModel(MULTILINGUAL_VOICE_MODEL);
                    voice.getState().dismissNotice();
                  }}
                >
                  Download
                </button>
              </>
            ) : null}
          </span>
        ) : null}
        <button
          type="button"
          className="presence__exit"
          onClick={() => ui.getState().togglePresence()}
        >
          Leave Presence
        </button>
      </footer>
    </section>
  );
}
