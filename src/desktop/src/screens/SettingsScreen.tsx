import { useState, type FormEvent } from "react";
import {
  Button,
  ConfirmDialog,
  Icon,
  Input,
  Note,
  Panel,
  ScreenHeader,
  StatusPill,
  Switch,
} from "@/components/ui";
import { DesktopSection } from "@/screens/DesktopSection";
import { checkServerAddress } from "@/lib/address";
import { hostLabel } from "@/lib/format";
import { createNotifier } from "@/lib/notify";
import {
  MOTION_PREFERENCES,
  PERFORMANCE_MODES,
  CORE_INTENSITIES,
  resolvePerformance,
  type CoreIntensity,
  type MotionPreference,
  type PerformanceMode,
} from "@/lib/platform";
import {
  useConnection,
  useConnectionStore,
  useServer,
  useServerStore,
  useUi,
  useUiStore,
} from "@/state/context";

const PERFORMANCE_LABELS: Record<PerformanceMode, string> = {
  auto: "Auto",
  full: "Full",
  lite: "Lite",
  off: "Off",
};

const INTENSITY_LABELS: Record<CoreIntensity, string> = {
  full: "Full",
  reduced: "Reduced",
  off: "Off",
};

const MOTION_LABELS: Record<MotionPreference, string> = {
  system: "Follow system",
  reduced: "Reduced",
  full: "Full",
};

function ConnectionSection() {
  const connection = useConnectionStore();
  const ui = useUiStore();
  const url = useConnection((state) => state.url);
  const phase = useConnection((state) => state.phase);
  const hasKey = useConnection((state) => state.hasStoredKey);
  const insecure = useUi((state) => state.insecureLan);
  const [address, setAddress] = useState(url ?? "");
  const [key, setKey] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const check = address.trim() === "" ? null : checkServerAddress(address, insecure);
  const busy = phase === "connecting";

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const result = checkServerAddress(address, insecure);
    if (result.error || !result.url) {
      setProblem(result.error);
      return;
    }
    const sameServer = result.url === url || address.trim() === url;
    if (key.trim() === "") {
      if (!sameServer) {
        setProblem("Enter the API key for the new server.");
        return;
      }
      setProblem(null);
      void connection.getState().reconnect();
      return;
    }
    setProblem(null);
    void connection.getState().connectWith(result.url, key.trim());
    setKey("");
  };

  return (
    <Panel
      title="Connection"
      actions={
        <StatusPill tone={phase === "connected" ? "success" : "neutral"}>
          {phase === "connected" ? "Connected" : "Not connected"}
        </StatusPill>
      }
    >
      <form className="settings-form" onSubmit={submit} noValidate>
        <Input
          label="Server address"
          value={address}
          onChange={(event) => {
            setAddress(event.target.value);
            setProblem(null);
          }}
          placeholder="https://jarvis.example.com"
          error={problem ?? check?.error ?? null}
          hint={check?.warning ?? "The port is usually 3000."}
          inputMode="url"
          disabled={busy}
        />
        <Switch
          label="Allow insecure LAN"
          description="Lets you use plain http:// and ws:// addresses on a network you trust. Local addresses on this computer always work."
          checked={insecure}
          onChange={(value) => ui.getState().setInsecureLan(value)}
        />
        <Input
          label="API key"
          value={key}
          onChange={(event) => setKey(event.target.value)}
          placeholder={hasKey ? "Saved in your keychain. Type to replace it." : "Paste your key"}
          secret
          disabled={busy}
          hint="Keys are stored in your system keychain and never shown here."
        />
        <div className="settings-form__actions">
          <Button type="submit" variant="primary" loading={busy}>
            {key.trim() === "" ? "Reconnect" : "Save and reconnect"}
          </Button>
          <Button
            variant="secondary"
            disabled={phase === "disconnected"}
            onClick={() => void connection.getState().disconnect()}
          >
            Disconnect
          </Button>
          <Button variant="danger" onClick={() => void connection.getState().forget()}>
            Forget this server
          </Button>
        </div>
      </form>
    </Panel>
  );
}

function AppearanceSection() {
  const ui = useUiStore();
  const performance = useUi((state) => state.performance);
  const motion = useUi((state) => state.motion);
  const intensity = useUi((state) => state.coreIntensity);
  const showFrameRate = useUi((state) => state.showFrameRate);
  const platform = useConnection((state) => state.platform);
  const resolved = resolvePerformance(performance, platform);
  return (
    <Panel title="Appearance">
      <div className="settings-block">
        <h3 className="settings-block__title">Visual effects</h3>
        <div className="segmented" role="radiogroup" aria-label="Performance mode">
          {PERFORMANCE_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={performance === mode}
              className="segmented__item"
              onClick={() => ui.getState().setPerformance(mode)}
            >
              {PERFORMANCE_LABELS[mode]}
            </button>
          ))}
        </div>
        <p className="settings-block__hint">
          Auto currently uses {resolved}. Lite and Off turn down blur and glow on slower graphics.
        </p>
      </div>
      <div className="settings-block">
        <h3 className="settings-block__title">Motion</h3>
        <div className="segmented" role="radiogroup" aria-label="Motion">
          {MOTION_PREFERENCES.map((preference) => (
            <button
              key={preference}
              type="button"
              role="radio"
              aria-checked={motion === preference}
              className="segmented__item"
              onClick={() => ui.getState().setMotion(preference)}
            >
              {MOTION_LABELS[preference]}
            </button>
          ))}
        </div>
      </div>
      <div className="settings-block">
        <h3 className="settings-block__title">Core animation</h3>
        <div className="segmented" role="radiogroup" aria-label="Core animation">
          {CORE_INTENSITIES.map((value) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={intensity === value}
              className="segmented__item"
              onClick={() => ui.getState().setCoreIntensity(value)}
            >
              {INTENSITY_LABELS[value]}
            </button>
          ))}
        </div>
        <p className="settings-block__hint">
          How much the Presence core moves. Reduced slows it down and drops the particles, Off shows
          a still core. Reduced motion in your system or above, or visual effects set to Off, always
          show a still core.
        </p>
        <Switch
          label="Show frame rate on Presence"
          checked={showFrameRate}
          onChange={(value) => ui.getState().setShowFrameRate(value)}
        />
      </div>
    </Panel>
  );
}

function NotificationsSection() {
  const ui = useUiStore();
  const enabled = useUi((state) => state.notifications);
  const [result, setResult] = useState<string | null>(null);
  const test = async () => {
    const sent = await createNotifier().send("Jarvis", "Notifications are working.");
    setResult(
      sent ? "Sent. Look for it in your system notifications." : "Your system did not allow it.",
    );
  };
  return (
    <Panel title="Notifications">
      <Switch
        label="Notify me about proactive messages"
        description="When Jarvis writes to you while this window is in the background, show a system notification."
        checked={enabled}
        onChange={(value) => ui.getState().setNotifications(value)}
      />
      <div className="settings-form__actions">
        <Button size="sm" icon={<Icon name="bell" size={14} />} onClick={() => void test()}>
          Send a test notification
        </Button>
        {result ? <span className="settings-block__hint">{result}</span> : null}
      </div>
    </Panel>
  );
}

function SafetySection() {
  const server = useServerStore();
  const connected = useConnection((state) => state.phase === "connected");
  const autoApprove = useServer((state) => state.autoApprove);
  const busy = useServer((state) => state.autoApproveBusy);
  const error = useServer((state) => state.autoApproveError);
  const [confirming, setConfirming] = useState(false);
  const known = autoApprove !== null;
  const on = autoApprove === true;

  const change = (value: boolean) => {
    if (value) setConfirming(true);
    else void server.getState().setAutoApprove(false);
  };

  return (
    <Panel title="Safety">
      <Switch
        label="Full autonomous mode"
        tone="danger"
        checked={on}
        disabled={!connected || !known || busy}
        onChange={change}
        description={
          !connected
            ? "Connect to change this setting."
            : !known
              ? "This key cannot read or change the setting. It needs the admin key."
              : on
                ? "Jarvis runs every tool automatically. Nothing asks for approval."
                : "Jarvis asks before risky actions like shell commands and file writes."
        }
      />
      {error ? (
        <Note tone="danger" title="Could not change autonomy">
          {error}
        </Note>
      ) : null}
      <ConfirmDialog
        open={confirming}
        title="Enable full autonomous mode?"
        confirmLabel="Enable"
        busy={busy}
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          void server
            .getState()
            .setAutoApprove(true)
            .then(() => setConfirming(false));
        }}
      >
        <p>
          Jarvis will run every tool it decides to use, including shell commands, file writes and
          deletes, and device actions, without asking you first. This applies to every connected
          device. Only turn it on if you trust it completely.
        </p>
      </ConfirmDialog>
    </Panel>
  );
}

function IntegrationsSection() {
  const server = useServerStore();
  const connected = useConnection((state) => state.phase === "connected");
  const google = useServer((state) => state.google);
  const busy = useServer((state) => state.googleBusy);
  const error = useServer((state) => state.googleError);
  return (
    <Panel title="Integrations">
      <div className="integration">
        <div className="integration__text">
          <p className="integration__name">Google account</p>
          <p className="settings-block__hint">
            Connect Gmail, Calendar and Drive. The sign-in opens in your browser.
          </p>
          <p className="integration__status" data-state={String(google)}>
            {google === null
              ? "Status shows here after you connect."
              : google
                ? "Connected"
                : "Not connected"}
          </p>
        </div>
        <Button
          icon={<Icon name="external" size={14} />}
          disabled={!connected}
          loading={busy}
          onClick={() => void server.getState().connectGoogle()}
        >
          {google ? "Reconnect" : "Connect"}
        </Button>
      </div>
      {error ? (
        <Note tone="danger" title="Google connect failed">
          {error}
        </Note>
      ) : null}
    </Panel>
  );
}

function VoiceSection() {
  const caps = useServer((state) => state.voice);
  const features = useConnection((state) => state.connected?.features ?? []);
  const offered = features.includes("voice");
  const tts = caps?.tts;
  const stt = caps?.stt;
  const ttsReady = Boolean(tts?.enabled && tts.engines.some((engine) => engine.available));
  const sttReady = Boolean(stt?.enabled && stt.engines.some((engine) => engine.available));
  return (
    <Panel title="Voice" actions={<span className="tag">Preview</span>}>
      <div className="settings-block">
        <h3 className="settings-block__title">Server voice</h3>
        {!offered ? (
          <p className="settings-block__hint">
            This server has no speech engine set up, so voice is off.
          </p>
        ) : (
          <ul className="voice-engines">
            <li>
              <Icon name={ttsReady ? "success" : "info"} size={15} />
              <span>
                Read replies aloud:{" "}
                {ttsReady
                  ? `ready (${tts?.engines.find((engine) => engine.available)?.label})`
                  : "no speech engine is available"}
              </span>
            </li>
            <li>
              <Icon name={sttReady ? "success" : "info"} size={15} />
              <span>
                Speech to text on the server:{" "}
                {sttReady
                  ? `ready (${stt?.engines.find((engine) => engine.available)?.label})`
                  : "not available"}
              </span>
            </li>
          </ul>
        )}
        {ttsReady ? (
          <p className="settings-block__hint">
            Use the speaker button under a reply in the chat to hear it.
          </p>
        ) : null}
      </div>
      <div className="settings-block">
        <h3 className="settings-block__title">Where to process your voice</h3>
        <div
          className="segmented segmented--disabled"
          role="radiogroup"
          aria-label="Voice processing location"
        >
          <button
            type="button"
            role="radio"
            aria-checked="true"
            disabled
            className="segmented__item"
          >
            This computer
          </button>
          <button
            type="button"
            role="radio"
            aria-checked="false"
            disabled
            className="segmented__item"
          >
            Server
          </button>
        </div>
        <p className="settings-block__hint">
          Coming soon. Talking to Jarvis from this app, with the wake word, push to talk and the
          choice of processing on this computer or offloading to the server, is not built yet.
        </p>
      </div>
    </Panel>
  );
}

export function SettingsScreen() {
  const appVersion = useConnection((state) => state.appVersion);
  const url = useConnection((state) => state.url);
  return (
    <div className="screen">
      <ScreenHeader
        title="Settings"
        subtitle={url ? `Server: ${hostLabel(url)}` : "Connection, appearance and safety"}
      />
      <div className="screen__column">
        <ConnectionSection />
        <AppearanceSection />
        <NotificationsSection />
        <DesktopSection />
        <SafetySection />
        <IntegrationsSection />
        <VoiceSection />
        {appVersion ? <p className="screen__footnote">Jarvis desktop {appVersion}</p> : null}
      </div>
    </div>
  );
}
