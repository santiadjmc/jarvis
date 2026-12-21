import { PROACTIVE_SESSION_ID } from "@/state/sessionsStore";

export interface SeenContext {
  activeId: string;
  chatLoaded: boolean;
  windowAttentive: boolean;
  bottomVisible: boolean;
  unread: number;
  viewIsChat: boolean;
}

export function shouldAcknowledge(context: SeenContext): boolean {
  return (
    context.unread > 0 &&
    context.viewIsChat &&
    context.activeId === PROACTIVE_SESSION_ID &&
    context.chatLoaded &&
    context.windowAttentive &&
    context.bottomVisible
  );
}
