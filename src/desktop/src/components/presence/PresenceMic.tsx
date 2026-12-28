import { Icon } from "@/components/ui";
import { useVoice, useVoiceStore } from "@/state/context";

type MicState = "idle" | "listening" | "thinking" | "speaking" | "followup";

const LABELS: Record<MicState, string> = {
  idle: "Tap to talk",
  listening: "Listening, tap to send",
  thinking: "Thinking, tap to cancel",
  speaking: "Speaking, tap to stop",
  followup: "Listening for a follow-up…",
};

function micState(phase: string): MicState {
  if (phase === "listening") return "listening";
  if (phase === "transcribing") return "thinking";
  if (phase === "speaking") return "speaking";
  if (phase === "followUp") return "followup";
  return "idle";
}

export function PresenceMic() {
  const voice = useVoiceStore();
  const phase = useVoice((state) => state.info?.phase ?? "off");
  const wakeEnabled = useVoice((state) => state.settings.wakeEnabled);
  const paused = useVoice((state) => state.info?.paused ?? false);
  const state = micState(phase);
  const hint =
    state === "idle" && wakeEnabled && !paused ? "Say the wake word or tap to talk" : LABELS[state];
  return (
    <button
      type="button"
      className="presence-mic"
      data-state={state}
      aria-label={LABELS[state]}
      aria-pressed={state === "listening" || state === "followup"}
      title={hint}
      onClick={() => voice.getState().tapMic()}
    >
      <Icon name="voice" size={18} />
      <span className="presence-mic__label">{state}</span>
    </button>
  );
}
