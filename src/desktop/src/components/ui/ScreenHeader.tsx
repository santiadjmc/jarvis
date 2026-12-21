import type { ReactNode } from "react";

export interface ScreenHeaderProps {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
}

export function ScreenHeader({ title, subtitle, actions }: ScreenHeaderProps) {
  return (
    <header className="screen-header">
      <div>
        <h1 className="screen-header__title">{title}</h1>
        {subtitle ? <p className="screen-header__subtitle">{subtitle}</p> : null}
      </div>
      {actions ? <div className="screen-header__actions">{actions}</div> : null}
    </header>
  );
}

export interface NoteProps {
  tone?: "info" | "warning" | "danger";
  title?: string;
  children: ReactNode;
}

export function Note({ tone = "info", title, children }: NoteProps) {
  return (
    <div className={`note note--${tone}`} role={tone === "danger" ? "alert" : "status"}>
      {title ? <p className="note__title">{title}</p> : null}
      <p className="note__text">{children}</p>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty-note">{children}</p>;
}
