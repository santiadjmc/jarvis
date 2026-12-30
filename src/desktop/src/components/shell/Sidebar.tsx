import { Icon, type IconName } from "@/components/ui";
import { useProactive, useSubagents, useUi, useUiStore } from "@/state/context";
import { isActive } from "@/state/subagentsStore";
import type { View } from "@/state/uiStore";

interface NavItem {
  id: string;
  label: string;
  icon: IconName;
  ready: boolean;
  view?: View;
}

const ITEMS: NavItem[] = [
  { id: "home", label: "Home", icon: "home", ready: true, view: "home" },
  { id: "presence", label: "Presence", icon: "sparkles", ready: true, view: "presence" },
  { id: "chat", label: "Chat", icon: "chat", ready: true, view: "chat" },
  { id: "subagents", label: "Subagents", icon: "bot", ready: true, view: "subagents" },
  { id: "models", label: "Models", icon: "models", ready: true, view: "models" },
  { id: "memory", label: "Memory", icon: "memory", ready: true, view: "memory" },
  { id: "control", label: "Control", icon: "shield", ready: true, view: "control" },
];

export function Sidebar() {
  const ui = useUiStore();
  const view = useUi((state) => state.view);
  const unread = useProactive((state) => state.unread.length);
  const running = useSubagents(
    (state) => Object.values(state.runs).filter((run) => isActive(run.status)).length,
  );
  return (
    <nav className="sidebar" aria-label="Main">
      <ul className="sidebar__list">
        {ITEMS.map((item) => (
          <li key={item.id}>
            <button
              type="button"
              className="sidebar__item"
              aria-current={item.view === view ? "page" : undefined}
              disabled={!item.ready}
              title={item.ready ? undefined : "Coming soon"}
              onClick={item.view ? () => ui.getState().setView(item.view!) : undefined}
            >
              <Icon name={item.icon} size={18} />
              <span>{item.label}</span>
              {item.id === "chat" && unread > 0 ? (
                <span className="badge sidebar__badge" aria-label={`${unread} unread from Jarvis`}>
                  {unread}
                </span>
              ) : null}
              {item.id === "subagents" && running > 0 ? (
                <span className="badge sidebar__badge" aria-label={`${running} subagents running`}>
                  {running}
                </span>
              ) : null}
              {item.ready ? null : <span className="sidebar__soon">Soon</span>}
            </button>
          </li>
        ))}
      </ul>
      <div className="sidebar__footer">
        <button
          type="button"
          className="sidebar__item"
          aria-current={view === "settings" ? "page" : undefined}
          onClick={() => ui.getState().openSettings()}
        >
          <Icon name="settings" size={18} />
          <span>Settings</span>
        </button>
      </div>
    </nav>
  );
}
