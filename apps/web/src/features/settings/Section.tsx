import type { ReactNode } from "react";

/** A titled settings section. The id is the target of the sub-nav. */
export function Section({ id, title, description, actions, children }: { id: string; title: string; description?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} className="set-section" aria-labelledby={`${id}-title`}>
      <header className="set-section-head">
        <div>
          <h2 id={`${id}-title`}>{title}</h2>
          {description ? <p>{description}</p> : null}
        </div>
        {actions}
      </header>
      <div className="set-section-body">{children}</div>
    </section>
  );
}
