import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { Badge, Button, Spinner } from "@mye/ui";
import { anchorProps, useAnchor } from "../anchors";
import { STAGE_NAV, TOP_NAV, type NavItem } from "./nav";
import { useIdeaId } from "./useIdeaId";
import { useRunWatcher } from "../state/runWatcher";
import { useUrlParam } from "../state/useUrlState";
import { useTheme } from "./theme";
import "./app.css";

// Loaded on first open; stays mounted afterwards so a running turn and the agent cursor survive navigation.
const ChatPanel = lazy(() => import("../features/chat"));

/** Keeps the last idea the user looked at, so nav stays usable on / and /settings. Persisted in localStorage (an id, not a secret). */
const LAST_IDEA_KEY = "mye.lastIdea";
const IDEA_ID = /^[A-Za-z0-9_-]{1,64}$/;

function readLastIdea(): string | undefined {
  try {
    const v = localStorage.getItem(LAST_IDEA_KEY);
    return v && IDEA_ID.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The idea in the URL, else the last one opened. Kept in localStorage (an id, not a secret) so the
 * stage nav still points at it after a reload on /profile or /settings. */
function useRememberedIdea(): string | undefined {
  const current = useIdeaId();
  const last = useRef<string | undefined>(undefined);
  if (last.current === undefined) last.current = readLastIdea();
  if (current) last.current = current;
  useEffect(() => {
    if (!current) return;
    try {
      localStorage.setItem(LAST_IDEA_KEY, current);
    } catch {
      // storage unavailable (private mode): fall back to memory only
    }
  }, [current]);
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
  const routeIdea = useIdeaId();
  useRunWatcher(routeIdea);
  // ?chat=1 restores the open dock after a refresh. State stays the source of truth (links drop the query), the URL mirrors it.
  const [chatParam, setChatParam] = useUrlParam("chat", "", { replace: true });
  const [chatOpen, setChatOpen] = useState(chatParam === "1");
  const [chatLoaded, setChatLoaded] = useState(chatParam === "1");
  useEffect(() => {
    const want = chatOpen ? "1" : "";
    if (chatParam !== want) setChatParam(want);
  }, [chatOpen, chatParam, setChatParam]);
  const openChat = useAnchor("btn", "open-chat");

  // close the mobile nav and move focus to the content on route change
  useEffect(() => {
    setNavOpen(false);
    main.current?.focus({ preventScroll: true });
  }, [pathname]);

  return (
    <div className="shell" data-chat={chatOpen ? "open" : "closed"}>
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
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={chatOpen}
          aria-controls="chat-dock"
          onClick={() => {
            setChatLoaded(true);
            setChatOpen((o) => !o);
          }}
          {...openChat}
        >
          Chat
        </Button>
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
      {chatLoaded ? (
        <aside id="chat-dock" className="chat-dock" aria-label="Chat" hidden={!chatOpen}>
          <Suspense fallback={<Spinner label="Loading chat" />}>
            <ChatPanel ideaId={routeIdea} open={chatOpen} onRequestOpen={() => setChatOpen(true)} onClose={() => setChatOpen(false)} />
          </Suspense>
        </aside>
      ) : null}
    </div>
  );
}
