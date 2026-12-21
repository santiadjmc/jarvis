import { useEffect, useRef, useState } from "react";
import { Button, Icon } from "@/components/ui";
import { formatArgValue, secondsLeft, toolTitle } from "@/lib/approvals";
import { useChatStore } from "@/state/context";
import type { Approval } from "@/state/chatStore";

const MAX_ARGS = 3;

export function ApprovalCard({ approval, waiting }: { approval: Approval; waiting: number }) {
  const chat = useChatStore();
  const [now, setNow] = useState(() => Date.now());
  const card = useRef<HTMLElement>(null);
  const { callId } = approval;

  useEffect(() => {
    const active = document.activeElement;
    const typing =
      active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
        ? active.value !== ""
        : active instanceof HTMLElement && active.isContentEditable;
    if (!typing) card.current?.focus({ preventScroll: true });
  }, [callId]);

  useEffect(() => {
    const timer = setInterval(() => {
      const at = Date.now();
      setNow(at);
      chat.getState().expireApprovals(at);
    }, 500);
    return () => clearInterval(timer);
  }, [chat]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.isContentEditable || /^(input|textarea|select)$/i.test(target.tagName))
      ) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "a") {
        event.preventDefault();
        chat.getState().respondApproval(callId, "approve");
      } else if (key === "d") {
        event.preventDefault();
        chat.getState().respondApproval(callId, "deny");
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [chat, callId]);

  const left = secondsLeft(approval.expiresAt, now);
  const entries = Object.entries(approval.params);
  return (
    <section
      ref={card}
      tabIndex={-1}
      className="presence-card presence-card--approval"
      aria-label="Approval needed"
    >
      <header className="presence-card__head">
        <Icon name="shield" size={16} />
        <h2 className="presence-card__title">Needs your approval</h2>
      </header>
      <p className="presence-card__lead">
        Jarvis wants to run <strong>{toolTitle(approval.tool)}</strong>.
      </p>
      {entries.length > 0 ? (
        <dl className="presence-args">
          {entries.slice(0, MAX_ARGS).map(([key, value]) => (
            <div key={key} className="presence-args__row">
              <dt>{key}</dt>
              <dd className="mono">{formatArgValue(value)}</dd>
            </div>
          ))}
          {entries.length > MAX_ARGS ? (
            <div className="presence-args__more">+{entries.length - MAX_ARGS} more</div>
          ) : null}
        </dl>
      ) : null}
      <p className="presence-card__hint" role="timer" aria-live="off">
        {left > 0 ? `No answer in ${left}s counts as a denial.` : "Out of time."}
        {waiting > 0 ? ` ${waiting} more waiting.` : ""}
      </p>
      <div className="presence-card__actions">
        <Button variant="secondary" onClick={() => chat.getState().respondApproval(callId, "deny")}>
          Deny <kbd className="kbd">D</kbd>
        </Button>
        <Button
          variant="primary"
          onClick={() => chat.getState().respondApproval(callId, "approve")}
        >
          Approve <kbd className="kbd">A</kbd>
        </Button>
      </div>
    </section>
  );
}
