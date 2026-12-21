export interface HaloMarkProps {
  size?: number;
  animated?: boolean;
}

export function HaloMark({ size = 96, animated = false }: HaloMarkProps) {
  return (
    <svg
      className={animated ? "halo-mark halo-mark--animated" : "halo-mark"}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
    >
      <g className="halo-mark__ring" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
        <path d="M32 8a24 24 0 0 1 20.8 12" />
        <path d="M54 38a24 24 0 0 1-18.5 16.8" />
        <path d="M24 54.2A24 24 0 0 1 9.5 27" />
      </g>
      <circle className="halo-mark__core" cx="32" cy="32" r="5" fill="currentColor" />
    </svg>
  );
}
