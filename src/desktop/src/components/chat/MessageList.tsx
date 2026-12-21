import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Button, Icon, Spinner } from "@/components/ui";
import { resolveReducedMotion } from "@/lib/platform";
import { nearTop, nextPin } from "@/lib/scroll";
import { useChat, useChatStore, useUi } from "@/state/context";
import { selectActiveChat } from "@/state/chatStore";
import { isActive } from "@/state/chatModel";
import { ImageViewer } from "./ImageViewer";
import { AssistantMessage, UserMessage } from "./MessageView";

export interface MessageListProps {
  onSeen?(pinned: boolean): void;
}

export function MessageList({ onSeen }: MessageListProps) {
  const chat = useChatStore();
  const active = useChat(selectActiveChat);
  const activeId = useChat((state) => state.activeId);
  const motion = useUi((state) => state.motion);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const userScrolling = useRef(false);
  const previous = useRef<{ key: string | null; count: number; height: number; id: string }>({
    key: null,
    count: 0,
    height: 0,
    id: "",
  });
  const [showJump, setShowJump] = useState(false);
  const [viewer, setViewer] = useState<string | null>(null);
  const { items } = active;

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => 140,
    overscan: 6,
    getItemKey: (index) => items[index]?.key ?? index,
    useAnimationFrameWithResizeObserver: true,
  });

  const [measured, setMeasured] = useState(false);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const sync = () => setMeasured(el.clientHeight > 0);
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const systemReduced =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const reducedMotion = resolveReducedMotion(motion, systemReduced);

  const scrollToEnd = useCallback(
    (smooth: boolean) => {
      const el = scroller.current;
      if (!el) return;
      if (typeof el.scrollTo === "function") {
        el.scrollTo({
          top: el.scrollHeight,
          behavior: smooth && !reducedMotion ? "smooth" : "auto",
        });
      } else {
        el.scrollTop = el.scrollHeight;
      }
    },
    [reducedMotion],
  );

  const onScroll = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const metrics = {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    };
    const next = nextPin({ pinned: pinned.current }, metrics, userScrolling.current);
    if (next.pinned !== pinned.current) {
      pinned.current = next.pinned;
      setShowJump(!next.pinned);
    }
    onSeen?.(pinned.current);
    if (nearTop(metrics) && active.nextCursor && !active.loadingOlder && !active.loading) {
      void chat.getState().loadOlder();
    }
  }, [active.nextCursor, active.loadingOlder, active.loading, chat, onSeen]);

  const markUser = useCallback(() => {
    userScrolling.current = true;
  }, []);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const release = () => {
      userScrolling.current = false;
    };
    const timer = { id: 0 };
    const hold = () => {
      userScrolling.current = true;
      window.clearTimeout(timer.id);
      timer.id = window.setTimeout(release, 160);
    };
    el.addEventListener("wheel", hold, { passive: true });
    el.addEventListener("touchmove", hold, { passive: true });
    el.addEventListener("keydown", hold);
    el.addEventListener("pointerdown", markUser);
    el.addEventListener("pointerup", release);
    return () => {
      window.clearTimeout(timer.id);
      el.removeEventListener("wheel", hold);
      el.removeEventListener("touchmove", hold);
      el.removeEventListener("keydown", hold);
      el.removeEventListener("pointerdown", markUser);
      el.removeEventListener("pointerup", release);
    };
  }, [markUser]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const last = items[items.length - 1];
    const before = previous.current;
    const switched = before.id !== activeId;
    if (switched) {
      pinned.current = true;
      setShowJump(false);
      el.scrollTop = el.scrollHeight;
    } else if (
      before.key !== null &&
      items[0]?.key !== before.key &&
      items.length > before.count &&
      !pinned.current
    ) {
      const grown = el.scrollHeight - before.height;
      if (grown > 0) el.scrollTop += grown;
    } else if (pinned.current) {
      const appended = last?.key !== before.key;
      scrollToEnd(appended && !switched);
    }
    previous.current = {
      key: items[0]?.key ?? null,
      count: items.length,
      height: el.scrollHeight,
      id: activeId,
    };
  }, [items, activeId, scrollToEnd]);

  const total = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !pinned.current) return;
    el.scrollTop = el.scrollHeight;
    previous.current = { ...previous.current, height: el.scrollHeight };
  }, [total]);

  const running = items.some((item) => item.kind === "assistant" && isActive(item.status));

  const render = (index: number) => {
    const item = items[index];
    return item.kind === "user" ? (
      <UserMessage item={item} onOpenImage={setViewer} />
    ) : (
      <AssistantMessage item={item} onOpenImage={setViewer} />
    );
  };

  return (
    <div className="messages">
      <div
        ref={scroller}
        className="messages__scroll"
        onScroll={onScroll}
        data-testid="message-scroll"
        role="log"
        aria-live="polite"
        aria-busy={running}
        tabIndex={0}
      >
        {active.loadingOlder ? (
          <div className="messages__older">
            <Spinner size={14} />
            <span>Loading earlier messages</span>
          </div>
        ) : null}
        {measured ? (
          <div className="messages__space" style={{ height: total }}>
            {virtualizer.getVirtualItems().map((row) => (
              <div
                key={row.key}
                ref={virtualizer.measureElement}
                data-index={row.index}
                className="messages__row"
                style={{ transform: `translateY(${row.start}px)` }}
              >
                {render(row.index)}
              </div>
            ))}
          </div>
        ) : (
          <div className="messages__flow">
            {items.map((item, index) => (
              <div key={item.key} className="messages__row messages__row--flow">
                {render(index)}
              </div>
            ))}
          </div>
        )}
      </div>
      {showJump ? (
        <Button
          className="messages__jump"
          size="sm"
          icon={<Icon name="arrowDown" size={14} />}
          onClick={() => {
            pinned.current = true;
            setShowJump(false);
            scrollToEnd(true);
            onSeen?.(true);
          }}
        >
          Jump to latest
        </Button>
      ) : null}
      <ImageViewer url={viewer} onClose={() => setViewer(null)} />
    </div>
  );
}
