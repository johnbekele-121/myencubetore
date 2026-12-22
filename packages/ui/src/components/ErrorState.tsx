import type { ReactNode } from "react";
import { Button } from "./Button.js";

export interface ErrorStateProps {
  title?: ReactNode;
  /** Plain text only; callers pass already-safe strings. */
  message?: ReactNode;
  details?: string[];
  onRetry?: () => void;
}

export function ErrorState({ title = "Something went wrong", message, details, onRetry }: ErrorStateProps) {
  return (
    <div className="mye-state" data-kind="error" role="alert">
      <p className="mye-state-title">{title}</p>
      {message ? <p className="mye-state-text">{message}</p> : null}
      {details && details.length ? (
        <ul className="mye-state-list">
          {details.map((d, i) => (
            <li key={i}>{d}</li>
          ))}
        </ul>
      ) : null}
      {onRetry ? (
        <div className="mye-state-action">
          <Button onClick={onRetry}>Try again</Button>
        </div>
      ) : null}
    </div>
  );
}
