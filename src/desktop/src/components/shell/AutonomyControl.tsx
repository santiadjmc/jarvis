import { useState } from "react";
import { Button, ConfirmDialog, Note } from "@/components/ui";
import { AUTONOMY_LEVELS, isRaise } from "@/lib/autonomy";
import { shortcutLabel } from "@/lib/shortcuts";
import { useConnection, useServer, useServerStore } from "@/state/context";
import type { Autonomy } from "@/state/serverStore";

export function AutonomyControl() {
  const server = useServerStore();
  const connected = useConnection((state) => state.phase === "connected");
  const platform = useConnection((state) => state.platform);
  const level = useServer((state) => state.autonomy);
  const admin = useServer((state) => state.admin);
  const busy = useServer((state) => state.autonomyBusy);
  const error = useServer((state) => state.autonomyError);
  const [pending, setPending] = useState<Autonomy | null>(null);
  const [understood, setUnderstood] = useState(false);

  const known = level !== null;
  const readOnly = admin === false;
  const locked = !connected || !known || busy;
  const current = AUTONOMY_LEVELS.find((entry) => entry.level === level);

  const choose = (next: Autonomy) => {
    if (next === level) return;
    if (isRaise(level, next)) {
      setUnderstood(false);
      setPending(next);
    } else {
      void server.getState().setAutonomy(next);
    }
  };

  const close = () => {
    setPending(null);
    setUnderstood(false);
  };

  const confirm = () => {
    if (!pending) return;
    void server
      .getState()
      .setAutonomy(pending)
      .then((ok) => {
        if (ok) close();
      });
  };

  let hint: string;
  if (!connected) hint = "Connect to change this setting.";
  else if (!known) hint = "This key cannot read the autonomy level.";
  else if (readOnly) {
    hint = "This key can see the level but not raise it. Raising needs the admin key.";
  } else hint = current?.summary ?? "";

  return (
    <div className="autonomy" data-level={level ?? "unknown"}>
      <div className="autonomy__text">
        <p className="switch-row__label">Autonomy</p>
        <p className="switch-row__hint">{hint}</p>
      </div>
      <div className="autonomy__controls">
        <div className="segmented" role="radiogroup" aria-label="Autonomy level">
          {AUTONOMY_LEVELS.map((entry) => {
            const raising = isRaise(level, entry.level);
            return (
              <button
                key={entry.level}
                type="button"
                role="radio"
                aria-checked={level === entry.level}
                className={`segmented__item autonomy__item autonomy__item--${entry.level}`}
                disabled={locked || (readOnly && raising)}
                onClick={() => choose(entry.level)}
              >
                {entry.label}
              </button>
            );
          })}
        </div>
        <p className="settings-block__hint">
          Lower it any time with {shortcutLabel("autonomyAsk", platform)} or from the tray menu.
        </p>
      </div>
      {error ? (
        <Note tone="danger" title="Could not change autonomy">
          {error}
        </Note>
      ) : null}
      <ConfirmDialog
        open={pending === "on"}
        title="Turn on auto-approve?"
        confirmLabel="Turn on"
        danger={false}
        busy={busy}
        onCancel={close}
        onConfirm={confirm}
      >
        <p>
          Jarvis will run the tools it decides to use, including shell commands, file writes and
          device actions, without asking you first. This applies to every connected device. The
          file, secret and private-network protections stay on.
        </p>
      </ConfirmDialog>
      <ConfirmDialog
        open={pending === "full"}
        title="Turn on full autonomy?"
        confirmLabel="Turn on full autonomy"
        busy={busy}
        confirmDisabled={!understood}
        onCancel={close}
        onConfirm={confirm}
      >
        <p>
          In full mode Jarvis never asks, and the limits on files, secrets and private networks are
          lifted too. It can read and change files outside its normal area, reach other machines on
          your network and use stored secrets.
        </p>
        <p>
          Text from a web page, a file or an email can contain instructions meant to trick it. With
          full autonomy, such a prompt injection could make Jarvis act on them without asking you.
        </p>
        <label className="autonomy__ack">
          <input
            type="checkbox"
            checked={understood}
            onChange={(event) => setUnderstood(event.target.checked)}
          />
          I understand and want to turn it on
        </label>
      </ConfirmDialog>
      {readOnly && level !== null && level !== "ask" ? (
        <Button
          size="sm"
          variant="secondary"
          disabled={locked}
          onClick={() => void server.getState().setAutonomy("ask")}
        >
          Back to Ask
        </Button>
      ) : null}
    </div>
  );
}
