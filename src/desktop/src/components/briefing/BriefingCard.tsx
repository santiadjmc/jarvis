import { Button, Icon } from "@/components/ui";
import { clockTime } from "@/lib/format";
import { SNOOZE_CHOICES } from "@/state/briefingStore";
import { useBriefing, useBriefingStore } from "@/state/context";

export function BriefingCard({ compact = false }: { compact?: boolean }) {
  const briefing = useBriefingStore();
  const card = useBriefing((state) => state.card);
  if (!card) return null;
  const icon = card.kind === "evening" ? "moon" : "sunrise";
  return (
    <section
      className={`briefing${compact ? " briefing--compact" : ""}`}
      aria-label={card.title}
      data-kind={card.kind}
    >
      <header className="briefing__head">
        <Icon name={icon} size={compact ? 15 : 18} />
        <h2 className="briefing__title">{card.title}</h2>
        <span className="briefing__time">{clockTime(card.createdAt)}</span>
      </header>
      <p className="briefing__headline">{card.headline}</p>
      {compact
        ? null
        : card.sections.map((section) => (
            <div key={section.id} className="briefing__section">
              <h3 className="briefing__label">{section.title}</h3>
              <ul className="briefing__list">
                {section.items.map((item, index) => (
                  <li
                    key={`${section.id}-${index}`}
                    className="briefing__item"
                    data-tone={item.tone}
                  >
                    <span className="briefing__text">{item.text}</span>
                    {item.detail ? <span className="briefing__detail">{item.detail}</span> : null}
                  </li>
                ))}
              </ul>
            </div>
          ))}
      <footer className="briefing__actions">
        {SNOOZE_CHOICES.map((minutes) => (
          <Button
            key={minutes}
            size="sm"
            variant="ghost"
            onClick={() => briefing.getState().snooze(minutes)}
          >
            {minutes < 60 ? `Snooze ${minutes} min` : "Snooze 1 hour"}
          </Button>
        ))}
        <Button size="sm" variant="secondary" onClick={() => briefing.getState().dismiss()}>
          Dismiss
        </Button>
      </footer>
    </section>
  );
}
