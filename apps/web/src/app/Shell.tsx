import { useEffect, useRef, useState, type ReactNode } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { Badge, Button } from "@mye/ui";
import { anchorProps } from "../anchors";
import { STAGE_NAV, TOP_NAV, type NavItem } from "./nav";
import { useIdeaId } from "./useIdeaId";
import { useTheme } from "./theme";
import "./app.css";

/** Keeps the last idea the user looked at, so nav stays usable on / and /settings. In memory only. */
function useRememberedIdea(): string | undefined {
  const current = useIdeaId();
  const last = useRef<string | undefined>(undefined);
  if (current) last.current = current;
  return current ?? last.current;
}

function NavEntry({ item, ideaId, variant }: { item: NavItem; ideaId: string | undefined; variant: "stage" | "top" }) {
  const cls = `nav-link nav-${variant}`;
  const inner: ReactNode = (
    <>
      <span>{item.label}</span>
      {item.disabled ? <Badge>Soon</Badge> : null}
    </>
  );
  const blocked = item.disabled || (item.needsIdea && !ideaId);
  if (blocked || !item.to) {
    return (
      <button
        type="button"
        className={cls}
        disabled
        title={item.disabled ? "Available in a later phase" : "Select an idea first"}
        {...anchorProps(item.area, item.id)}
      >
        {inner}
      </button>
    );
  }
  return (
    <NavLink to={item.to(ideaId)} end={item.id === "workspace"} className={({ isActive }) => `${cls}${isActive ? " is-active" : ""}`} {...anchorProps(item.area, item.id)}>
      {inner}
    </NavLink>
  );
}

export function Shell() {
  const ideaId = useRememberedIdea();
  const [theme, cycleTheme] = useTheme();
  const [navOpen, setNavOpen] = useState(false);
  const { pathname } = useLocation();
  const main = useRef<HTMLElement>(null);

  // close the mobile nav and move focus to the content on route change
  useEffect(() => {
    setNavOpen(false);
    main.current?.focus({ preventScroll: true });
  }, [pathname]);

  return (
    <div className="shell">
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <Button variant="ghost" size="sm" className="nav-toggle" aria-expanded={navOpen} aria-controls="stage-nav" onClick={() => setNavOpen((o) => !o)}>
          Menu
        </Button>
        <span className="brand">myencubetore</span>
        {ideaId ? <span className="idea-pill" title={ideaId}>{ideaId}</span> : null}
        <nav className="topnav" aria-label="Top">
          {TOP_NAV.map((i) => (
            <NavEntry key={i.id} item={i} ideaId={ideaId} variant="top" />
          ))}
        </nav>
        <Button variant="ghost" size="sm" onClick={cycleTheme} aria-label={`Theme: ${theme}. Change theme`}>
          {theme === "system" ? "Auto" : theme === "light" ? "Light" : "Dark"}
        </Button>
      </header>
      <nav id="stage-nav" className="stagenav" aria-label="Stages" data-open={navOpen ? "true" : "false"}>
        {STAGE_NAV.map((i) => (
          <NavEntry key={i.id} item={i} ideaId={ideaId} variant="stage" />
        ))}
      </nav>
      <main id="main" ref={main} tabIndex={-1} className="content">
        <Outlet />
      </main>
    </div>
  );
}
