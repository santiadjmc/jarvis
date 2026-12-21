import { forwardRef, useId, useState, type InputHTMLAttributes, type ReactNode } from "react";
import { Icon } from "./Icon";

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  label: string;
  hint?: string;
  error?: string | null;
  secret?: boolean;
  trailing?: ReactNode;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { label, hint, error, secret = false, trailing, id, className, ...rest },
  ref,
) {
  const generated = useId();
  const inputId = id ?? generated;
  const describedBy = error ? `${inputId}-error` : hint ? `${inputId}-hint` : undefined;
  const [revealed, setRevealed] = useState(false);
  const type = secret && !revealed ? "password" : (rest.type ?? "text");
  return (
    <div className={["field", error ? "field--error" : "", className].filter(Boolean).join(" ")}>
      <label className="field__label" htmlFor={inputId}>
        {label}
      </label>
      <div className="field__control">
        <input
          ref={ref}
          id={inputId}
          className="field__input"
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          {...rest}
          type={type}
        />
        {secret ? (
          <button
            type="button"
            className="field__action"
            onClick={() => setRevealed((value) => !value)}
            aria-label={revealed ? "Hide value" : "Show value"}
            aria-pressed={revealed}
          >
            <Icon name={revealed ? "eyeOff" : "eye"} size={16} />
          </button>
        ) : null}
        {trailing}
      </div>
      {error ? (
        <p id={`${inputId}-error`} className="field__error" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p id={`${inputId}-hint`} className="field__hint">
          {hint}
        </p>
      ) : null}
    </div>
  );
});
