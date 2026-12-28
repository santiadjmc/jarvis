import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Button, Icon, Note, Panel, Switch } from "@/components/ui";
import { formatBytes, formatSize } from "@/lib/format";
import { captureChord, displayChord } from "@/lib/hotkey";
import type { Validation } from "@/lib/desktop";
import {
  ENGLISH_VOICES,
  MULTILINGUAL_VOICE_MODEL,
  SPANISH_VOICES,
  type GpuStatus,
  type ModelProgress,
  type SpeakMode,
  type SpeechDevice,
  type VoiceModel,
} from "@/lib/voice";
import {
  useConnection,
  useDesktop,
  useDesktopStore,
  useServer,
  useVoice,
  useVoiceStore,
} from "@/state/context";

const SPEAK_LABELS: Record<SpeakMode, string> = {
  always: "Always",
  voice: "After I speak",
  never: "Never",
};

const SPEAK_HINTS: Record<SpeakMode, string> = {
  always: "Every reply is read aloud, including ones to messages you type.",
  voice: "Replies are read aloud only when you asked by voice.",
  never: "Replies are never read aloud.",
};

function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: Array<{ value: T; label: string; disabled?: boolean }>;
  onChange(value: T): void;
}) {
  return (
    <div className="segmented" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          disabled={option.disabled}
          className="segmented__item"
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function Select({
  label,
  value,
  onChange,
  children,
  disabled,
}: {
  label: string;
  value: string;
  onChange(value: string): void;
  children: React.ReactNode;
  disabled?: boolean;
}) {
  return (
    <select
      className="voice-select"
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
    >
      {children}
    </select>
  );
}

function gpuNote(gpu: GpuStatus, device: SpeechDevice): string | null {
  if (device === "cpu") return "Speaking on the processor.";
  if (gpu.active) return "Speaking on the graphics card.";
  if (gpu.failed) return "GPU speech crashed last time. Pick the device again to retry.";
  if (!gpu.runtimeInstalled) {
    return "Install the GPU speech runtime below to speak on an NVIDIA graphics card.";
  }
  if (gpu.missingSystem.length > 0) {
    return `Missing on this computer: ${gpu.missingSystem.join(", ")}. ${gpu.hint}`;
  }
  return "Ready. Restart Jarvis to move speech to the graphics card.";
}

function SpeechDevicePanel({
  runtime,
  progress,
  device,
}: {
  runtime: VoiceModel;
  progress?: ModelProgress;
  device: SpeechDevice;
}) {
  const voice = useVoiceStore();
  const gpu = useVoice((state) => state.gpu);
  const note = gpuNote(gpu, device);
  const restart =
    device !== "cpu" &&
    !gpu.active &&
    !gpu.failed &&
    gpu.runtimeInstalled &&
    gpu.missingSystem.length === 0;
  return (
    <>
      <div className="voice-grid">
        <span className="switch-row__label">Speech device</span>
        <Select
          label="Speech device"
          value={device}
          onChange={(value) =>
            void voice.getState().update({ speechDevice: value as SpeechDevice })
          }
        >
          <option value="auto">Auto (graphics card when available)</option>
          <option value="gpu">Graphics card (GPU)</option>
          <option value="cpu">Processor (CPU)</option>
        </Select>
      </div>
      {note ? (
        <p className="settings-block__hint" role="status">
          {note}
        </p>
      ) : null}
      <div className="voice-models">
        <ModelRow model={runtime} progress={progress} />
      </div>
      {restart ? (
        <div className="settings-form__actions">
          <Button size="sm" onClick={() => voice.getState().restart()}>
            Restart Jarvis
          </Button>
        </div>
      ) : null}
    </>
  );
}

function ModelRow({
  model,
  selected,
  onSelect,
  progress,
}: {
  model: VoiceModel;
  selected?: boolean;
  onSelect?: () => void;
  progress?: ModelProgress;
}) {
  const voice = useVoiceStore();
  const busy = progress?.state === "downloading" || progress?.state === "unpacking";
  const fraction =
    progress && progress.total > 0 ? Math.min(1, progress.received / progress.total) : 0;
  return (
    <div className="voice-model" data-selected={selected ? "true" : "false"}>
      {onSelect ? (
        <input
          type="radio"
          name={`model-${model.kind}`}
          aria-label={`Use ${model.label}`}
          checked={selected ?? false}
          disabled={!model.installed}
          onChange={onSelect}
        />
      ) : null}
      <div className="voice-model__text">
        <p className="voice-model__name">
          {model.label} <span className="tag">{formatSize(model.sizeBytes)}</span>
          {model.installed ? <span className="tag">Installed</span> : null}
        </p>
        <p className="voice-model__detail">{model.detail}</p>
        {busy ? (
          <div
            className="voice-model__progress"
            role="progressbar"
            aria-label={`Downloading ${model.label}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(fraction * 100)}
          >
            <div
              className="voice-model__progress-fill"
              style={{ transform: `scaleX(${progress?.state === "unpacking" ? 1 : fraction})` }}
            />
          </div>
        ) : null}
        {busy ? (
          <p className="voice-model__detail" role="status">
            {progress?.state === "unpacking"
              ? "Unpacking"
              : `${formatBytes(progress?.received ?? 0)} of ${formatBytes(progress?.total || model.sizeBytes)}`}
          </p>
        ) : null}
        {progress?.state === "failed" ? (
          <p className="voice-model__detail" role="alert">
            {progress.error}
          </p>
        ) : null}
      </div>
      <div className="voice-model__actions">
        {busy ? (
          <Button size="sm" onClick={() => void voice.getState().cancelModel(model.id)}>
            Cancel
          </Button>
        ) : model.installed ? (
          <Button size="sm" onClick={() => void voice.getState().removeModel(model.id)}>
            Remove
          </Button>
        ) : (
          <Button
            size="sm"
            variant="primary"
            icon={<Icon name="download" size={14} />}
            onClick={() => void voice.getState().downloadModel(model.id)}
          >
            Download
          </Button>
        )}
      </div>
    </div>
  );
}

function LanguageVoices({ multilingual }: { multilingual?: VoiceModel }) {
  const voice = useVoiceStore();
  const settings = useVoice((state) => state.settings);
  const installed = multilingual?.installed ?? false;
  const english = settings.localTts === MULTILINGUAL_VOICE_MODEL;
  return (
    <div className="voice-grid">
      <span className="switch-row__label">English voice</span>
      <Select
        label="English voice"
        value={settings.englishVoice}
        disabled={!english}
        onChange={(englishVoice) => void voice.getState().update({ englishVoice })}
      >
        {ENGLISH_VOICES.map((item) => (
          <option key={item.id} value={item.id}>
            {item.label}
          </option>
        ))}
      </Select>
      <span className="switch-row__label">Spanish voice</span>
      <Select
        label="Spanish voice"
        value={settings.spanishVoice}
        disabled={!installed}
        onChange={(spanishVoice) => void voice.getState().update({ spanishVoice })}
      >
        {SPANISH_VOICES.map((item) => (
          <option key={item.id} value={item.id}>
            {item.label}
          </option>
        ))}
      </Select>
      <p className="settings-block__hint">
        {installed
          ? english
            ? "Each reply is spoken in the voice for its language."
            : "Replies in Spanish use the Spanish voice. Pick the multilingual voice above to choose the English one here."
          : "Download the multilingual voice to hear replies in Spanish with a Spanish voice."}
      </p>
    </div>
  );
}

function TalkShortcut() {
  const voice = useVoiceStore();
  const desktop = useDesktopStore();
  const platform = useConnection((state) => state.platform);
  const current = useVoice((state) => state.settings.talkShortcut);
  const summon = useDesktop((state) => state.settings.hotkey);
  const [capturing, setCapturing] = useState(false);
  const [preview, setPreview] = useState("");
  const [candidate, setCandidate] = useState<string | null>(null);
  const [validation, setValidation] = useState<Validation | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const pad = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (capturing) pad.current?.focus();
  }, [capturing]);

  const stop = () => {
    setCapturing(false);
    setPreview("");
    setCandidate(null);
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

  const save = async () => {
    if (!candidate) return;
    const same = validation?.canonical === summon;
    if (same) {
      setProblem("That is already the summon shortcut. Pick a different one.");
      return;
    }
    const ok = await voice.getState().update({ talkShortcut: candidate });
    if (ok) stop();
    else setProblem(voice.getState().error ?? "Could not use that shortcut.");
  };

  const usable =
    candidate !== null &&
    validation !== null &&
    validation.error === null &&
    validation.conflict?.severity !== "blocked";

  return (
    <div className="settings-block">
      <p className="settings-block__title">Dedicated talk shortcut</p>
      <div className="hotkey-row">
        {current ? (
          <span className="hotkey-keys">
            {displayChord(current, platform).map((part, index) => (
              <span key={`${part}-${index}`}>
                {index > 0 ? <span aria-hidden="true">+</span> : null}
                <kbd className="kbd">{part}</kbd>
              </span>
            ))}
          </span>
        ) : (
          <span className="settings-block__hint">Off</span>
        )}
        {capturing ? null : (
          <>
            <Button size="sm" onClick={() => setCapturing(true)}>
              {current ? "Change" : "Set a shortcut"}
            </Button>
            {current ? (
              <Button
                size="sm"
                onClick={() => void voice.getState().update({ talkShortcut: null })}
              >
                Turn off
              </Button>
            ) : null}
          </>
        )}
      </div>
      <p className="settings-block__hint">
        Optional. Hold it to talk, release to send. Works alongside the summon shortcut.
      </p>
      {capturing ? (
        <div className="hotkey-capture">
          <button
            ref={pad}
            type="button"
            className="hotkey-capture__pad"
            aria-label="Press the talk shortcut"
            onKeyDown={onKey}
          >
            {preview === ""
              ? "Press the shortcut, or Esc to cancel"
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
            >
              {validation.conflict.reason}
            </p>
          ) : null}
          {problem ? (
            <p className="hotkey-capture__error" role="alert">
              {problem}
            </p>
          ) : null}
          <div className="settings-form__actions">
            <Button size="sm" variant="primary" disabled={!usable} onClick={() => void save()}>
              Save
            </Button>
            <Button size="sm" onClick={stop}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function MicTest() {
  const voice = useVoiceStore();
  const level = useVoice((state) => state.level);
  const testing = useVoice((state) => state.testing);
  const result = useVoice((state) => state.testResult);
  const partial = useVoice((state) => state.partial);
  const notice = useVoice((state) => state.notice);
  const latency = useVoice((state) => state.lastFinal?.latencyMs);
  const phase = useVoice((state) => state.info?.phase ?? "off");
  const live = phase === "listening" || phase === "off" || phase === "armed";
  return (
    <div className="settings-block">
      <div
        className="voice-meter"
        role="meter"
        aria-label="Microphone level"
        aria-valuemin={0}
        aria-valuemax={1}
        aria-valuenow={Number(level.toFixed(2))}
      >
        <div className="voice-meter__fill" style={{ transform: `scaleX(${live ? level : 0})` }} />
      </div>
      <div className="settings-form__actions">
        <Button
          size="sm"
          icon={<Icon name="voice" size={14} />}
          loading={testing}
          onClick={() => void voice.getState().testListen()}
        >
          Say something
        </Button>
        {testing ? (
          <Button size="sm" onClick={() => voice.getState().cancel()}>
            Cancel
          </Button>
        ) : null}
      </div>
      <div className="voice-test" role="status" aria-live="polite">
        {testing
          ? partial !== ""
            ? partial
            : "Listening. Say a sentence, then stop."
          : result !== null
            ? `Heard: ${result}${latency ? ` (${latency} ms after you stopped)` : ""}`
            : notice && notice.source !== null
              ? notice.message
              : "Press the button and speak to try the microphone and speech to text."}
      </div>
    </div>
  );
}

export function VoiceSection() {
  const voice = useVoiceStore();
  const settings = useVoice((state) => state.settings);
  const info = useVoice((state) => state.info);
  const models = useVoice((state) => state.models);
  const progress = useVoice((state) => state.progress);
  const devices = useVoice((state) => state.devices);
  const error = useVoice((state) => state.error);
  const notice = useVoice((state) => state.notice);
  const caps = useServer((state) => state.voice);
  const features = useConnection((state) => state.connected?.features ?? []);
  const summon = useDesktop((state) => state.settings.hotkey);
  const platform = useConnection((state) => state.platform);
  const [typed, setTyped] = useState<string | null>(null);
  const phrase = typed ?? settings.wakePhrase;
  const [checked, setSupported] = useState<boolean | null>(null);

  useEffect(() => {
    void voice.getState().meter(true);
    void voice.getState().refreshDevices();
    return () => {
      void voice.getState().meter(false);
    };
  }, [voice]);

  const wakeInstalled = models.some((model) => model.kind === "wake" && model.installed);

  useEffect(() => {
    if (!settings.wakeEnabled || !wakeInstalled) return;
    let live = true;
    const timer = setTimeout(() => {
      void voice
        .getState()
        .wakeSupports(phrase)
        .then((result) => {
          if (live) setSupported(result);
        });
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [voice, settings.wakeEnabled, wakeInstalled, phrase]);

  const supported = settings.wakeEnabled && wakeInstalled ? checked : null;
  const stt = caps?.stt;
  const tts = caps?.tts;
  const serverStt = stt?.enabled ? stt.engines : [];
  const serverTts = tts?.enabled ? tts.engines : [];
  const serverReady =
    features.includes("voice") &&
    (serverStt.some((engine) => engine.available) || serverTts.some((engine) => engine.available));
  const sttModels = models.filter((model) => model.kind === "stt");
  const ttsModels = models.filter((model) => model.kind === "tts");
  const wakeModel = models.find((model) => model.kind === "wake");
  const runtimeModel = models.find((model) => model.kind === "runtime");
  const server = settings.location === "server";
  const chosenTts = serverTts.find(
    (engine) => engine.id === (settings.serverTtsEngine ?? tts?.default ?? ""),
  );
  const localVoice = ttsModels.find((model) => model.id === settings.localTts);
  const micProblem = notice && notice.code.startsWith("mic_") ? notice.message : info?.error;

  const savePhrase = () => {
    const clean = phrase.trim();
    setTyped(null);
    if (clean !== "" && clean !== settings.wakePhrase)
      void voice.getState().update({ wakePhrase: clean });
  };

  return (
    <Panel
      title="Voice"
      actions={<span className="tag">{server ? "Server" : "This computer"}</span>}
    >
      {error ? <Note tone="danger">{error}</Note> : null}
      {micProblem ? (
        <Note tone="warning" title="Microphone">
          {micProblem}
        </Note>
      ) : null}

      <div className="settings-block">
        <h3 className="settings-block__title">Where to process your voice</h3>
        <Segmented
          label="Voice processing location"
          value={settings.location}
          options={[
            { value: "local", label: "This computer" },
            { value: "server", label: "Server", disabled: !serverReady },
          ]}
          onChange={(location) => void voice.getState().update({ location })}
        />
        <p className="settings-block__hint">
          {server
            ? "Your speech is sent to your Jarvis server for transcription and replies are spoken from the server's voices. Lighter on this computer."
            : "Speech to text, voices and the wake word run on this computer. Audio never leaves it."}
          {serverReady
            ? ""
            : " The server has no speech engine set up, so only this computer is available."}
        </p>
      </div>

      <div className="settings-block">
        <h3 className="settings-block__title">Wake word</h3>
        <Switch
          label={`Say "${settings.wakePhrase}" to talk`}
          description="Always listening on this computer for the phrase. Nothing is recorded or sent anywhere until it hears it."
          checked={settings.wakeEnabled}
          onChange={(wakeEnabled) => void voice.getState().update({ wakeEnabled })}
        />
        {settings.wakeEnabled ? (
          <>
            {wakeModel && !wakeModel.installed ? (
              <ModelRow model={wakeModel} progress={progress[wakeModel.id]} />
            ) : null}
            <div className="voice-grid">
              <label className="switch-row__label" htmlFor="wake-phrase">
                Phrase
              </label>
              <input
                id="wake-phrase"
                className="field__input voice-select"
                value={phrase}
                onChange={(event) => setTyped(event.target.value)}
                onBlur={savePhrase}
                onKeyDown={(event) => event.key === "Enter" && savePhrase()}
              />
              <label className="switch-row__label" htmlFor="wake-sensitivity">
                Sensitivity
              </label>
              <input
                id="wake-sensitivity"
                className="voice-range"
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={settings.wakeSensitivity}
                onChange={(event) =>
                  void voice.getState().update({ wakeSensitivity: Number(event.target.value) })
                }
              />
            </div>
            <p className="settings-block__hint">
              Higher catches you more often but may trigger by accident.
              {supported === false
                ? " This phrase has sounds the wake word model cannot spell."
                : ""}
            </p>
            {info?.error && info.wakeReady === false ? (
              <Note tone="warning">{info.error}</Note>
            ) : null}
            <div className="settings-form__actions">
              <Button size="sm" onClick={() => void voice.getState().pause(!info?.paused)}>
                {info?.paused ? "Resume listening" : "Pause listening"}
              </Button>
              <span className="settings-block__hint">Also in the tray menu.</span>
            </div>
          </>
        ) : null}
      </div>

      <div className="settings-block">
        <h3 className="settings-block__title">Push to talk</h3>
        <Switch
          label="Hold the summon shortcut to talk"
          description={`Tap ${displayChord(summon, platform).join("+")} to show or hide the overlay. Hold it to speak, release to send.`}
          checked={settings.pttEnabled}
          onChange={(pttEnabled) => void voice.getState().update({ pttEnabled })}
        />
        <TalkShortcut />
      </div>

      <div className="settings-block">
        <h3 className="settings-block__title">Microphone</h3>
        <div className="voice-grid">
          <span className="switch-row__label">Input device</span>
          <Select
            label="Input device"
            value={settings.inputDevice ?? ""}
            onChange={(value) => void voice.getState().update({ inputDevice: value || null })}
          >
            <option value="">System default</option>
            {devices.inputs.map((device) => (
              <option key={device.id} value={device.id}>
                {device.name}
                {device.isDefault ? " (default)" : ""}
              </option>
            ))}
          </Select>
        </div>
        <MicTest />
      </div>

      <div className="settings-block">
        <h3 className="settings-block__title">Speech to text</h3>
        {server ? (
          <div className="voice-grid">
            <span className="switch-row__label">Server engine</span>
            <Select
              label="Server speech to text engine"
              value={settings.serverSttEngine ?? ""}
              onChange={(value) => void voice.getState().update({ serverSttEngine: value || null })}
            >
              <option value="">Server default</option>
              {serverStt.map((engine) => (
                <option key={engine.id} value={engine.id} disabled={!engine.available}>
                  {engine.label} ({engine.kind === "cloud" ? "cloud" : "on the server"})
                  {engine.available ? "" : ` unavailable`}
                </option>
              ))}
            </Select>
          </div>
        ) : (
          <div className="voice-models">
            {sttModels.map((model) => (
              <ModelRow
                key={model.id}
                model={model}
                selected={settings.localStt === model.id}
                onSelect={() => void voice.getState().update({ localStt: model.id })}
                progress={progress[model.id]}
              />
            ))}
            {sttModels.length === 0 ? (
              <p className="settings-block__hint">
                Local models are only available in the desktop app.
              </p>
            ) : null}
          </div>
        )}
      </div>

      <div className="settings-block">
        <h3 className="settings-block__title">Read replies aloud</h3>
        <Segmented
          label="When to speak replies"
          value={settings.speakMode}
          options={(Object.keys(SPEAK_LABELS) as SpeakMode[]).map((value) => ({
            value,
            label: SPEAK_LABELS[value],
          }))}
          onChange={(speakMode) => void voice.getState().update({ speakMode })}
        />
        <p className="settings-block__hint">{SPEAK_HINTS[settings.speakMode]}</p>
        {server ? (
          <div className="voice-grid">
            <span className="switch-row__label">Server engine</span>
            <Select
              label="Server voice engine"
              value={settings.serverTtsEngine ?? ""}
              onChange={(value) =>
                void voice
                  .getState()
                  .update({ serverTtsEngine: value || null, serverTtsVoice: null })
              }
            >
              <option value="">Server default</option>
              {serverTts.map((engine) => (
                <option key={engine.id} value={engine.id} disabled={!engine.available}>
                  {engine.label} ({engine.kind === "cloud" ? "cloud" : "on the server"})
                  {engine.available ? "" : ` unavailable`}
                </option>
              ))}
            </Select>
            <span className="switch-row__label">Voice</span>
            <Select
              label="Server voice"
              value={settings.serverTtsVoice ?? ""}
              onChange={(value) => void voice.getState().update({ serverTtsVoice: value || null })}
              disabled={(chosenTts?.voices.length ?? 0) === 0}
            >
              <option value="">Engine default</option>
              {(chosenTts?.voices ?? []).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                  {item.language ? ` (${item.language})` : ""}
                </option>
              ))}
            </Select>
          </div>
        ) : (
          <>
            <div className="voice-models">
              {ttsModels.map((model) => (
                <ModelRow
                  key={model.id}
                  model={model}
                  selected={settings.localTts === model.id}
                  onSelect={() =>
                    void voice.getState().update({ localTts: model.id, localTtsVoice: 0 })
                  }
                  progress={progress[model.id]}
                />
              ))}
            </div>
            {localVoice && localVoice.voices.length > 0 ? (
              <div className="voice-grid">
                <span className="switch-row__label">Voice</span>
                <Select
                  label="Local voice"
                  value={String(settings.localTtsVoice)}
                  onChange={(value) =>
                    void voice.getState().update({ localTtsVoice: Number(value) })
                  }
                >
                  {localVoice.voices.map((name, index) => (
                    <option key={name} value={index}>
                      {name}
                    </option>
                  ))}
                </Select>
              </div>
            ) : null}
            <LanguageVoices
              multilingual={ttsModels.find((model) => model.id === MULTILINGUAL_VOICE_MODEL)}
            />
            {runtimeModel ? (
              <SpeechDevicePanel
                runtime={runtimeModel}
                progress={progress[runtimeModel.id]}
                device={settings.speechDevice}
              />
            ) : null}
          </>
        )}
        <div className="voice-grid">
          <span className="switch-row__label">Output device</span>
          <Select
            label="Output device"
            value={settings.outputDevice ?? ""}
            onChange={(value) => void voice.getState().update({ outputDevice: value || null })}
          >
            <option value="">System default</option>
            {devices.outputs.map((device) => (
              <option key={device.id} value={device.id}>
                {device.name}
                {device.isDefault ? " (default)" : ""}
              </option>
            ))}
          </Select>
        </div>
        <div className="settings-form__actions">
          <Button size="sm" onClick={() => void voice.getState().playSample()}>
            Play sample
          </Button>
          <Button size="sm" onClick={() => voice.getState().stopSpeaking()}>
            Stop
          </Button>
        </div>
      </div>

      <div className="settings-block">
        <h3 className="settings-block__title">Privacy</h3>
        <Switch
          label="Keep recordings of what I say"
          description="Off by default. When on, each spoken turn is saved as a WAV file in the app data folder on this computer."
          checked={settings.keepRecordings}
          onChange={(keepRecordings) => void voice.getState().update({ keepRecordings })}
        />
        <p className="settings-block__hint">
          The microphone is closed unless the wake word is on or you are holding to talk. The tray
          icon and the title bar show a red dot whenever it is open.
        </p>
      </div>
    </Panel>
  );
}
