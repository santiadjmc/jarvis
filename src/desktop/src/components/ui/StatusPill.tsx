import type { ReactNode } from "react";

export type PillTone = "neutral" | "info" | "success" | "warning" | "danger";

export interface StatusPillProps {
  tone?: PillTone;
  pulse?: boolean;
  children: ReactNode;
}

export function StatusPill({ tone = "neutral", pulse = false, children }: StatusPillProps) {
  return (
    <span className={`pill pill--${tone}`}>
      <span className={pulse ? "pill__dot pill__dot--pulse" : "pill__dot"} aria-hidden="true" />
      {children}
    </span>
  );
}
