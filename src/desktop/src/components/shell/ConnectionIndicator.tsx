import { useConnection } from "@/state/context";
import type { Phase } from "@/state/connectionStore";
import { StatusPill, type PillTone } from "@/components/ui";

const LABELS: Record<Phase, { tone: PillTone; label: string; pulse: boolean }> = {
  booting: { tone: "neutral", label: "Starting", pulse: true },
  "needs-setup": { tone: "neutral", label: "Not connected", pulse: false },
  connecting: { tone: "info", label: "Connecting", pulse: true },
  connected: { tone: "success", label: "Connected", pulse: false },
  reconnecting: { tone: "warning", label: "Reconnecting", pulse: true },
  disconnected: { tone: "neutral", label: "Disconnected", pulse: false },
  failed: { tone: "danger", label: "Offline", pulse: false },
};

export function ConnectionIndicator() {
  const phase = useConnection((state) => state.phase);
  const { tone, label, pulse } = LABELS[phase];
  return (
    <div className="connection-indicator" data-phase={phase} aria-live="polite">
      <StatusPill tone={tone} pulse={pulse}>
        {label}
      </StatusPill>
    </div>
  );
}
