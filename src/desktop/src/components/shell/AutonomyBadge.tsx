import { autonomyLabel, autonomyShort } from "@/lib/autonomy";
import { useServer, useServerStore } from "@/state/context";

export interface AutonomyBadgeProps {
  compact?: boolean;
  lowerable?: boolean;
}

export function AutonomyBadge({ compact = false, lowerable = false }: AutonomyBadgeProps) {
  const server = useServerStore();
  const level = useServer((state) => state.autonomy);
  if (level === null) return null;
  const text = compact ? autonomyShort(level) : autonomyLabel(level);
  const label = `Autonomy: ${autonomyLabel(level)}`;
  if (lowerable && level !== "ask") {
    return (
      <button
        type="button"
        className="autonomy-badge autonomy-badge--button"
        data-level={level}
        aria-label={`${label}. Go back to Ask`}
        title="Go back to Ask"
        onClick={() => void server.getState().lowerAutonomy()}
      >
        <span className="autonomy-badge__dot" aria-hidden="true" />
        {text}
      </button>
    );
  }
  return (
    <span className="autonomy-badge" data-level={level} role="status" aria-label={label}>
      <span className="autonomy-badge__dot" aria-hidden="true" />
      {text}
    </span>
  );
}
