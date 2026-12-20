import { Icon, type IconName } from "@/components/ui";
import { useUiStore } from "@/state/context";

interface NavItem {
  id: string;
  label: string;
  icon: IconName;
  ready: boolean;
}

const ITEMS: NavItem[] = [
  { id: "home", label: "Home", icon: "home", ready: true },
  { id: "chat", label: "Chat", icon: "chat", ready: false },
  { id: "voice", label: "Voice", icon: "voice", ready: false },
  { id: "models", label: "Models", icon: "models", ready: false },
  { id: "memory", label: "Memory", icon: "memory", ready: false },
];

export function Sidebar() {
  const ui = useUiStore();
  return (
    <nav className="sidebar" aria-label="Main">
      <ul className="sidebar__list">
        {ITEMS.map((item) => (
          <li key={item.id}>
            <button
              type="button"
              className="sidebar__item"
              aria-current={item.ready ? "page" : undefined}
              disabled={!item.ready}
              title={item.ready ? undefined : "Coming soon"}
            >
              <Icon name={item.icon} size={18} />
              <span>{item.label}</span>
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
