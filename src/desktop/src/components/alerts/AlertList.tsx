import { useNow } from "@/components/presence/useNow";
import { Button, Icon } from "@/components/ui";
import { clockTime, relativeTime } from "@/lib/format";
import type { AlertItem } from "@/state/alertsStore";
import { SNOOZE_MS } from "@/state/alertsStore";
import { useAlerts, useAlertsStore } from "@/state/context";

const LEVEL = ["Log", "Digest", "Notify", "Interrupt"];

export interface AlertListProps {
  interruptsOnly?: boolean;
  compact?: boolean;
  now?: number;
}

function Entry({ alert, now, compact }: { alert: AlertItem; now: number; compact: boolean }) {
  const alerts = useAlertsStore();
  const act = alerts.getState().act;
  const critical = alert.urgency >= 3;
  const expired = alert.state === "expired_unacked";
  return (
    <li
      className="alert-item"
      data-urgency={alert.urgency}
      data-critical={alert.critical ? "true" : undefined}
      data-state={expired ? "expired_unacked" : undefined}
    >
      <Icon name={critical ? "warning" : "bell"} size={compact ? 15 : 18} />
      <div className="alert-item__main">
        <p className="alert-item__title">
          {alert.title}
          {alert.eventCount > 1 ? (
            <span className="alert-item__count" aria-label={`${alert.eventCount} occurrences`}>
              {" "}
              ×{alert.eventCount}
            </span>
          ) : null}
        </p>
        <p className="alert-item__body">{alert.body}</p>
        <p className="alert-item__meta">
          <span className="tag" data-level={LEVEL[alert.urgency]?.toLowerCase()}>
            {LEVEL[alert.urgency] ?? "Alert"}
          </span>{" "}
          {expired ? <span className="tag">Expired, not acknowledged</span> : null}{" "}
          <span title={clockTime(alert.createdAt)}>{relativeTime(alert.createdAt, now)}</span>
        </p>
      </div>
      <div className="alert-item__actions">
        {(alert.suggestions ?? []).map((suggestion) => (
          <Button
            key={suggestion.id}
            size="sm"
            variant="ghost"
            onClick={() => act(alert.id, "ack", undefined, suggestion.id)}
          >
            {suggestion.label}
          </Button>
        ))}
        <Button size="sm" variant="primary" onClick={() => act(alert.id, "ack")}>
          Acknowledge
        </Button>
        <Button size="sm" variant="ghost" onClick={() => act(alert.id, "snooze", SNOOZE_MS)}>
          Snooze 15 min
        </Button>
        {compact ? null : (
          <Button size="sm" variant="ghost" onClick={() => act(alert.id, "dismiss")}>
            Dismiss
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => act(alert.id, "open")}>
          Open
        </Button>
      </div>
    </li>
  );
}

export function AlertList({ interruptsOnly = false, compact = false, now }: AlertListProps) {
  const clock = useNow(30_000);
  const alerts = useAlerts((state) => state.alerts);
  const shown = interruptsOnly ? alerts.filter((alert) => alert.urgency >= 3) : alerts;
  if (shown.length === 0) return null;
  const at = now ?? clock;
  return (
    <section
      className={`alerts${compact ? " alerts--compact" : ""}`}
      aria-label="Alerts"
      role={interruptsOnly ? "alertdialog" : undefined}
      data-interrupt={interruptsOnly ? "true" : undefined}
    >
      <ul className="alerts__list">
        {shown.map((alert) => (
          <Entry key={alert.id} alert={alert} now={at} compact={compact} />
        ))}
      </ul>
    </section>
  );
}
