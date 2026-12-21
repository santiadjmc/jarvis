import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Button, Icon, Note, Panel, Switch } from "@/components/ui";
import { copyText } from "@/lib/clipboard";
import type { Guidance, HotkeyStatus, Validation } from "@/lib/desktop";
import { captureChord, displayChord } from "@/lib/hotkey";
import { useConnection, useDesktop, useDesktopStore } from "@/state/context";

function Keys({ chord }: { chord: string }) {
  const platform = useConnection((state) => state.platform);
  return (
    <span className="hotkey-keys">
      {displayChord(chord, platform).map((part, index) => (
        <span key={`${part}-${index}`}>
          {index > 0 ? <span aria-hidden="true">+</span> : null}
          <kbd className="kbd">{part}</kbd>
        </span>
      ))}
    </span>
  );
}

function backendLine(status: HotkeyStatus): string {
  switch (status.backend) {
    case "evdev":
      return "Listening on your input devices. Works on X11 and Wayland.";
    case "plugin":
      return status.session === "x11"
        ? "Using the X11 fallback."
        : "Using the system shortcut service.";
    default:
      return "Not available in this session.";
  }
}

function CommandList({ guidance }: { guidance: Guidance }) {
  const [copied, setCopied] = useState<number | null>(null);
  const copy = (command: string, index: number) => {
    copyText(command)
      .then(() => setCopied(index))
      .catch(() => setCopied(null));
  };
  return (
    <div className="hotkey-guide" role="group" aria-label="Allow reading input devices">
      <p className="hotkey-guide__summary">{guidance.summary}</p>
      <ol className="hotkey-guide__steps">
        {guidance.steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      {guidance.commands.map((command, index) => (
        <div key={command} className="hotkey-guide__command">
          <code className="mono">{command}</code>
          <Button size="sm" onClick={() => copy(command, index)}>
            {copied === index ? "Copied" : "Copy"}
          </Button>
        </div>
      ))}
    </div>
  );
}

function HotkeyEditor() {
  const desktop = useDesktopStore();
  const current = useDesktop((state) => state.settings.hotkey);
  const status = useDesktop((state) => state.hotkey);
  const [capturing, setCapturing] = useState(false);
  const [candidate, setCandidate] = useState<string | null>(null);
  const [preview, setPreview] = useState("");
  const [validation, setValidation] = useState<Validation | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const pad = useRef<HTMLButtonElement>(null);
  const unavailable = status?.backend === "none";

  useEffect(() => {
    if (capturing) pad.current?.focus();
  }, [capturing]);

  const stop = () => {
    setCapturing(false);
    setCandidate(null);
    setPreview("");
    setValidation(null);
    setProblem(null);
  };

  const onKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const bare = !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey;
    if (event.key === "Escape" && bare) {
      stop();
      return;
    }
    const captured = captureChord({
      code: event.code,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
      metaKey: event.metaKey,
    });
    setPreview(captured.preview);
    if (!captured.accelerator) return;
    setCandidate(captured.accelerator);
    setProblem(null);
    desktop
      .getState()
      .validate(captured.accelerator)
      .then(setValidation)
      .catch(() => setValidation(null));
  };

  const save = async (accelerator: string) => {
    const outcome = await desktop.getState().rebind(accelerator);
    if (!outcome.ok) {
      setProblem(outcome.message);
      return;
    }
    stop();
    setSaved(true);
  };

  const reset = async () => {
    const outcome = await desktop.getState().resetHotkey();
    setSaved(outcome.ok);
    setProblem(outcome.ok ? null : outcome.message);
  };

  const usable =
    candidate !== null &&
    validation !== null &&
    validation.error === null &&
    validation.conflict?.severity !== "blocked";

  return (
    <div className="settings-block">
      <p className="settings-block__title">Summon shortcut</p>
      <div className="hotkey-row">
        <Keys chord={current} />
        {capturing ? null : (
          <>
            <Button
              size="sm"
              disabled={unavailable}
              onClick={() => {
                setSaved(false);
                setCapturing(true);
              }}
            >
              Change
            </Button>
            <Button size="sm" disabled={unavailable} onClick={() => void reset()}>
              Reset
            </Button>
          </>
        )}
      </div>
      {capturing ? (
        <div className="hotkey-capture">
          <button
            ref={pad}
            type="button"
            className="hotkey-capture__pad"
            aria-label="Press the new shortcut"
            onKeyDown={onKey}
          >
            {preview === ""
              ? "Press the new shortcut, or Esc to cancel"
              : preview.replaceAll("+", " + ")}
          </button>
          {validation?.error ? (
            <p className="hotkey-capture__error" role="alert">
              {validation.error}
            </p>
          ) : null}
          {validation?.conflict ? (
            <p
              className={
                validation.conflict.severity === "blocked"
                  ? "hotkey-capture__error"
                  : "hotkey-capture__warning"
              }
              role={validation.conflict.severity === "blocked" ? "alert" : "status"}
            >
              {validation.conflict.severity === "blocked"
                ? `Cannot use ${validation.canonical}. ${validation.conflict.reason}`
                : `Heads up: ${validation.conflict.reason}`}
            </p>
          ) : null}
          {problem ? (
            <p className="hotkey-capture__error" role="alert">
              {problem}
            </p>
          ) : null}
          <div className="settings-form__actions">
            <Button
              size="sm"
              variant="primary"
              disabled={!usable}
              onClick={() => candidate && void save(candidate)}
            >
              Save
            </Button>
            <Button size="sm" onClick={stop}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      {!capturing && problem ? (
        <p className="hotkey-capture__error" role="alert">
          {problem}
        </p>
      ) : null}
      {saved && !capturing ? (
        <p className="settings-block__hint" role="status">
          Shortcut saved.
        </p>
      ) : null}
      {status ? <p className="settings-block__hint">{backendLine(status)}</p> : null}
      {status?.message ? <Note tone="warning">{status.message}</Note> : null}
      {status?.guidance ? <CommandList guidance={status.guidance} /> : null}
    </div>
  );
}

export function DesktopSection() {
  const desktop = useDesktopStore();
  const settings = useDesktop((state) => state.settings);
  const tray = useDesktop((state) => state.trayAvailable);
  const autostart = useDesktop((state) => state.autostart);
  const error = useDesktop((state) => state.error);
  const trayHint = tray ? undefined : "Needs a system tray, which was not found on this desktop.";
  return (
    <Panel title="Summon and tray" actions={<Icon name="zap" size={16} />}>
      <HotkeyEditor />
      <Switch
        label="Hide the overlay when I click away"
        description="The overlay also closes with Esc or by pressing the shortcut again."
        checked={settings.overlayBlurHide}
        onChange={(value) => void desktop.getState().update({ overlayBlurHide: value })}
      />
      <Switch
        label="Keep running in the tray when I close the window"
        description={trayHint ?? "Closing the window hides it. Quit from the tray menu."}
        checked={settings.closeToTray && tray}
        disabled={!tray}
        onChange={(value) => void desktop.getState().update({ closeToTray: value })}
      />
      <Switch
        label="Start minimized"
        description={trayHint ?? "Open in the tray without showing the window."}
        checked={settings.startMinimized && tray}
        disabled={!tray}
        onChange={(value) => void desktop.getState().update({ startMinimized: value })}
      />
      <Switch
        label="Launch at login"
        description="Start Jarvis when you sign in to this computer."
        checked={autostart}
        onChange={(value) => void desktop.getState().setAutostart(value)}
      />
      <Switch
        label="Pause notifications"
        description="Mutes system notifications from Jarvis until you turn this off. Also in the tray menu."
        checked={settings.notificationsPaused}
        onChange={(value) => void desktop.getState().update({ notificationsPaused: value })}
      />
      {error ? <Note tone="danger">{error}</Note> : null}
    </Panel>
  );
}
