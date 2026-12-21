import { Suspense, lazy, memo, useCallback, useState } from "react";
import { Button, Icon, Spinner } from "@/components/ui";
import { useBridge, useChatStore, useServer, useServerStore } from "@/state/context";
import { copyText } from "@/lib/clipboard";
import { clockTime, modelLabel } from "@/lib/format";
import {
  assistantText,
  isActive,
  type AssistantItem,
  type AttachmentView,
  type UserItem,
} from "@/state/chatModel";
import { AuthImage } from "./AuthImage";
import { Thinking } from "./Thinking";
import { ToolCard } from "./ToolCard";

const Markdown = lazy(() => import("./Markdown"));

function PlainText({ text }: { text: string }) {
  return <p className="plain">{text}</p>;
}

function useOpenLink() {
  const bridge = useBridge();
  return useCallback(
    (url: string) => {
      bridge.openExternal(url).catch(() => undefined);
    },
    [bridge],
  );
}

function SpeakButton({ id, text }: { id: string; text: string }) {
  const server = useServerStore();
  const available = useServer((state) => state.speechAvailable());
  const speaking = useServer((state) => state.speakingKey === id);
  if (!available) return null;
  return (
    <button
      type="button"
      className="msg__action"
      aria-label={speaking ? "Stop reading" : "Read aloud"}
      aria-pressed={speaking}
      title={speaking ? "Stop reading" : "Read aloud"}
      onClick={() =>
        speaking ? server.getState().stopSpeaking() : void server.getState().speak(id, text)
      }
    >
      <Icon name={speaking ? "stop" : "speaker"} size={14} />
    </button>
  );
}

function CopyButton({ text, label = "Copy message" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="msg__action"
      aria-label={copied ? "Copied" : label}
      title={copied ? "Copied" : label}
      onClick={() => {
        copyText(text).then(
          () => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          },
          () => undefined,
        );
      }}
    >
      <Icon name={copied ? "check" : "copy"} size={14} />
    </button>
  );
}

function AttachmentStrip({
  attachments,
  onOpenImage,
}: {
  attachments: AttachmentView[];
  onOpenImage(url: string): void;
}) {
  if (attachments.length === 0) return null;
  return (
    <div className="msg__attachments">
      {attachments.map((attachment) =>
        attachment.kind === "image" ? (
          <AuthImage
            key={attachment.ref}
            reference={attachment.ref}
            mime={attachment.mime}
            alt={attachment.name}
            className="msg__image"
            onOpen={onOpenImage}
          />
        ) : (
          <span key={attachment.ref} className="msg__file">
            <Icon name="file" size={14} />
            {attachment.name}
          </span>
        ),
      )}
    </div>
  );
}

export interface UserMessageProps {
  item: UserItem;
  onOpenImage(url: string): void;
}

export const UserMessage = memo(function UserMessage({ item, onOpenImage }: UserMessageProps) {
  return (
    <article className="msg msg--user" data-testid="user-message">
      <div className="msg__bubble">
        <AttachmentStrip attachments={item.attachments} onOpenImage={onOpenImage} />
        {item.content ? <p className="plain">{item.content}</p> : null}
      </div>
      <footer className="msg__meta">
        {item.delivery === "failed" ? <span className="msg__failed">Not sent</span> : null}
        <time>{clockTime(item.createdAt)}</time>
        {item.content ? <CopyButton text={item.content} /> : null}
      </footer>
    </article>
  );
});

function phaseLabel(item: AssistantItem): string {
  switch (item.status) {
    case "pending":
      return "Sending";
    case "queued":
      return "Queued: waiting for the earlier message to finish";
    case "thinking":
      return "Thinking";
    case "reasoning":
      return "Reasoning";
    case "tool_calling":
      return item.detail ?? "Using a tool";
    case "searching":
      return item.detail ?? "Searching";
    default:
      return "Writing";
  }
}

export interface AssistantMessageProps {
  item: AssistantItem;
  onOpenImage(url: string): void;
}

export const AssistantMessage = memo(function AssistantMessage({
  item,
  onOpenImage,
}: AssistantMessageProps) {
  const chat = useChatStore();
  const openLink = useOpenLink();
  const live = isActive(item.status);
  const text = assistantText(item);
  const showStatus = live && (item.status === "queued" || item.status === "pending" || text === "");
  const meta = [item.model ? modelLabel(item.model) : null, item.tier ?? null]
    .filter(Boolean)
    .join(" · ");
  return (
    <article
      className={`msg msg--assistant${item.proactive ? " msg--proactive" : ""}`}
      data-testid="assistant-message"
      data-status={item.status}
    >
      {item.thinking ? <Thinking text={item.thinking} live={live && text === ""} /> : null}
      {item.segments.map((segment, index) => {
        if (segment.kind === "tool") {
          const view = item.tools[segment.callId];
          return view ? (
            <ToolCard key={segment.callId} view={view} onOpenImage={onOpenImage} />
          ) : null;
        }
        const last = index === item.segments.length - 1;
        return (
          <div key={index} className="msg__text">
            <Suspense fallback={<PlainText text={segment.text} />}>
              <Markdown text={segment.text} streaming={live && last} onOpenLink={openLink} />
            </Suspense>
          </div>
        );
      })}
      {showStatus ? (
        <p
          className={item.status === "queued" ? "msg__status msg__status--queued" : "msg__status"}
          role="status"
        >
          <Spinner size={13} />
          <span>{phaseLabel(item)}</span>
          {item.status !== "queued" && item.status !== "pending" && item.model ? (
            <span className="msg__status-meta">{modelLabel(item.model)}</span>
          ) : null}
        </p>
      ) : null}
      {item.status === "cancelled" ? <p className="msg__note">Stopped</p> : null}
      {item.error ? (
        <div className="msg__error" role="alert">
          <Icon name="danger" size={16} />
          <div>
            <p className="msg__error-title">{item.error.title}</p>
            <p className="msg__error-text">{item.error.message}</p>
            {item.error.requestId ? (
              <p className="msg__error-id mono">Request {item.error.requestId}</p>
            ) : null}
          </div>
          {item.error.retryable && item.request ? (
            <Button
              size="sm"
              icon={<Icon name="retry" size={14} />}
              onClick={() => chat.getState().retry(item.key)}
            >
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}
      {!live ? (
        <footer className="msg__meta">
          {meta ? <span className="msg__model">{meta}</span> : null}
          <time>{clockTime(item.createdAt)}</time>
          {text ? <CopyButton text={text} /> : null}
          {text ? <SpeakButton id={item.key} text={text} /> : null}
        </footer>
      ) : null}
    </article>
  );
});
