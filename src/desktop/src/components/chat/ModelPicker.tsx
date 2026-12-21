import { useEffect, useId, useRef, useState } from "react";
import { Icon } from "@/components/ui";
import { lacksVision } from "@/lib/attachments";
import { chatModels, findModel } from "@/state/catalogStore";
import { effectiveModel } from "@/state/chatStore";
import { useCatalog, useChat, useChatStore } from "@/state/context";
import { modelLabel } from "@/lib/format";

export function ModelPicker() {
  const chat = useChatStore();
  const models = useCatalog((state) => state.models);
  const roles = useCatalog((state) => state.roles);
  const loaded = useCatalog((state) => state.loaded);
  const override = useChat((state) => state.modelBySession[state.activeId] ?? null);
  const hasImages = useChat((state) => {
    const draft = state.drafts[state.activeId];
    return (
      !!draft &&
      draft.attachments.some((entry) => entry.kind === "image" && entry.status !== "error")
    );
  });
  const resolved = useChat((state) => effectiveModel(state, models, roles));
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const options = chatModels(models);
  const picked = findModel(models, override);
  const label = picked
    ? picked.displayName
    : resolved
      ? `Default · ${resolved.displayName}`
      : "Default model";

  useEffect(() => {
    if (!open) return;
    menu.current
      ?.querySelector<HTMLElement>('[aria-checked="true"], button:not(:disabled)')
      ?.focus();
    const onDown = (event: MouseEvent) => {
      if (
        !menu.current?.contains(event.target as Node) &&
        !trigger.current?.contains(event.target as Node)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const choose = (ref: string | null) => {
    setOpen(false);
    trigger.current?.focus();
    void chat.getState().selectModel(ref);
  };

  const move = (delta: number) => {
    const items = Array.from(
      menu.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? [],
    );
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    items[(index + delta + items.length) % items.length].focus();
  };

  return (
    <div className="picker">
      <button
        ref={trigger}
        type="button"
        className="chip-button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        title="Choose the model for this chat"
        disabled={!loaded || options.length === 0}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="models" size={14} />
        <span className="chip-button__label">{label}</span>
        <Icon name="chevronDown" size={13} />
      </button>
      {open ? (
        <div
          ref={menu}
          id={menuId}
          className="picker__menu theme-glass"
          role="menu"
          aria-label="Models"
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              move(1);
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              move(-1);
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setOpen(false);
              trigger.current?.focus();
            }
          }}
        >
          <button
            type="button"
            role="menuitemradio"
            aria-checked={override === null}
            className="picker__item"
            onClick={() => choose(null)}
          >
            <span className="picker__name">Server default</span>
            <span className="picker__hint">Follows the Auto, Fast or Deep choice</span>
          </button>
          {options.map((model) => {
            const noVision = hasImages && lacksVision(model.capabilities);
            return (
              <button
                key={model.ref}
                type="button"
                role="menuitemradio"
                aria-checked={picked?.ref === model.ref}
                className="picker__item"
                disabled={noVision}
                title={noVision ? "This model cannot read images" : undefined}
                onClick={() => choose(model.ref)}
              >
                <span className="picker__name">{model.displayName}</span>
                <span className="picker__hint">
                  {noVision ? "No image support" : modelLabel(model.ref)}
                </span>
                <span className="picker__caps">
                  {model.capabilities?.includes("vision") ? (
                    <Icon name="image" size={12} label="Images" />
                  ) : null}
                  {model.capabilities?.includes("reasoning") ? (
                    <Icon name="memory" size={12} label="Reasoning" />
                  ) : null}
                  {model.capabilities?.includes("tools") ? (
                    <Icon name="tool" size={12} label="Tools" />
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
