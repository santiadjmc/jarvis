import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  Button,
  Empty,
  Icon,
  Note,
  Panel,
  ScreenHeader,
  StatusPill,
  type PillTone,
} from "@/components/ui";
import type { AuditEntry } from "@/lib/control";
import { formatDuration } from "@/lib/format";
import { captureChord, displayChord } from "@/lib/hotkey";
import { useBridge, useConnection, useControl, useControlStore } from "@/state/context";

const OUTCOME: Record<AuditEntry["outcome"], { tone: PillTone; label: string }> = {
  ok: { tone: "success", label: "Done" },
  error: { tone: "warning", label: "Failed" },
  denied: { tone: "neutral", label: "Refused" },
  killed: { tone: "danger", label: "Stopped" },
};

function sourceLabel(source: string | null): string {
  switch (source) {
    case "hotkey":
      return "the shortcut";
    case "tray":
      return "the tray menu";
    case "remote":
      return "the server";
    case "ui":
      return "the Control Center";
    default:
      return "this computer";
  }
}

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function KillSwitch() {
  const store = useControlStore();
  const local = useControl((state) => state.local);
  const stopped = local?.killed === true;
  return (
    <Panel
      title="Kill switch"
      actions={
        <StatusPill tone={stopped ? "danger" : "success"}>
          {stopped ? "Stopped" : "Device control on"}
        </StatusPill>
      }
    >
      <p className="settings-block__hint">
        {stopped
          ? `Stopped from ${sourceLabel(local?.source ?? null)}. Jarvis cannot act on this computer until you resume it here, even if the server asks.`
          : "Stops whatever Jarvis is doing on this computer right now and refuses new actions until you resume. It works without the server."}
      </p>
      {stopped ? (
        <Button variant="primary" onClick={() => void store.getState().resume()}>
          Resume device control
        </Button>
      ) : (
        <Button
          variant="danger"
          icon={<Icon name="stop" size={14} />}
          onClick={() => void store.getState().kill()}
        >
          Stop everything now
        </Button>
      )}
    </Panel>
  );
}

function Shortcut() {
  const store = useControlStore();
  const platform = useConnection((state) => state.platform);
  const hotkey = useControl((state) => state.hotkey);
  const [capturing, setCapturing] = useState(false);
  const [candidate, setCandidate] = useState<string | null>(null);
  const [preview, setPreview] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const pad = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (capturing) pad.current?.focus();
  }, [capturing]);

  const stop = () => {
    setCapturing(false);
    setCandidate(null);
    setPreview("");
  };

  const onKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const captured = captureChord({
      code: event.code,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
      metaKey: event.metaKey,
    });
    setPreview(captured.preview);
    if (captured.accelerator) setCandidate(captured.accelerator);
  };

  const save = async () => {
    if (!candidate) return;
    const outcome = await store.getState().setHotkey(candidate);
    setProblem(outcome.ok ? null : outcome.message);
    if (outcome.ok) stop();
  };

  const reset = async () => {
    const outcome = await store.getState().resetHotkey();
    setProblem(outcome.ok ? null : outcome.message);
  };

  if (!hotkey) {
    return (
      <Panel title="Shortcut">
        <p className="settings-block__hint">
          The kill shortcut is only available in the desktop app.
        </p>
      </Panel>
    );
  }
  const parts = displayChord(hotkey.accelerator, platform);
  return (
    <Panel title="Shortcut">
      <div className="hotkey-row">
        <span className="hotkey-keys">
          {parts.map((part, index) => (
            <span key={`${part}-${index}`}>
              {index > 0 ? <span aria-hidden="true">+</span> : null}
              <kbd className="kbd">{part}</kbd>
            </span>
          ))}
        </span>
        <StatusPill tone={hotkey.registered ? "success" : "warning"}>
          {hotkey.registered ? "Listening" : "Not active"}
        </StatusPill>
      </div>
      {hotkey.message ? <Note tone="warning">{hotkey.message}</Note> : null}
      {problem ? <Note tone="danger">{problem}</Note> : null}
      {capturing ? (
        <div className="control-actions">
          <button
            ref={pad}
            type="button"
            className="hotkey-capture__pad"
            onKeyDown={onKey}
            aria-label="Press the new shortcut"
          >
            {preview || "Press the new shortcut"}
          </button>
          <Button variant="primary" disabled={!candidate} onClick={() => void save()}>
            Save
          </Button>
          <Button variant="ghost" onClick={stop}>
            Cancel
          </Button>
        </div>
      ) : (
        <div className="control-actions">
          <Button onClick={() => setCapturing(true)}>Change</Button>
          <Button variant="ghost" onClick={() => void reset()}>
            Reset
          </Button>
        </div>
      )}
    </Panel>
  );
}

function Sessions() {
  const store = useControlStore();
  const sessions = useControl((state) => state.sessions);
  const known = useControl((state) => state.serverKnown);
  const killedAll = useControl((state) => state.serverKilledAll);
  const deviceId = useControl((state) => state.local?.deviceId ?? null);
  const now = useNow();
  const mine = sessions.filter((session) => session.deviceId === deviceId);
  return (
    <Panel title="Control sessions">
      {killedAll ? (
        <Note tone="warning">
          The server has device control switched off for every device (jarvis control on turns it
          back on).
        </Note>
      ) : null}
      {!known ? (
        <Empty>Session details appear when the server shares them with this app.</Empty>
      ) : mine.length === 0 ? (
        <Empty>
          No active session. Without one, device actions follow your autonomy setting and ask first.
        </Empty>
      ) : (
        <ul className="control-list">
          {mine.map((session) => (
            <li key={session.id} className="control-row">
              <div>
                <p className="control-row__title">
                  {session.scopes.join(", ")} · up to {session.maxRisk}
                </p>
                <p className="control-row__meta">
                  Started by {session.startedBy.replace("_", " ")} · ends in{" "}
                  {formatDuration(session.expiresAt - now)}
                </p>
              </div>
              <Button size="sm" onClick={() => store.getState().endSession(session.id)}>
                End
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

const CAPABILITIES: Record<string, { label: string; detail: string }> = {
  "pc:exec": {
    label: "Shell commands",
    detail: "Read-only ones run freely, anything else asks first",
  },
  "pc:processes": { label: "Processes", detail: "List and inspect; stopping one is by pid only" },
  "pc:sysinfo": { label: "System info", detail: "CPU, memory, disks and GPU" },
  "pc:services": { label: "User services", detail: "systemd --user; system units are read-only" },
  "pc:files": { label: "Files", detail: "Deletes go to the Trash and can be undone" },
  "pc:clipboard": { label: "Clipboard", detail: "Treated as untrusted text" },
  "pc:notify": { label: "Notifications", detail: "With buttons you can answer from" },
  "pc:media": { label: "Media", detail: "Play, pause and skip" },
  "pc:volume": { label: "Volume", detail: "Read and change" },
  "pc:windows": { label: "Windows", detail: "List and manage" },
  "pc:launch": { label: "Open apps and links", detail: "Asks first" },
  "pc:lock_screen": { label: "Lock screen", detail: "Asks first" },
};

function Capabilities() {
  const bridge = useBridge();
  const [available, setAvailable] = useState<string[] | null>(null);
  useEffect(() => {
    let live = true;
    bridge.pc
      .capabilities()
      .then((list) => live && setAvailable(list))
      .catch(() => live && setAvailable([]));
    return () => {
      live = false;
    };
  }, [bridge]);
  return (
    <Panel title="What Jarvis can do here">
      {available === null ? null : available.length === 0 ? (
        <Empty>Computer control is not available on this system.</Empty>
      ) : (
        <ul className="control-list">
          {available.map((capability) => {
            const info = CAPABILITIES[capability];
            return (
              <li key={capability} className="control-row">
                <div>
                  <p className="control-row__title">{info?.label ?? capability}</p>
                  {info ? <p className="control-row__meta">{info.detail}</p> : null}
                </div>
                <StatusPill tone="success">Available</StatusPill>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

function Activity() {
  const audit = useControl((state) => state.audit);
  const check = useControl((state) => state.check);
  return (
    <Panel
      title="Recent activity"
      actions={
        check ? (
          <StatusPill tone={check.ok ? "success" : "danger"}>
            {check.ok ? `Log verified (${check.checked})` : `Log broken at #${check.brokenAt}`}
          </StatusPill>
        ) : undefined
      }
    >
      {audit.length === 0 ? (
        <Empty>Nothing yet. Every action Jarvis takes on this computer is listed here.</Empty>
      ) : (
        <ul className="control-list">
          {audit.map((entry) => {
            const outcome = OUTCOME[entry.outcome] ?? OUTCOME.error;
            return (
              <li key={entry.seq} className="control-row">
                <div>
                  <p className="control-row__title">
                    {entry.tool} <span className="mono">{entry.risk}</span>
                  </p>
                  <p className="control-row__meta mono">{entry.args}</p>
                  <p className="control-row__meta">
                    {new Date(entry.ts).toLocaleTimeString()} · {entry.summary}
                  </p>
                </div>
                <StatusPill tone={outcome.tone}>{outcome.label}</StatusPill>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

export function ControlScreen() {
  return (
    <div className="screen">
      <ScreenHeader
        title="Control Center"
        subtitle="What Jarvis may do on this computer, and how to stop it."
      />
      <div className="screen__body control-grid">
        <KillSwitch />
        <Shortcut />
        <Sessions />
        <Capabilities />
        <Activity />
      </div>
    </div>
  );
}
