import { render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { ToastProvider } from "@mye/ui";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it } from "vitest";
import { AppRoutes } from "./routes";

function Where() {
  const l = useLocation();
  return <p data-testid="where">{l.pathname + l.search}</p>;
}

const at = (path: string) =>
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={[path]}>
        <Where />
        <AppRoutes />
      </MemoryRouter>
    </ToastProvider>,
  );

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

  it("renders the workspace at / with idea-scoped nav disabled", async () => {
    at("/");
    expect(await screen.findByRole("heading", { name: "Workspace" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Agent desk/ })).toBeDisabled();
    for (const name of [/Prototype/, /Build plan/, /Launch/]) expect(screen.getByRole("button", { name })).toBeDisabled();
    expect(screen.queryByText("Soon")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Settings" })).toBeEnabled();
    expect(screen.getByRole("link", { name: "Profile" })).toHaveAttribute("href", "/profile");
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

  it("loads the chat panel lazily on first open, scoped to the current idea", async () => {
    const user = userEvent.setup();
    at("/ideas/example-idea/report");
    await screen.findByRole("heading", { name: "Report" });
    expect(screen.queryByTestId("chat-panel")).not.toBeInTheDocument();
    const toggle = document.querySelector('[data-anchor="btn:open-chat"]') as HTMLElement;
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
    const panel = await screen.findByTestId("chat-panel");
    expect(panel).toHaveTextContent("example-idea");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    await user.click(screen.getByRole("button", { name: "Close chat" }));
    expect(document.getElementById("chat-dock")).toHaveAttribute("hidden");
  });

  it("restores an open chat dock from ?chat=1, mirrors open and close in the URL, and keeps it open across navigation", async () => {
    const user = userEvent.setup();
    at("/ideas/example-idea/report?chat=1");
    expect(await screen.findByTestId("chat-panel")).toBeInTheDocument();
    expect(document.getElementById("chat-dock")).not.toHaveAttribute("hidden");
    await user.click(screen.getByRole("link", { name: "Versions" }));
    await screen.findByRole("heading", { name: "Versions" });
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/ideas/example-idea/versions?chat=1"));
    await user.click(screen.getByRole("button", { name: "Close chat" }));
    await waitFor(() => expect(screen.getByTestId("where")).not.toHaveTextContent("chat=1"));
    expect(document.getElementById("chat-dock")).toHaveAttribute("hidden");
  });
});
