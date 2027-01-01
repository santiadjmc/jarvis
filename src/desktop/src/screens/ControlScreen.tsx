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
import type { PcScreenConfig, PcScreenStatus, PcSharingStatus } from "@/lib/pc";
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
  "pc:windows": { label: "Windows", detail: "List, see which one has focus, and manage them" },
  "pc:screen": {
    label: "Screenshots",
    detail: "Sensitive windows are blanked out; what is on screen is treated as untrusted",
  },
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

const WINDOW_SOURCES: Record<PcScreenStatus["windows"], string> = {
  kwin: "KDE Plasma (KWin)",
  wmctrl: "X11 (wmctrl)",
  none: "Not available on this desktop",
};

const SHARING: Record<PcSharingStatus["state"], { tone: PillTone; label: string }> = {
  ready: { tone: "success", label: "Allowed" },
  needs_consent: { tone: "neutral", label: "Not allowed yet" },
  revoked: { tone: "warning", label: "Permission lost" },
  unsupported: { tone: "neutral", label: "Not available" },
};

function sharingDetail(sharing: PcSharingStatus): string {
  switch (sharing.state) {
    case "ready":
      return `Remembered since ${new Date((sharing.grantedAt ?? 0) * 1000).toLocaleDateString()}, renewed on every use${
        sharing.uses ? ` (${sharing.uses} so far)` : ""
      }. The desktop shows its own sharing indicator while a picture is taken.`;
    case "needs_consent":
      return "Grant access once and Jarvis can take screenshots without asking again, even where the screenshot tools are missing.";
    case "revoked":
      return `The saved permission stopped working (${sharing.reason ?? "revoked"}). Grant it again to continue.`;
    default:
      return sharing.reason ?? "This desktop cannot share the screen with Jarvis.";
  }
}

function splitList(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function ScreenPanel() {
  const bridge = useBridge();
  const [status, setStatus] = useState<PcScreenStatus | null>(null);
  const [redact, setRedact] = useState("");
  const [sensitive, setSensitive] = useState("");
  const [saved, setSaved] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    bridge.pc
      .screenStatus()
      .then((next) => {
        if (!live || !next) return;
        setStatus(next);
        setRedact(next.config.redactApps.join("\n"));
        setSensitive(next.config.sensitiveApps.join("\n"));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [bridge]);
  if (!status) return null;
  const save = async () => {
    setProblem(null);
    setSaved(false);
    const config: PcScreenConfig = {
      ...status.config,
      redactApps: splitList(redact),
      sensitiveApps: splitList(sensitive),
    };
    try {
      const next = await bridge.pc.saveScreenConfig(config);
      setStatus({ ...status, config: next });
      setRedact(next.redactApps.join("\n"));
      setSensitive(next.sensitiveApps.join("\n"));
      setSaved(true);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    }
  };
  const changeSharing = async (action: () => Promise<PcSharingStatus | void>) => {
    setProblem(null);
    setBusy(true);
    try {
      const next = await action();
      const fresh = await bridge.pc.screenStatus();
      if (fresh) setStatus(fresh);
      else if (next) setStatus({ ...status, sharing: next });
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  const sharing = SHARING[status.sharing.state];
  return (
    <Panel title="Screen capture">
      <ul className="control-list">
        <li className="control-row">
          <div>
            <p className="control-row__title">Capture method</p>
            <p className="control-row__meta">
              {status.methods.length > 0
                ? status.methods.join(", ")
                : "None found, install spectacle, grim or maim"}{" "}
              · {status.session === "wayland" ? "Wayland" : "X11"} session
            </p>
          </div>
          <StatusPill tone={status.methods.length > 0 ? "success" : "warning"}>
            {status.methods.length > 0 ? "Ready" : "Unavailable"}
          </StatusPill>
        </li>
        <li className="control-row">
          <div>
            <p className="control-row__title">Window information</p>
            <p className="control-row__meta">{WINDOW_SOURCES[status.windows]}</p>
          </div>
          <StatusPill tone={status.redaction ? "success" : "warning"}>
            {status.redaction ? "Can blank windows" : "Cannot blank windows"}
          </StatusPill>
        </li>
        <li className="control-row">
          <div>
            <p className="control-row__title">Screen sharing permission</p>
            <p className="control-row__meta">{sharingDetail(status.sharing)}</p>
          </div>
          <StatusPill tone={sharing.tone}>{sharing.label}</StatusPill>
        </li>
      </ul>
      {status.sharing.state === "needs_consent" || status.sharing.state === "revoked" ? (
        <Button
          size="sm"
          disabled={busy}
          onClick={() => void changeSharing(() => bridge.pc.grantScreenSharing())}
        >
          Grant access
        </Button>
      ) : null}
      {status.sharing.state === "ready" ? (
        <Button
          size="sm"
          disabled={busy}
          onClick={() => void changeSharing(() => bridge.pc.forgetScreenSharing())}
        >
          Forget permission
        </Button>
      ) : null}
      <label className="control-field">
        <span className="control-row__title">Blank out these apps (one per line)</span>
        <textarea
          aria-label="Apps to blank out"
          rows={4}
          value={redact}
          onChange={(event) => setRedact(event.target.value)}
        />
      </label>
      <label className="control-field">
        <span className="control-row__title">Refuse screenshots while these have focus</span>
        <textarea
          aria-label="Sensitive apps"
          rows={4}
          value={sensitive}
          onChange={(event) => setSensitive(event.target.value)}
        />
      </label>
      <p className="control-row__meta">
        Matched against the app name and the window title. Screenshots are scaled to{" "}
        {status.config.longEdge} pixels on the long side unless a different size is asked for.
      </p>
      <Button size="sm" onClick={() => void save()}>
        Save
      </Button>
      {saved ? <Note>Saved.</Note> : null}
      {problem ? <Note>{problem}</Note> : null}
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
        <ScreenPanel />
        <Activity />
      </div>
    </div>
  );
}
