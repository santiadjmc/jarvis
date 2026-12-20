import type { HTMLAttributes, ReactNode } from "react";

export type PanelVariant = "glass" | "halo" | "solid";

export interface PanelProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
  variant?: PanelVariant;
  title?: ReactNode;
  actions?: ReactNode;
  padded?: boolean;
  as?: "section" | "div" | "aside";
}

export function Panel({
  variant = "glass",
  title,
  actions,
  padded = true,
  as: Tag = "section",
  className,
  children,
  ...rest
}: PanelProps) {
  const classes = [
    "panel",
    `panel--${variant}`,
    variant === "halo" ? "theme-halo" : "theme-glass",
    padded ? "panel--padded" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <Tag className={classes} {...rest}>
      {title || actions ? (
        <header className="panel__header">
          <h2 className="panel__title">{title}</h2>
          {actions ? <div className="panel__actions">{actions}</div> : null}
        </header>
      ) : null}
      {children}
    </Tag>
  );
}

export function GlassPanel(props: Omit<PanelProps, "variant">) {
  return <Panel variant="glass" {...props} />;
}
