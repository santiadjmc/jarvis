import { Icon } from "@/components/ui";
import { useUiStore, useWidgets } from "@/state/context";
import { WidgetTile } from "./WidgetPanels";

export function WidgetStrip({ className }: { className?: string }) {
  const ui = useUiStore();
  const strip = useWidgets((state) => state.settings.strip);
  const items = useWidgets((state) => state.settings.items);
  if (!strip || items.length === 0) return null;
  return (
    <div className={["wg-strip", className].filter(Boolean).join(" ")} aria-label="Widgets">
      {items.map((kind) => (
        <WidgetTile key={kind} kind={kind} />
      ))}
      <button
        type="button"
        className="wg-strip__edit"
        aria-label="Customize widgets"
        title="Customize widgets"
        onClick={() => ui.getState().openSettings()}
      >
        <Icon name="settings" size={14} />
      </button>
    </div>
  );
}
