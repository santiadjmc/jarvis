import { useState } from "react";
import { Icon } from "@/components/ui";

export interface ThinkingProps {
  text: string;
  live: boolean;
}

export function Thinking({ text, live }: ThinkingProps) {
  const [open, setOpen] = useState(false);
  return (
    <div className={live ? "thinking thinking--live" : "thinking"}>
      <button
        type="button"
        className="thinking__toggle"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="memory" size={14} />
        <span>{live ? "Thinking" : "Thought process"}</span>
        <Icon name={open ? "chevronDown" : "chevronRight"} size={14} />
      </button>
      {open ? <div className="thinking__body">{text}</div> : null}
    </div>
  );
}
