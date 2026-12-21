import { useEffect } from "react";
import { matchShortcut } from "@/lib/shortcuts";
import { useChatStore, useConnection, useSessionsStore, useUiStore } from "@/state/context";

export function useShortcuts(enabled: boolean) {
  const chat = useChatStore();
  const sessions = useSessionsStore();
  const ui = useUiStore();
  const platform = useConnection((state) => state.platform);

  useEffect(() => {
    if (!enabled) return;
    const onKey = (event: KeyboardEvent) => {
      const shortcut = matchShortcut(event, platform);
      if (!shortcut) return;
      switch (shortcut) {
        case "newChat":
          event.preventDefault();
          chat.getState().newChat();
          ui.getState().focusComposer();
          break;
        case "search":
          event.preventDefault();
          ui.getState().focusSearch();
          break;
        case "stop":
          if (document.querySelector('[role="dialog"]')) return;
          if (chat.getState().stopActive()) event.preventDefault();
          break;
        case "deleteChat": {
          event.preventDefault();
          const id = chat.getState().activeId;
          if (sessions.getState().items.some((item) => item.sessionId === id)) {
            ui.getState().askDelete(id);
          }
          break;
        }
        default:
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled, platform, chat, sessions, ui]);
}
