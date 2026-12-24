import { useRef, useState, type FormEvent } from "react";
import { Icon } from "@/components/ui";
import { useChat, useChatStore } from "@/state/context";

export interface QuickInputProps {
  blurOnSend?: boolean;
  autoFocus?: boolean;
  placeholder?: string;
  speakReplies?: boolean;
}

export function QuickInput({
  blurOnSend = true,
  autoFocus = false,
  placeholder,
  speakReplies = false,
}: QuickInputProps) {
  const chat = useChatStore();
  const online = useChat((state) => state.online);
  const [text, setText] = useState("");
  const [failed, setFailed] = useState(false);
  const field = useRef<HTMLInputElement>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = text.trim();
    if (value === "" || !online) return;
    const state = chat.getState();
    const previous = state.drafts[state.activeId]?.text ?? "";
    state.setDraftText(value);
    const sent = chat.getState().send({ speak: speakReplies });
    if (sent) {
      setText("");
      setFailed(false);
      if (blurOnSend) field.current?.blur();
      if (previous !== "") chat.getState().setDraftText(previous);
    } else {
      chat.getState().setDraftText(previous);
      setFailed(true);
    }
  };

  return (
    <form className="presence-input" onSubmit={submit}>
      <input
        ref={field}
        autoFocus={autoFocus}
        className="presence-input__field"
        type="text"
        aria-label="Message Jarvis"
        placeholder={online ? (placeholder ?? "Tell Jarvis something") : "Offline"}
        value={text}
        disabled={!online}
        autoComplete="off"
        onChange={(event) => {
          setText(event.target.value);
          setFailed(false);
        }}
      />
      <button
        type="submit"
        className="presence-input__send"
        aria-label="Send"
        disabled={!online || text.trim() === ""}
      >
        <Icon name="send" size={18} />
      </button>
      {failed ? (
        <span className="presence-input__error" role="alert">
          Could not send that.
        </span>
      ) : null}
    </form>
  );
}
