import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { ToastProvider } from "@mye/ui";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearQueryCache } from "../state/useQuery";
import { mockFetch } from "../test/mockFetch";
import { AppRoutes } from "./routes";

const IDEAS = [
  { id: "example-idea", raw: "A marketplace for renting spare studio time to hobby musicians in small cities", stage: "dd", currentVersion: 1, createdAt: "2026-01-02T00:00:00Z" },
  { id: "older-idea", raw: "Older idea about plant care reminders", stage: "dd", currentVersion: 0, createdAt: "2026-01-01T00:00:00Z" },
];

function stubMedia(matches: Record<string, boolean>) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((q: string) => ({ matches: matches[q] ?? false, media: q, addEventListener: () => {}, removeEventListener: () => {} })),
  );
}
const WIDE = { "(min-width: 1200px)": true };
const MID = { "(min-width: 1200px)": false };
const NARROW = { "(max-width: 899px)": true, "(max-width: 639px)": false };
const PHONE = { "(max-width: 899px)": true, "(max-width: 639px)": true };

const at = (path: string) => {
  vi.stubGlobal("fetch", mockFetch({ "GET /v1/ideas": IDEAS, "GET /v1/ideas/example-idea/runs": [] }));
  return render(
    <ToastProvider>
      <MemoryRouter initialEntries={[path]}>
        <AppRoutes />
      </MemoryRouter>
    </ToastProvider>,
  );
};
const frame = () => document.querySelector(".mye-frame") as HTMLElement;
const shell = () => document.querySelector(".shell") as HTMLElement;

describe("shell", () => {
  beforeEach(() => localStorage.clear());

  it("remembers the last idea across a reload (a fresh mount on /profile)", async () => {
    const first = at("/ideas/example-idea/report");
    await screen.findByRole("heading", { name: "Report" });
    first.unmount();
    at("/settings");
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Report" })).toHaveAttribute("href", "/ideas/example-idea/report");
  });

  it("ignores a malformed remembered idea", async () => {
    localStorage.setItem("mye.lastIdea", "../evil/path");
    at("/");
    expect(await screen.findByRole("heading", { name: "Workspace" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Agent desk/ })).toBeDisabled();
  });

  it("renders the workspace at / with idea-scoped items disabled and explained", async () => {
    at("/");
    expect(await screen.findByRole("heading", { name: "Workspace" })).toBeInTheDocument();
    for (const name of [/Agent desk/, /Report/, /Versions/, /Q&A/, /Prototype/, /Build plan/, /Launch/]) {
      const b = screen.getByRole("button", { name });
      expect(b).toBeDisabled();
      expect(b).toHaveAttribute("title", "Select an idea to use this");
    }
    expect(screen.queryByText("Soon")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Settings" })).toBeEnabled();
    expect(screen.getByRole("link", { name: "Profile" })).toHaveAttribute("href", "/profile");
    expect(screen.getByRole("link", { name: "Workspace" })).toHaveAttribute("aria-current", "page");
  });

  it("shows the open profile question count on the Profile item, and nothing when there are none", async () => {
    const mount = (open: number) => {
      vi.stubGlobal("fetch", mockFetch({ "GET /v1/ideas": IDEAS, "GET /v1/profile/questions": { questions: [], open } }));
      return render(
        <ToastProvider>
          <MemoryRouter initialEntries={["/"]}>
            <AppRoutes />
          </MemoryRouter>
        </ToastProvider>,
      );
    };
    const first = mount(3);
    expect(await screen.findByRole("link", { name: "Profile 3 questions need your input" })).toBeInTheDocument();
    first.unmount();
    clearQueryCache();
    mount(0);
    await screen.findByRole("heading", { name: "Workspace" });
    expect(screen.getByRole("link", { name: "Profile" })).toBeInTheDocument();
  });

  it("groups the sidebar into due diligence and build", async () => {
    at("/ideas/example-idea/report");
    await screen.findByRole("heading", { name: "Report" });
    const dd = screen.getByRole("navigation", { name: "Due diligence" });
    expect(within(dd).getAllByRole("link").map((a) => a.textContent)).toEqual(["Agent desk", "Report", "Versions", "Q&A"]);
    const build = screen.getByRole("navigation", { name: "Build" });
    expect(within(build).getAllByRole("link").map((a) => a.textContent)).toEqual(["Prototype", "Build plan", "Launch"]);
  });

  it("takes the current idea from the URL and links the idea screens", async () => {
    at("/ideas/example-idea/report");
    expect(await screen.findByRole("heading", { name: "Report" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Versions" })).toHaveAttribute("href", "/ideas/example-idea/versions");
    expect(screen.getByRole("link", { name: "Report" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Prototype" })).toHaveAttribute("href", "/ideas/example-idea/prototype");
    expect(screen.getByRole("link", { name: "Build plan" })).toHaveAttribute("href", "/ideas/example-idea/plan");
    expect(screen.getByRole("link", { name: "Launch" })).toHaveAttribute("href", "/ideas/example-idea/launch");
  });

  it("redirects /ideas/:id to the desk and remembers the idea on /settings", async () => {
    const user = userEvent.setup();
    at("/ideas/example-idea");
    expect(await screen.findByRole("heading", { name: "Agent desk" })).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Settings" }));
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Report" })).toHaveAttribute("href", "/ideas/example-idea/report");
  });

  describe("idea switcher and breadcrumbs", () => {
    it("shows a short title, never the raw id, in the switcher, breadcrumbs and document title", async () => {
      at("/ideas/example-idea/report");
      await screen.findByRole("heading", { name: "Report" });
      const crumbs = screen.getByRole("navigation", { name: "Breadcrumb" });
      await waitFor(() => expect(crumbs).toHaveTextContent("A marketplace for renting spare studio…"));
      expect(crumbs).not.toHaveTextContent("example-idea");
      expect(within(crumbs).getByText("Report")).toHaveAttribute("class", expect.stringContaining("mye-crumb"));
      expect(within(crumbs).getByRole("link", { name: "Workspace" })).toHaveAttribute("href", "/");
      expect(screen.getByRole("button", { name: /A marketplace for renting/ })).toBeInTheDocument();
      expect(document.title).toBe("Report · A marketplace for renting spare studio… · myencubetore");
    });

    it("uses the digested title when the idea has one", async () => {
      vi.stubGlobal("fetch", mockFetch({ "GET /v1/ideas": [{ ...IDEAS[0], title: "Studio time marketplace" }], "GET /v1/ideas/example-idea/runs": [] }));
      render(
        <ToastProvider>
          <MemoryRouter initialEntries={["/ideas/example-idea/report"]}>
            <AppRoutes />
          </MemoryRouter>
        </ToastProvider>,
      );
      await screen.findByRole("heading", { name: "Report" });
      await waitFor(() => expect(document.title).toBe("Report · Studio time marketplace · myencubetore"));
      expect(screen.getByRole("button", { name: /Studio time marketplace/ })).toBeInTheDocument();
      expect(screen.queryByText(/A marketplace for renting/)).toBeNull();
    });

    it("lists ideas newest first, with New idea, and navigates on select", async () => {
      const user = userEvent.setup();
      at("/ideas/older-idea/versions");
      await screen.findByRole("heading", { name: "Versions" });
      await user.click(await screen.findByRole("button", { name: /Older idea about plant/ }));
      const items = screen.getAllByRole("menuitem").map((m) => m.textContent);
      expect(items).toEqual(["A marketplace for renting spare studio…", "Older idea about plant care reminders", "New idea", "All ideas"]);
      await user.click(screen.getByRole("menuitem", { name: /A marketplace/ }));
      expect(await screen.findByRole("heading", { name: "Versions" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Report" })).toHaveAttribute("href", "/ideas/example-idea/report");
    });

    it("New idea goes to the workspace with the form open", async () => {
      const user = userEvent.setup();
      at("/ideas/example-idea/report");
      await screen.findByRole("heading", { name: "Report" });
      await user.click(await screen.findByRole("button", { name: /A marketplace for renting/ }));
      await user.click(screen.getByRole("menuitem", { name: "New idea" }));
      expect(await screen.findByRole("heading", { name: "Workspace" })).toBeInTheDocument();
      expect(document.querySelector('[data-anchor="btn:new-idea"]')).toHaveAttribute("aria-expanded", "true");
    });

    it("breadcrumbs on /settings have no idea crumb", async () => {
      at("/settings");
      await screen.findByRole("heading", { name: "Settings" });
      const crumbs = screen.getByRole("navigation", { name: "Breadcrumb" });
      expect(crumbs).toHaveTextContent("WorkspaceSettings");
      expect(document.title).toBe("Settings · myencubetore");
    });
  });

  describe("small screens", () => {
    it("opens the sidebar as a drawer from the menu button and closes on scrim, Esc and navigation", async () => {
      stubMedia(NARROW);
      const user = userEvent.setup();
      at("/ideas/example-idea/report");
      await screen.findByRole("heading", { name: "Report" });
      expect(frame()).toHaveAttribute("data-sidebar-open", "false");
      const menu = screen.getByRole("button", { name: "Open navigation" });
      expect(menu).toHaveAttribute("aria-expanded", "false");
      await user.click(menu);
      expect(frame()).toHaveAttribute("data-sidebar-open", "true");
      await user.click(screen.getByRole("button", { name: "Close sidebar" }));
      expect(frame()).toHaveAttribute("data-sidebar-open", "false");
      await user.click(menu);
      await user.keyboard("{Escape}");
      expect(frame()).toHaveAttribute("data-sidebar-open", "false");
      await user.click(menu);
      await user.click(screen.getByRole("link", { name: "Versions" }));
      expect(await screen.findByRole("heading", { name: "Versions" })).toBeInTheDocument();
      expect(frame()).toHaveAttribute("data-sidebar-open", "false");
    });

    it("collapses to icons on desktop with the same button", async () => {
      const user = userEvent.setup();
      at("/");
      await screen.findByRole("heading", { name: "Workspace" });
      expect(shell()).toHaveAttribute("data-collapsed", "false");
      await user.click(screen.getByRole("button", { name: "Collapse sidebar" }));
      expect(shell()).toHaveAttribute("data-collapsed", "true");
      expect(screen.getByRole("button", { name: "Expand sidebar" })).toHaveAttribute("aria-expanded", "false");
    });
  });

  describe("chat", () => {
    const openChat = async () => {
      const user = userEvent.setup();
      at("/ideas/example-idea/report");
      await screen.findByRole("heading", { name: "Report" });
      expect(screen.queryByTestId("chat-panel")).not.toBeInTheDocument();
      const toggle = document.querySelector('[data-anchor="btn:open-chat"]') as HTMLElement;
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      await user.click(toggle);
      return { user, toggle };
    };

    it("loads lazily on first open, scoped to the current idea, and stays mounted when closed", async () => {
      stubMedia(WIDE);
      const { user, toggle } = await openChat();
      const panel = await screen.findByTestId("chat-panel");
      expect(panel).toHaveTextContent("A marketplace for renting spare studio time");
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      await user.click(screen.getByRole("button", { name: "Close chat" }));
      expect(document.getElementById("chat-dock")).toHaveAttribute("hidden");
      expect(screen.queryByTestId("chat-panel")).toBeInTheDocument();
    });

    it("docks and reflows the page at 1200px and wider", async () => {
      stubMedia(WIDE);
      await openChat();
      await screen.findByTestId("chat-panel");
      expect(shell()).toHaveAttribute("data-chat-layout", "dock");
      expect(shell()).toHaveAttribute("data-chat", "open");
    });

    it("is a right sheet under 1200px that closes on Escape", async () => {
      stubMedia(MID);
      const { user } = await openChat();
      await screen.findByTestId("chat-panel");
      expect(shell()).toHaveAttribute("data-chat-layout", "sheet");
      await user.keyboard("{Escape}");
      expect(document.getElementById("chat-dock")).toHaveAttribute("hidden");
    });

    it("is a full-height sheet on phones", async () => {
      stubMedia(PHONE);
      await openChat();
      await screen.findByTestId("chat-panel");
      expect(shell()).toHaveAttribute("data-chat-layout", "full");
    });
  });

  describe("focus and title", () => {
    it("moves focus to the page heading after navigating", async () => {
      const user = userEvent.setup();
      at("/ideas/example-idea/report");
      await screen.findByRole("heading", { name: "Report" });
      await user.click(screen.getByRole("link", { name: "Versions" }));
      const h1 = await screen.findByRole("heading", { level: 1, name: "Versions" });
      await waitFor(() => expect(h1).toHaveFocus());
      expect(document.title).toMatch(/^Versions · /);
    });

    it("has a skip link to the main landmark", async () => {
      at("/");
      await screen.findByRole("heading", { name: "Workspace" });
      expect(screen.getByRole("link", { name: "Skip to content" })).toHaveAttribute("href", "#main");
      expect(document.getElementById("main")).toBeInTheDocument();
    });
  });

  describe("theme", () => {
    it("is a labelled menu with System, Light and Dark", async () => {
      const user = userEvent.setup();
      at("/");
      await screen.findByRole("heading", { name: "Workspace" });
      const btn = screen.getByRole("button", { name: "Theme: System" });
      expect(btn).toHaveTextContent("Theme: System");
      await user.click(btn);
      expect(screen.getAllByRole("menuitem").map((m) => m.textContent)).toEqual(["System", "Light", "Dark"]);
      await user.click(screen.getByRole("menuitem", { name: "Dark" }));
      expect(document.documentElement).toHaveAttribute("data-theme", "dark");
      expect(screen.getByRole("button", { name: "Theme: Dark" })).toBeInTheDocument();
      document.documentElement.removeAttribute("data-theme");
    });
  });

  describe("keyboard", () => {
    it("[ toggles the sidebar", async () => {
      at("/");
      await screen.findByRole("heading", { name: "Workspace" });
      fireEvent.keyDown(document.body, { key: "[" });
      expect(shell()).toHaveAttribute("data-collapsed", "true");
      fireEvent.keyDown(document.body, { key: "[" });
      expect(shell()).toHaveAttribute("data-collapsed", "false");
    });

    it("/ and Ctrl+K focus the idea switcher; typing in a field is left alone", async () => {
      at("/ideas/example-idea/report");
      await screen.findByRole("heading", { name: "Report" });
      const sw = await screen.findByRole("button", { name: /A marketplace for renting/ });
      fireEvent.keyDown(document.body, { key: "/" });
      await waitFor(() => expect(sw).toHaveFocus());
      (document.activeElement as HTMLElement).blur();
      fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
      await waitFor(() => expect(sw).toHaveFocus());
      const input = document.createElement("input");
      document.body.append(input);
      input.focus();
      fireEvent.keyDown(input, { key: "[" });
      expect(shell()).toHaveAttribute("data-collapsed", "false");
      input.remove();
    });

    it("on a small screen the shortcuts open the drawer", async () => {
      stubMedia(NARROW);
      at("/");
      await screen.findByRole("heading", { name: "Workspace" });
      fireEvent.keyDown(document.body, { key: "[" });
      expect(frame()).toHaveAttribute("data-sidebar-open", "true");
      fireEvent.keyDown(document.body, { key: "[" });
      expect(frame()).toHaveAttribute("data-sidebar-open", "false");
      await act(async () => {
        fireEvent.keyDown(document.body, { key: "k", metaKey: true });
      });
      expect(frame()).toHaveAttribute("data-sidebar-open", "true");
      await waitFor(() => expect(screen.getByRole("button", { name: /Select idea|Loading idea/ })).toHaveFocus());
    });
  });
});
