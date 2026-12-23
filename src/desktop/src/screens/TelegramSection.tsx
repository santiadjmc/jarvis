import { useCallback, useEffect, useState } from "react";
import { Button, Icon, Note, Panel, StatusPill, Switch } from "@/components/ui";
import { liveClient } from "@/lib/link";
import {
  pairingCommand,
  parseTelegramStatus,
  telegramState,
  type TelegramPatch,
  type TelegramStatus,
} from "@/lib/telegram";
import { useConnection, useConnectionStore, useServer } from "@/state/context";
import { describeServerError } from "@/state/serverStore";

export function TelegramSection() {
  const connection = useConnectionStore();
  const connected = useConnection((state) => state.phase === "connected");
  const admin = useServer((state) => state.admin);
  const [status, setStatus] = useState<TelegramStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = useCallback(
    async (action: "get" | "set", value?: TelegramPatch) => {
      const client = liveClient(connection);
      if (!client) return;
      setBusy(true);
      try {
        const reply = await client.request({
          type: "config",
          action,
          key: "telegram",
          ...(value ? { value } : {}),
        });
        const next = parseTelegramStatus(reply.value);
        if (next) {
          setStatus(next);
          setError(null);
        }
      } catch (err) {
        setError(describeServerError(err, "Could not reach the Telegram settings."));
      } finally {
        setBusy(false);
      }
    },
    [connection],
  );

  useEffect(() => {
    if (!connected || admin !== true) return;
    const load = () => void send("get");
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [connected, admin, send]);

  if (admin !== true) return null;

  const state = status ? telegramState(status) : null;
  const update = (patch: TelegramPatch) => void send("set", patch);

  return (
    <Panel
      title="Telegram"
      actions={
        state ? (
          <StatusPill tone={state.tone}>{state.label}</StatusPill>
        ) : (
          <Icon name="bell" size={16} />
        )
      }
    >
      {status && !status.tokenSet ? (
        <Note title="Add a bot token">
          Create a bot with @BotFather, put its token in the server&apos;s .env as
          TELEGRAM_BOT_TOKEN and restart Jarvis.
        </Note>
      ) : null}
      {status && status.tokenSet ? (
        <>
          <Switch
            label="Talk to Jarvis on Telegram"
            description="Text and voice notes from your own chat, approvals as buttons."
            checked={status.enabled}
            disabled={busy}
            onChange={(value) => update({ enabled: value })}
          />
          {status.enabled && status.paired ? (
            <div className="settings-form__actions">
              <span className="settings-block__hint">
                Paired with chat {status.ownerChatId}
                {status.botUsername ? ` through @${status.botUsername}` : ""}.
              </span>
              {status.ownerFromEnv ? null : (
                <Button size="sm" disabled={busy} onClick={() => update({ action: "unpair" })}>
                  Unpair
                </Button>
              )}
            </div>
          ) : null}
          {status.enabled && !status.paired ? (
            <div className="settings-block">
              <p className="settings-block__hint">
                {status.pairingCode
                  ? `Open your bot${status.botUsername ? ` @${status.botUsername}` : ""} in Telegram and send:`
                  : "Generate a code, then send it to your bot in Telegram."}
              </p>
              {status.pairingCode ? (
                <p className="integration__name">
                  <code>{pairingCommand(status.pairingCode)}</code>
                </p>
              ) : null}
              <div className="settings-form__actions">
                <Button size="sm" disabled={busy} onClick={() => update({ action: "pair" })}>
                  New code
                </Button>
              </div>
            </div>
          ) : null}
          <Switch
            label="Voice note replies"
            description={
              status.voiceReady
                ? "When you send a voice note, the answer also comes back as a voice note."
                : "Needs text-to-speech and ffmpeg on the server. Replies stay text until then."
            }
            checked={status.voiceReplies}
            disabled={busy}
            onChange={(value) => update({ voiceReplies: value })}
          />
          <Switch
            label="Send alerts to Telegram"
            description="Awareness alerts also arrive in your chat. Quiet hours still apply."
            checked={status.alerts}
            disabled={busy}
            onChange={(value) => update({ alerts: value })}
          />
        </>
      ) : null}
      {status?.lastError ? (
        <Note tone="danger" title="Telegram problem">
          {status.lastError}
        </Note>
      ) : null}
      {error ? (
        <Note tone="danger" title="Telegram settings">
          {error}
        </Note>
      ) : null}
    </Panel>
  );
}
