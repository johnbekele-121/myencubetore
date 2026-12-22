import { useEffect, useLayoutEffect, useRef } from "react";

const NEAR_BOTTOM = 8;

/** Fixed-height scroll pane for untrusted streamed text. Follows the tail until the user scrolls up. */
export function StreamPane({ text, truncated, label }: { text: string; truncated: boolean; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [text]);

  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  return (
    <div
      ref={ref}
      className="desk-pane"
      role="region"
      aria-label={label}
      tabIndex={0}
      data-testid="stream-pane"
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM;
      }}
    >
      {truncated ? <p className="desk-trim">earlier output trimmed</p> : null}
      {text ? <p className="desk-text">{text}</p> : <p className="desk-muted">No output yet.</p>}
    </div>
  );
}
