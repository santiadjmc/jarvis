export interface SpinnerProps {
  size?: number;
  label?: string;
}

export function Spinner({ size = 20, label }: SpinnerProps) {
  return (
    <span
      className="spinner"
      role={label ? "status" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      style={{ width: size, height: size }}
    />
  );
}

export interface LoaderProps {
  title: string;
  detail?: string;
}

export function Loader({ title, detail }: LoaderProps) {
  return (
    <div className="loader" role="status" aria-live="polite">
      <Spinner size={28} />
      <p className="loader__title">{title}</p>
      {detail ? <p className="loader__detail">{detail}</p> : null}
    </div>
  );
}
