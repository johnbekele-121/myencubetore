import type { ReactNode } from "react";

export interface AppFrameProps {
  sidebar: ReactNode;
  topbar: ReactNode;
  children: ReactNode;
  /** Below 900px the sidebar is off-canvas; the app owns this state (open it from a topbar button). */
  sidebarOpen?: boolean;
  onSidebarClose?: () => void;
  /** Id of the main landmark, target of the skip link. */
  mainId?: string;
}

/** Page frame: sidebar, topbar and main. Wide: sidebar left, topbar and main stacked. Narrow: sidebar becomes an overlay. */
export function AppFrame({ sidebar, topbar, children, sidebarOpen = false, onSidebarClose, mainId = "main" }: AppFrameProps) {
  return (
    <div className="mye-frame" data-sidebar-open={sidebarOpen ? "true" : "false"}>
      <a className="mye-skip" href={`#${mainId}`}>
        Skip to content
      </a>
      <aside className="mye-frame-sidebar" aria-label="Sidebar">
        {sidebar}
      </aside>
      {sidebarOpen ? <button type="button" className="mye-frame-scrim" aria-label="Close sidebar" onClick={onSidebarClose} tabIndex={-1} /> : null}
      <div className="mye-frame-topbar">{topbar}</div>
      <main id={mainId} className="mye-frame-main" tabIndex={-1}>
        <div className="mye-frame-content">{children}</div>
      </main>
    </div>
  );
}
