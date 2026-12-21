import { useEffect, useRef, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import { Button, Icon, Spinner } from "@/components/ui";
import { formatBytes, IMAGE_MIMES } from "@/lib/attachments";
import { withShortcut } from "@/lib/shortcuts";
import { useCatalog, useChat, useChatStore, useConnection, useUi } from "@/state/context";
import { effectiveModel, hasActiveTurn, selectActiveChat, type Tier } from "@/state/chatStore";
import { ModelPicker } from "./ModelPicker";

const TIERS: Array<{ id: Tier; label: string; hint: string }> = [
  { id: "auto", label: "Auto", hint: "Let Jarvis pick between fast and deep" },
  { id: "fast", label: "Fast", hint: "Quick answers" },
  { id: "deep", label: "Deep", hint: "Slower, more careful answers" },
];

const ACCEPT = [
  ...IMAGE_MIMES,
  "text/*",
  ".md",
  ".json",
  ".csv",
  ".log",
  ".yaml",
  ".yml",
  ".toml",
].join(",");

const MAX_ROWS_HEIGHT = 200;

export function Composer() {
  const chat = useChatStore();
  const platform = useConnection((state) => state.platform);
  const online = useChat((state) => state.online);
  const activeId = useChat((state) => state.activeId);
  const draft = useChat((state) => state.drafts[state.activeId]);
  const tier = useChat((state) => state.tier);
  const thinking = useChat((state) => state.thinking);
  const running = useChat((state) => hasActiveTurn(selectActiveChat(state)));
  const models = useCatalog((state) => state.models);
  const roles = useCatalog((state) => state.roles);
  const reasoning = useChat((state) => {
    const model = effectiveModel(state, models, roles);
    return !!model && (model.capabilities?.includes("reasoning") ?? false);
  });
  const focusTick = useUi((state) => state.composerFocus);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const text = draft?.text ?? "";
  const attachments = draft?.attachments ?? [];
  const notice = draft?.notice ?? null;
  const uploading = attachments.some((entry) => entry.status === "uploading");
  const ready = attachments.some((entry) => entry.status === "ready");
  const canSend = online && !uploading && (text.trim() !== "" || ready);

  useEffect(() => {
    if (online) area.current?.focus();
  }, [activeId, focusTick, online]);

  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_ROWS_HEIGHT)}px`;
  }, [text]);

  const submit = () => {
    if (!canSend) return;
    chat.getState().send();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };

  const takeFiles = (list: FileList | File[] | null | undefined) => {
    const files = Array.from(list ?? []);
    if (files.length > 0) void chat.getState().addFiles(files);
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files);
    if (files.length === 0) return;
    event.preventDefault();
    takeFiles(files);
  };

  const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer.types).includes("Files");

  const onDragOver = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    event.currentTarget.classList.add("composer--drop");
  };

  const onDragLeave = (event: DragEvent) => {
    event.currentTarget.classList.remove("composer--drop");
  };

  const onDrop = (event: DragEvent) => {
    event.currentTarget.classList.remove("composer--drop");
    if (!hasFiles(event)) return;
    event.preventDefault();
    takeFiles(event.dataTransfer.files);
  };

  return (
    <div
      className={online ? "composer" : "composer composer--offline"}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      data-testid="composer"
    >
      {!online ? (
        <p className="composer__offline" role="status">
          <Icon name="wifiOff" size={15} />
          <span>Offline. Reconnecting now. Your draft is kept and sending is paused.</span>
        </p>
      ) : null}
      {notice ? (
        <div className="composer__notice" role="alert">
          <Icon name="warning" size={15} />
          <span>{notice.message}</span>
          <button
            type="button"
            className="composer__notice-close"
            onClick={() => chat.getState().dismissNotice()}
            aria-label="Dismiss"
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      ) : null}
      {attachments.length > 0 ? (
        <ul className="composer__files" aria-label="Attachments">
          {attachments.map((entry) => (
            <li key={entry.id} className={`file file--${entry.status}`}>
              {entry.kind === "image" && entry.previewUrl ? (
                <img className="file__thumb" src={entry.previewUrl} alt={entry.name} />
              ) : (
                <span className="file__icon">
                  <Icon name="file" size={18} />
                </span>
              )}
              <span className="file__text">
                <span className="file__name">{entry.name}</span>
                <span className="file__meta">
                  {entry.status === "uploading" ? (
                    <>
                      <Spinner size={11} /> Uploading
                    </>
                  ) : entry.status === "error" ? (
                    <span className="file__error">{entry.error ?? "Could not attach"}</span>
                  ) : (
                    formatBytes(entry.size)
                  )}
                </span>
              </span>
              <button
                type="button"
                className="file__remove"
                onClick={() => chat.getState().removeAttachment(entry.id)}
                aria-label={`Remove ${entry.name}`}
              >
                <Icon name="close" size={13} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <textarea
        ref={area}
        className="composer__input"
        rows={1}
        value={text}
        placeholder={online ? "Message Jarvis" : "Waiting for the connection"}
        aria-label="Message"
        disabled={!online}
        spellCheck
        onChange={(event) => chat.getState().setDraftText(event.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
      />
      <div className="composer__bar">
        <div className="composer__tools">
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            accept={ACCEPT}
            onChange={(event) => {
              takeFiles(event.target.files);
              event.target.value = "";
            }}
          />
          <button
            type="button"
            className="icon-button"
            disabled={!online}
            title="Attach files, or drop or paste them"
            aria-label="Attach files"
            onClick={() => picker.current?.click()}
          >
            <Icon name="attach" size={17} />
          </button>
          <ModelPicker />
          <div className="segmented segmented--sm" role="radiogroup" aria-label="Reply speed">
            {TIERS.map((entry) => (
              <button
                key={entry.id}
                type="button"
                role="radio"
                aria-checked={tier === entry.id}
                className="segmented__item"
                title={entry.hint}
                onClick={() => chat.getState().setTier(entry.id)}
              >
                {entry.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="chip-button"
            aria-pressed={thinking && reasoning}
            disabled={!reasoning}
            title={
              reasoning
                ? "Show the model's reasoning when it has any"
                : "The current model has no reasoning mode"
            }
            onClick={() => chat.getState().setThinking(!thinking)}
          >
            <Icon name="memory" size={14} />
            <span className="chip-button__label">Thinking</span>
          </button>
        </div>
        <div className="composer__send">
          {running ? (
            <Button
              variant="secondary"
              size="sm"
              icon={<Icon name="stop" size={13} fill="currentColor" />}
              title={withShortcut("Stop the reply", "stop", platform)}
              onClick={() => chat.getState().stopActive()}
            >
              Stop
            </Button>
          ) : null}
          <Button
            variant="primary"
            size="sm"
            icon={<Icon name="send" size={15} />}
            disabled={!canSend}
            title={withShortcut("Send", "send", platform)}
            onClick={submit}
          >
            Send
          </Button>
        </div>
      </div>
      <p className="composer__hint">
        <kbd className="kbd">Enter</kbd> to send <kbd className="kbd">Shift</kbd>
        <kbd className="kbd">Enter</kbd> for a new line
      </p>
    </div>
  );
}
