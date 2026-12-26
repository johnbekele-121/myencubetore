import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Link, Outlet, useLocation, useNavigate } from "react-router-dom";
import { AppFrame, Breadcrumbs, Button, Icon, Kbd, Menu, NavItem, NavSection, Spinner, Tooltip, type Crumb, type MenuItem } from "@mye/ui";
import { useAnchor, anchorProps } from "../anchors";
import { ideaTitle } from "../lib/idea";
import { useIdeas } from "../state/ideas";
import { useOpenQuestionCount } from "../state/profileQuestions";
import { useRunWatcher } from "../state/runWatcher";
import { useUrlParam } from "../state/useUrlState";
import { NAV_GROUPS, pageName, TOP_NAV, type NavItem as NavDef } from "./nav";
import { useIdeaId, useRememberedIdea } from "./useIdeaId";
import { useTheme, type ThemeChoice } from "./theme";
import "./app.css";

// Loaded on first open; stays mounted afterwards so a running turn and the agent cursor survive navigation.
const ChatPanel = lazy(() => import("../features/chat"));

const NARROW = "(max-width: 899px)";
const DOCK = "(min-width: 1200px)";
const PHONE = "(max-width: 639px)";
const MAX_SWITCHER_IDEAS = 12;
const THEME_LABEL: Record<ThemeChoice, string> = { system: "System", light: "Light", dark: "Dark" };

/** matchMedia as external store; without matchMedia (old test envs) the fallback applies. */
function useMedia(query: string, fallback: boolean): boolean {
  const subscribe = useCallback(
    (cb: () => void) => {
      if (typeof window.matchMedia !== "function") return () => {};
      const mq = window.matchMedia(query);
      mq.addEventListener?.("change", cb);
      return () => mq.removeEventListener?.("change", cb);
    },
    [query],
  );
  const get = () => (typeof window.matchMedia === "function" ? window.matchMedia(query).matches : fallback);
  return useSyncExternalStore(subscribe, get, () => fallback);
}

export type ChatLayout = "dock" | "sheet" | "full";

function NavEntry({ item, ideaId, pathname }: { item: NavDef; ideaId: string | undefined; pathname: string }) {
  const blocked = item.disabled || (item.needsIdea && !ideaId);
  // the shared, cached open-questions query (the Profile screen reads the same key); every entry calls the hook, only Profile shows it
  const open = useOpenQuestionCount();
  const badge =
    item.id === "profile" && open !== undefined && open > 0 ? (
      <>
        <span aria-hidden="true">{open}</span>
        <span className="sr-only"> {open} {open === 1 ? "question needs" : "questions need"} your input</span>
      </>
    ) : undefined;
  const common = { ...(item.icon ? { icon: item.icon } : {}), ...(badge ? { badge } : {}), ...anchorProps(item.area, item.id) };
  if (blocked || !item.to) {
    const why = item.disabled ? "Available in a later phase" : "Select an idea to use this";
    return (
      <NavItem component="button" type="button" disabled title={why} {...common}>
        {item.label}
      </NavItem>
    );
  }
  const to = item.to(ideaId);
  const active = to === "/" ? pathname === "/" : pathname === to || pathname.startsWith(`${to}/`);
  return (
    <NavItem component={Link} to={to} active={active} {...common}>
      {item.label}
    </NavItem>
  );
}

const isTyping = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));
};

export function Shell() {
  const ideaId = useRememberedIdea();
  const routeIdea = useIdeaId();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [theme, , setTheme] = useTheme();
  const ideas = useIdeas();

  const narrow = useMedia(NARROW, false);
  const dockWide = useMedia(DOCK, true);
  const phone = useMedia(PHONE, false);
  const chatLayout: ChatLayout = phone ? "full" : dockWide ? "dock" : "sheet";

  const [navOpen, setNavOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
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
  const switcher = useRef<HTMLDivElement>(null);
  const sidebar = useRef<HTMLDivElement>(null);
  const focusSwitcherNext = useRef(false);
  const firstRoute = useRef(true);

  const ideaList = ideas.data;
  const ideaOf = (id: string | undefined) => ideaList?.find((i) => i.id === id);
  const currentTitle = ideaId ? (ideaList ? ideaTitle(ideaOf(ideaId)) : "Loading idea") : undefined;
  const fullTitle = ideaId && ideaList ? ideaTitle(ideaOf(ideaId), 200) : undefined;
  const routeTitle = routeIdea ? (ideaList && ideaOf(routeIdea) !== undefined ? ideaTitle(ideaOf(routeIdea)) : "Idea") : undefined;
  const page = pageName(pathname);
  const docTitle = [page, routeTitle, "myencubetore"].filter(Boolean).join(" · ");

  useEffect(() => {
    document.title = docTitle;
  }, [docTitle]);

  // route change: close the drawer and move focus to the page heading (it may still be lazy-loading)
  useEffect(() => {
    if (firstRoute.current) {
      firstRoute.current = false;
      return;
    }
    setNavOpen(false);
    const main = document.getElementById("main");
    if (!main) return;
    main.scrollTop = 0; // main is the scroll container (the frame is height-bounded), so a new page starts at the top
    const focusH1 = () => {
      const h1 = main.querySelector("h1");
      if (!h1) return false;
      h1.setAttribute("tabindex", "-1");
      h1.focus({ preventScroll: false });
      return true;
    };
    if (focusH1()) return;
    main.focus({ preventScroll: true });
    const obs = new MutationObserver(() => {
      if (focusH1()) obs.disconnect();
    });
    obs.observe(main, { childList: true, subtree: true });
    const t = setTimeout(() => obs.disconnect(), 5000);
    return () => {
      obs.disconnect();
      clearTimeout(t);
    };
  }, [pathname]);

  const focusSwitcher = useCallback(() => {
    if (narrow) {
      focusSwitcherNext.current = true;
      setNavOpen(true);
      return;
    }
    setCollapsed(false);
    // when collapsed the switcher is display:none until the re-render lands
    setTimeout(() => switcher.current?.querySelector<HTMLElement>("button")?.focus(), 0);
  }, [narrow]);

  // opening the drawer moves focus inside it (to the switcher when it was asked for)
  useEffect(() => {
    if (!navOpen) return;
    const target = focusSwitcherNext.current ? switcher.current?.querySelector<HTMLElement>("button") : sidebar.current?.querySelector<HTMLElement>("a,button:not([disabled])");
    focusSwitcherNext.current = false;
    target?.focus();
  }, [navOpen]);

  const toggleSidebar = useCallback(() => (narrow ? setNavOpen((o) => !o) : setCollapsed((c) => !c)), [narrow]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        focusSwitcher();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
      if (e.key === "[") {
        e.preventDefault();
        toggleSidebar();
      } else if (e.key === "/") {
        e.preventDefault();
        focusSwitcher();
      } else if (e.key === "Escape" && navOpen) {
        setNavOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [focusSwitcher, toggleSidebar, navOpen]);

  // sheet and full-screen chat close on Escape (the dock is part of the page and does not)
  useEffect(() => {
    if (!chatOpen || chatLayout === "dock") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) setChatOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [chatOpen, chatLayout]);

  const seg = pathname.split("/")[3];
  const switchTo = (id: string) => navigate(`/ideas/${encodeURIComponent(id)}/${routeIdea && seg && seg !== "brief" ? seg : "report"}`);
  const sorted = ideaList ? [...ideaList].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0)) : [];
  const switcherItems: MenuItem[] = [
    ...sorted.slice(0, MAX_SWITCHER_IDEAS).map((i): MenuItem => ({ id: i.id, label: ideaTitle(i), ...(i.id === ideaId ? { icon: "check" as const } : {}), onSelect: () => switchTo(i.id) })),
    { id: "__new", label: "New idea", icon: "plus", onSelect: () => navigate("/?new=1") },
    ...(sorted.length > 0 ? [{ id: "__all", label: "All ideas", icon: "dashboard" as const, onSelect: () => navigate("/") }] : []),
  ];

  const themeItems: MenuItem[] = (["system", "light", "dark"] as const).map((t) => ({
    id: t,
    label: THEME_LABEL[t],
    icon: t === theme ? "check" : t === "system" ? "monitor" : t === "light" ? "sun" : "moon",
    onSelect: () => setTheme(t),
  }));

  const crumbs: Crumb[] = [{ id: "ws", label: "Workspace", href: "/" }];
  if (routeIdea) crumbs.push({ id: "idea", label: <span className="shell-crumb-idea" title={routeTitle}>{routeTitle}</span>, href: `/ideas/${encodeURIComponent(routeIdea)}/report` });
  if (pathname !== "/") crumbs.push({ id: "page", label: page });

  const sidebarNode: ReactNode = (
    <div className="shell-side" ref={sidebar}>
      <div className="shell-brand">
        <span className="shell-brand-name">myencubetore</span>
      </div>
      <div className="shell-switcher" ref={switcher} title={`${fullTitle ? `${fullTitle}. ` : ""}Switch idea (/ or Ctrl+K)`}>
        <Menu label={currentTitle ?? "Select idea"} items={switcherItems} variant="secondary" />
      </div>
      <div className="shell-groups">
        {NAV_GROUPS.map((g) => (
          <NavSection key={g.id} {...(g.label ? { label: g.label } : {})}>
            {g.items.map((i) => (
              <NavEntry key={i.id} item={i} ideaId={ideaId} pathname={pathname} />
            ))}
          </NavSection>
        ))}
      </div>
      <div className="shell-bottom">
        <NavSection label="Account">
          {TOP_NAV.map((i) => (
            <NavEntry key={i.id} item={i} ideaId={ideaId} pathname={pathname} />
          ))}
        </NavSection>
        <div className="shell-theme">
          <Menu label={`Theme: ${THEME_LABEL[theme]}`} items={themeItems} variant="ghost" size="sm" />
        </div>
      </div>
    </div>
  );

  const topbarNode: ReactNode = (
    <>
      <Tooltip
        content={
          <>
            {narrow ? "Open navigation" : collapsed ? "Expand sidebar" : "Collapse sidebar"} <Kbd>[</Kbd>
          </>
        }
      >
        <Button variant="ghost" iconOnly aria-label={narrow ? "Open navigation" : collapsed ? "Expand sidebar" : "Collapse sidebar"} aria-expanded={narrow ? navOpen : !collapsed} aria-controls="shell-sidebar" onClick={toggleSidebar}>
          <Icon name={narrow ? "menu" : "panel-left"} />
        </Button>
      </Tooltip>
      <div className="shell-crumbs">
        <Breadcrumbs items={crumbs} renderLink={(c, p) => <Link to={c.href ?? "/"} className={p.className}>{c.label}</Link>} />
      </div>
      <Button
        variant="ghost"
        className="shell-chat-btn"
        aria-label="Chat"
        aria-expanded={chatOpen}
        aria-controls="chat-dock"
        onClick={() => {
          setChatLoaded(true);
          setChatOpen((o) => !o);
        }}
        {...openChat}
      >
        <Icon name="questions" />
        <span className="shell-chat-text">Chat</span>
      </Button>
    </>
  );

  return (
    <div className="shell" data-collapsed={collapsed ? "true" : "false"} data-chat={chatOpen ? "open" : "closed"} data-chat-layout={chatLayout}>
      <AppFrame sidebar={<div id="shell-sidebar">{sidebarNode}</div>} topbar={topbarNode} sidebarOpen={navOpen} onSidebarClose={() => setNavOpen(false)}>
        <Outlet />
      </AppFrame>
      <p className="sr-only" role="status" aria-live="polite">
        {docTitle}
      </p>
      {chatLoaded ? (
        <aside id="chat-dock" className="shell-chat" aria-label="Chat" hidden={!chatOpen}>
          <Suspense fallback={<Spinner label="Loading chat" />}>
            <ChatPanel ideaId={routeIdea} open={chatOpen} onRequestOpen={() => setChatOpen(true)} onClose={() => setChatOpen(false)} />
          </Suspense>
        </aside>
      ) : null}
    </div>
  );
}
