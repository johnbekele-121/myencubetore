import type { ReactNode } from "react";

export function EmptyState({ title, description, action }: { title: ReactNode; description?: ReactNode; action?: ReactNode }) {
  return (
    <div className="mye-state" data-kind="empty">
      <p className="mye-state-title">{title}</p>
      {description ? <p className="mye-state-text">{description}</p> : null}
      {action ? <div className="mye-state-action">{action}</div> : null}
    </div>
  );
}
