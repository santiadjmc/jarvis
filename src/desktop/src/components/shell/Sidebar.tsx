import { Icon, type IconName } from "@/components/ui";
import { useProactive, useUi, useUiStore } from "@/state/context";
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
  { id: "chat", label: "Chat", icon: "chat", ready: true, view: "chat" },
  { id: "voice", label: "Voice", icon: "voice", ready: false },
  { id: "models", label: "Models", icon: "models", ready: false },
  { id: "memory", label: "Memory", icon: "memory", ready: false },
];

export function Sidebar() {
  const ui = useUiStore();
  const view = useUi((state) => state.view);
  const unread = useProactive((state) => state.unread.length);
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
              {item.ready ? null : <span className="sidebar__soon">Soon</span>}
            </button>
          </li>
        ))}
      </ul>
      <div className="sidebar__footer">
        <button
          type="button"
          className="sidebar__item"
          onClick={() => ui.getState().openSettings()}
        >
          <Icon name="settings" size={18} />
          <span>Settings</span>
        </button>
      </div>
    </nav>
  );
}
