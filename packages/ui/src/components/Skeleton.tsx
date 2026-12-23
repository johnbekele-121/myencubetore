import type { CSSProperties } from "react";

export interface SkeletonProps {
  /** CSS length, default 100%. */
  width?: string;
  /** CSS length, default 1em. */
  height?: string;
  /** Number of text-like lines; the last one is shorter. */
  lines?: number;
}

/** Loading placeholder (opacity pulse, no gradient). Decorative: pair it with an aria-busy region or a status text. */
export function Skeleton({ width, height, lines = 1 }: SkeletonProps) {
  const n = Math.max(1, Math.floor(lines));
  return (
    <span className="mye-skeleton-group" aria-hidden="true">
      {Array.from({ length: n }, (_, i) => {
        const style: CSSProperties = { width: i === n - 1 && n > 1 ? "60%" : (width ?? "100%"), ...(height ? { height } : {}) };
        return <span key={i} className="mye-skeleton" style={style} />;
      })}
    </span>
  );
}
