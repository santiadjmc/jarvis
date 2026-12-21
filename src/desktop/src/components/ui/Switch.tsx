import { useId, type ReactNode } from "react";

export interface SwitchProps {
  checked: boolean;
  onChange(value: boolean): void;
  label: string;
  description?: ReactNode;
  disabled?: boolean;
  tone?: "primary" | "danger";
  badge?: string;
}

export function Switch({
  checked,
  onChange,
  label,
  description,
  disabled = false,
  tone = "primary",
  badge,
}: SwitchProps) {
  const id = useId();
  return (
    <div className="switch-row">
      <div className="switch-row__text">
        <label className="switch-row__label" htmlFor={id}>
          {label}
          {badge ? <span className="tag">{badge}</span> : null}
        </label>
        {description ? <p className="switch-row__hint">{description}</p> : null}
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        className={`switch switch--${tone}`}
        onClick={() => onChange(!checked)}
      >
        <span className="switch__thumb" />
      </button>
    </div>
  );
}
