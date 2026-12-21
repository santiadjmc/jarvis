import { useCallback, useEffect, useState } from "react";
import { Button, Dialog } from "@/components/ui";
import { formatArgValue, secondsLeft, toolTitle } from "@/lib/approvals";
import { useChat, useChatStore } from "@/state/context";
import type { Approval } from "@/state/chatStore";

function ApprovalBody({ approval, waiting }: { approval: Approval; waiting: number }) {
  const chat = useChatStore();
  const [now, setNow] = useState(() => Date.now());
  const { callId } = approval;

  const deny = useCallback(() => {
    chat.getState().respondApproval(callId, "deny");
  }, [chat, callId]);

  const approve = useCallback(() => {
    chat.getState().respondApproval(callId, "approve");
  }, [chat, callId]);

  useEffect(() => {
    const timer = setInterval(() => {
      const at = Date.now();
      setNow(at);
      chat.getState().expireApprovals(at);
    }, 250);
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
        approve();
      } else if (key === "d") {
        event.preventDefault();
        deny();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [approve, deny]);

  const left = secondsLeft(approval.expiresAt, now);
  const entries = Object.entries(approval.params);
  return (
    <Dialog
      open
      title="Approve this action?"
      onClose={deny}
      footer={
        <>
          <Button variant="secondary" onClick={deny}>
            Deny <kbd className="kbd">D</kbd>
          </Button>
          <Button variant="primary" onClick={approve}>
            Approve <kbd className="kbd">A</kbd>
          </Button>
        </>
      }
    >
      <div className="approval">
        <p className="approval__lead">
          Jarvis wants to run <strong className="approval__tool">{toolTitle(approval.tool)}</strong>
          .
        </p>
        {entries.length === 0 ? (
          <p className="muted">It takes no arguments.</p>
        ) : (
          <dl className="approval__args">
            {entries.map(([key, value]) => (
              <div key={key} className="approval__arg">
                <dt>{key}</dt>
                <dd>
                  <pre className="mono">{formatArgValue(value)}</pre>
                </dd>
              </div>
            ))}
          </dl>
        )}
        <p className="approval__timer" role="timer" aria-live="off">
          {left > 0 ? `No answer in ${left}s counts as a denial.` : "Out of time."}
          {waiting > 0 ? ` ${waiting} more waiting.` : ""}
        </p>
        <div
          className="approval__bar"
          style={{ ["--left" as string]: String(Math.min(1, left / 60)) }}
          aria-hidden="true"
        />
      </div>
    </Dialog>
  );
}

export function ApprovalDialog() {
  const approvals = useChat((state) => state.approvals);
  const current = approvals[0];
  if (!current) return null;
  return (
    <ApprovalBody
      key={`${current.requestId}:${current.callId}`}
      approval={current}
      waiting={approvals.length - 1}
    />
  );
}
