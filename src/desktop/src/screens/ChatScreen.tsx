import { useEffect, useState } from "react";
import { ApprovalDialog } from "@/components/chat/ApprovalDialog";
import { Composer } from "@/components/chat/Composer";
import { MessageList } from "@/components/chat/MessageList";
import { SessionsPanel } from "@/components/chat/SessionsPanel";
import { useShortcuts } from "@/components/chat/useShortcuts";
import { useWindowAttention } from "@/components/chat/useWindowAttention";
import { HaloMark } from "@/components/shell/HaloMark";
import { Button, Icon, Spinner } from "@/components/ui";
import { shouldAcknowledge } from "@/lib/proactiveSeen";
import {
  useChat,
  useChatStore,
  useProactive,
  useProactiveStore,
  useSessions,
  useUi,
} from "@/state/context";
import { selectActiveChat } from "@/state/chatStore";

function Empty() {
  return (
    <div className="chat__empty">
      <HaloMark size={56} />
      <h1 className="chat__empty-title">What can I help with?</h1>
      <p className="muted">Ask anything, drop in a file, or paste an image.</p>
    </div>
  );
}

export function ChatScreen() {
  const chat = useChatStore();
  const proactive = useProactiveStore();
  const active = useChat(selectActiveChat);
  const activeId = useChat((state) => state.activeId);
  const title = useSessions(
    (state) => state.items.find((item) => item.sessionId === activeId)?.title,
  );
  const unread = useProactive((state) => state.unread.length);
  const viewIsChat = useUi((state) => state.view === "chat");
  const attentive = useWindowAttention();
  const [bottomVisible, setBottomVisible] = useState(true);
  useShortcuts(true);

  useEffect(() => {
    if (
      shouldAcknowledge({
        activeId,
        chatLoaded: active.loaded && !active.loading,
        windowAttentive: attentive,
        bottomVisible,
        unread,
        viewIsChat,
      })
    ) {
      proactive.getState().reportSeen();
    }
  }, [
    activeId,
    active.loaded,
    active.loading,
    attentive,
    bottomVisible,
    unread,
    viewIsChat,
    proactive,
  ]);

  const empty = active.items.length === 0 && !active.loading;

  return (
    <div className="chat">
      <SessionsPanel />
      <section className="chat__main" aria-label="Conversation">
        <header className="chat__header">
          <h2 className="chat__title">{title ?? "New chat"}</h2>
        </header>
        <div className="chat__body">
          {active.loading && active.items.length === 0 ? (
            <div className="chat__state">
              <Spinner size={20} />
            </div>
          ) : active.error && active.items.length === 0 ? (
            <div className="chat__state" role="alert">
              <Icon name="danger" size={20} />
              <p>{active.error}</p>
              <Button size="sm" onClick={() => void chat.getState().openSession(activeId)}>
                Try again
              </Button>
            </div>
          ) : empty ? (
            <Empty />
          ) : (
            <MessageList onSeen={setBottomVisible} />
          )}
        </div>
        <Composer />
      </section>
      <ApprovalDialog />
    </div>
  );
}
