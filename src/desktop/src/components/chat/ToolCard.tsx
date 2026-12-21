import { useState } from "react";
import { Icon, Spinner } from "@/components/ui";
import { toolTitle } from "@/lib/approvals";
import { previewResult, summariseArgs, type ToolStatus, type ToolView } from "@/state/chatModel";
import { AuthImage } from "./AuthImage";

const LABEL: Record<ToolStatus, string> = {
  "awaiting-approval": "Waiting for your approval",
  running: "Running",
  success: "Done",
  error: "Failed",
  denied: "Denied",
  expired: "Timed out",
};

export interface ToolCardProps {
  view: ToolView;
  onOpenImage?(url: string): void;
}

export function ToolCard({ view, onOpenImage }: ToolCardProps) {
  const [open, setOpen] = useState(false);
  const args = summariseArgs(view.params);
  const preview = view.imageRef ? "" : previewResult(view);
  const busy = view.status === "running" || view.status === "awaiting-approval";
  return (
    <div className={`tool tool--${view.status}`} data-testid="tool-card">
      <button
        type="button"
        className="tool__head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="tool__icon">
          {busy ? <Spinner size={13} /> : <Icon name="tool" size={14} />}
        </span>
        <span className="tool__name">{toolTitle(view.tool)}</span>
        {args ? <span className="tool__args">{args}</span> : null}
        <span className="tool__status">{LABEL[view.status]}</span>
        <Icon name={open ? "chevronDown" : "chevronRight"} size={14} />
      </button>
      {view.imageRef ? (
        <AuthImage
          reference={view.imageRef}
          mime={view.imageMime}
          alt={`Screenshot from ${toolTitle(view.tool)}`}
          className="tool__shot"
          onOpen={onOpenImage}
        />
      ) : null}
      {preview && !open ? <p className="tool__preview">{preview}</p> : null}
      {open ? (
        <div className="tool__detail">
          <p className="tool__label">Arguments</p>
          <pre className="tool__pre">{JSON.stringify(view.params, null, 2)}</pre>
          {view.error ? (
            <>
              <p className="tool__label">Error</p>
              <pre className="tool__pre">{view.error}</pre>
            </>
          ) : null}
          {view.result !== undefined && view.result !== null ? (
            <>
              <p className="tool__label">Result</p>
              <pre className="tool__pre">
                {typeof view.result === "string"
                  ? view.result
                  : JSON.stringify(view.result, null, 2)}
              </pre>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
