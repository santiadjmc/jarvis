import { Button, Icon } from "@/components/ui";
import { clockTime } from "@/lib/format";
import { useAlerts, useAlertsStore } from "@/state/context";

function Group({ title, items }: { title: string; items: { id: string; title: string }[] }) {
  if (items.length === 0) return null;
  return (
    <div className="digest__group">
      <p className="digest__label">{title}</p>
      <ul className="digest__list">
        {items.map((item) => (
          <li key={item.id}>{item.title}</li>
        ))}
      </ul>
    </div>
  );
}

export function DigestPanel() {
  const alerts = useAlertsStore();
  const digest = useAlerts((state) => state.digest);
  const pending = useAlerts((state) => state.digestPending);
  return (
    <section className="presence-card" aria-label="Digest">
      <header className="presence-card__head">
        <Icon name="bell" size={16} />
        <h2 className="presence-card__title">Digest</h2>
        <Button
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={() => alerts.getState().requestDigest()}
        >
          {pending ? "Preparing…" : "Digest now"}
        </Button>
      </header>
      {digest ? (
        <div className="digest">
          <p className="presence-note">{digest.summary ?? digest.text}</p>
          <Group title="Held overnight" items={digest.held} />
          <Group title="Expired without acknowledgement" items={digest.expiredUnacked} />
          <Group title="Low priority" items={digest.lowPriority} />
          <Group
            title="Failing watchers"
            items={digest.watchers.failing.map((w) => ({ id: w.name, title: w.name }))}
          />
          <Group
            title="Suggestions"
            items={digest.suggestions.map((s) => ({
              id: `${s.alertId}:${s.suggestionId}`,
              title: `${s.label} (${s.alertTitle})`,
            }))}
          />
          <p className="muted">{clockTime(digest.generatedAt)}</p>
        </div>
      ) : (
        <p className="presence-card__empty">No digest yet.</p>
      )}
    </section>
  );
}
