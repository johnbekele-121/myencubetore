import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { ToastProvider } from "@mye/ui";
import { describe, expect, it } from "vitest";
import { createApi } from "../../api/client";
import { makeSettingsView } from "../../test/fixtures";
import { json, mockFetch, type Handler } from "../../test/mockFetch";
import { SettingsScreen } from "./index";

const KEY = "sk-test-0000000000000000";

const envProvider = {
  id: "env-provider",
  name: "Env provider",
  protocol: "anthropic" as const,
  baseUrl: "https://env.example.com",
  hasKey: true,
  keyLast4: "1111",
  models: [],
  toolMode: "auto" as const,
  origin: "env" as const,
};

function setup(routes: Record<string, Handler> = {}, view = makeSettingsView()) {
  const fetch = mockFetch({ "GET /v1/settings": () => view, ...routes });
  render(
    <ToastProvider>
      <SettingsScreen api={createApi({ fetch })} />
    </ToastProvider>,
  );
  return { fetch, user: userEvent.setup() };
}

const withEnv = () => {
  const v = makeSettingsView();
  v.providers = [...v.providers, envProvider];
  return v;
};
const bodyOf = (f: ReturnType<typeof mockFetch>, method: string, path: string) => f.calls.find((c) => c.method === method && c.url === path)?.body as Record<string, unknown>;

describe("settings screen", () => {
  it("lists env and saved providers; keys only as last4", async () => {
    setup({}, withEnv());
    const table = await screen.findByRole("region", { name: "Provider list" });
    expect(within(table).getByRole("rowheader", { name: "Example provider" })).toBeInTheDocument();
    expect(within(table).getByRole("rowheader", { name: /Env provider/ })).toBeInTheDocument();
    expect(screen.getByText("From environment, read-only")).toBeInTheDocument();
    expect(within(table).getByText("Anthropic")).toBeInTheDocument();
    expect(screen.getByText("•••• 0000")).toBeInTheDocument();
    expect(screen.getByText("•••• 1111")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Override Env provider" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete Env provider" })).toBeNull();
  });

  it("shows an error state when loading fails", async () => {
    setup({ "GET /v1/settings": () => json({ error: "boom", messages: ["settings unavailable"] }, 500) });
    expect(await screen.findByText("settings unavailable")).toBeInTheDocument();
  });

  it("adds a provider with the right body and never shows the key afterwards", async () => {
    const { fetch, user } = setup({ "POST /v1/settings/providers": () => makeSettingsView() });
    await user.click(await screen.findByRole("button", { name: "Add provider" }));
    const dlg = within(screen.getByRole("dialog"));
    await user.type(dlg.getByLabelText("Name"), "My gateway");
    await user.type(dlg.getByLabelText("ID"), "my-gateway");
    await user.type(dlg.getByLabelText("Base URL"), "https://gw.example.com/v1");
    const key = dlg.getByLabelText("API key");
    expect(key).toHaveAttribute("type", "password");
    expect(key).toHaveAttribute("autocomplete", "off");
    await user.type(key, KEY);
    await user.click(dlg.getByRole("button", { name: "Add model" }));
    await user.type(dlg.getByLabelText("Model 1 id"), "m-1");
    await user.type(dlg.getByLabelText("Model 1 input price"), "3");
    await user.click(dlg.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(bodyOf(fetch, "POST", "/v1/settings/providers")).toEqual({
      id: "my-gateway",
      name: "My gateway",
      protocol: "openai",
      baseUrl: "https://gw.example.com/v1",
      toolMode: "auto",
      apiKey: KEY,
      models: [{ id: "m-1", tools: "unknown", streaming: true, priceIn: 3 }],
    });
    expect(document.body.textContent).not.toContain(KEY);
    expect(fetch.calls.every((c) => !c.url.includes(KEY))).toBe(true);
    // reopening shows an empty key field
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    expect(screen.getByLabelText("API key")).toHaveValue("");
  });

  it("validates the base URL client-side", async () => {
    const { fetch, user } = setup();
    await user.click(await screen.findByRole("button", { name: "Add provider" }));
    const dlg = within(screen.getByRole("dialog"));
    await user.type(dlg.getByLabelText("Name"), "Plain");
    await user.type(dlg.getByLabelText("ID"), "plain");
    await user.type(dlg.getByLabelText("Base URL"), "http://example.com");
    await user.click(dlg.getByRole("button", { name: "Save provider" }));
    expect(await dlg.findByText(/https, or http only for localhost/, { selector: "li" })).toBeInTheDocument();
    expect(fetch.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("edit without a key omits apiKey; a retarget 422 message is shown", async () => {
    let n = 0;
    const { fetch, user } = setup({
      "PUT /v1/settings/providers/example-provider": () => (++n === 1 ? makeSettingsView() : json({ error: "invalid", messages: ["re-enter the API key when changing the URL or protocol"] }, 422)),
    });
    await user.click(await screen.findByRole("button", { name: "Edit Example provider" }));
    let dlg = within(screen.getByRole("dialog"));
    expect(dlg.getByLabelText("API key")).toHaveValue("");
    expect(dlg.queryByLabelText("ID")).toBeNull();
    await user.clear(dlg.getByLabelText("Name"));
    await user.type(dlg.getByLabelText("Name"), "Renamed");
    await user.click(dlg.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const body = bodyOf(fetch, "PUT", "/v1/settings/providers/example-provider");
    expect(body).not.toHaveProperty("apiKey");
    expect(body).not.toHaveProperty("headers");
    expect(body).toMatchObject({ name: "Renamed", baseUrl: "https://llm.example.com/v1" });

    await user.click(screen.getByRole("button", { name: "Edit Example provider" }));
    dlg = within(screen.getByRole("dialog"));
    await user.clear(dlg.getByLabelText("Base URL"));
    await user.type(dlg.getByLabelText("Base URL"), "https://other.example.com/v1");
    await user.click(dlg.getByRole("button", { name: "Save provider" }));
    expect(await dlg.findByText("re-enter the API key when changing the URL or protocol")).toBeInTheDocument();
  });

  it("test connection renders ok and error results and disables while testing", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => (release = r));
    let call = 0;
    const { user } = setup(
      {
        "POST /v1/settings/providers/example-provider/test": async () => {
          call += 1;
          if (call === 1) {
            await gate;
            return { ok: true, latencyMs: 123, models: [{ id: "m-a", tools: "native", streaming: true }, { id: "m-b", tools: "json", streaming: true }] };
          }
          return { ok: false, latencyMs: 9, models: [], error: { code: "auth", message: "key rejected" } };
        },
      },
      makeSettingsView(),
    );
    const btn = await screen.findByRole("button", { name: "Test connection" });
    expect(btn).toHaveAttribute("data-anchor", "btn:test-connection:example-provider");
    await user.click(btn);
    expect(btn).toBeDisabled();
    expect(screen.getByText(/Testing connection/)).toBeInTheDocument();
    release?.();
    expect(await screen.findByText("Connection ok")).toBeInTheDocument();
    expect(screen.getByText("Connected")).toBeInTheDocument();
    expect(screen.getByText("Models found")).toBeInTheDocument();
    expect(screen.getByText("native, json")).toBeInTheDocument();
    expect(screen.getByText("123 ms")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText("Failed: auth")).toBeInTheDocument();
    expect(screen.getByText("key rejected")).toBeInTheDocument();
  });

  it("delete asks for confirmation and shows 409 messages", async () => {
    const { fetch, user } = setup({
      "DELETE /v1/settings/providers/example-provider": () => json({ error: "conflict", messages: ["provider example-provider is used by tiers: fast, deep"] }, 409),
    });
    await user.click(await screen.findByRole("button", { name: "Delete Example provider" }));
    expect(fetch.calls.some((c) => c.method === "DELETE")).toBe(false);
    const dlg = within(screen.getByRole("dialog"));
    await user.click(dlg.getByRole("button", { name: "Delete provider" }));
    expect(await dlg.findByText("provider example-provider is used by tiers: fast, deep")).toBeInTheDocument();
  });

  it("saves tiers with a fallback", async () => {
    const view = makeSettingsView();
    const other = { ...envProvider, origin: "saved" as const, models: [{ id: "other-model", tools: "json" as const, streaming: true }] };
    view.providers = [...view.providers, other];
    const { fetch, user } = setup({ "PUT /v1/settings/tiers": () => view }, view);
    const save = await screen.findByRole("button", { name: "Save settings" });
    expect(save).toHaveAttribute("data-anchor", "btn:save-settings");
    expect(save).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Add fallback for the fast tier" }));
    await user.selectOptions(screen.getByLabelText("fast fallback 1 provider"), "env-provider");
    expect(screen.getByLabelText("fast fallback 1 model")).toHaveValue("other-model");
    await user.click(save);
    await waitFor(() => expect(fetch.calls.some((c) => c.method === "PUT" && c.url === "/v1/settings/tiers")).toBe(true));
    const body = bodyOf(fetch, "PUT", "/v1/settings/tiers") as { fast: { fallbacks: unknown[] } };
    expect(body.fast.fallbacks).toEqual([{ providerId: "env-provider", model: "other-model" }]);
    expect(await screen.findByText(/Saved tiers/)).toBeInTheDocument();
  });

  it("shows the search key field only for brave/tavily, sends it, and forgets it", async () => {
    const { fetch, user } = setup({ "PUT /v1/settings/search": () => makeSettingsView({ search: { backend: "brave", hasKey: true, keyLast4: "0000" } }) });
    const select = await screen.findByLabelText("Backend");
    expect(screen.queryByLabelText("Search API key")).toBeNull();
    await user.selectOptions(select, "native");
    expect(screen.queryByLabelText("Search API key")).toBeNull();
    await user.selectOptions(select, "brave");
    const key = screen.getByLabelText("Search API key");
    expect(key).toHaveAttribute("type", "password");
    await user.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("An API key is required for brave.")).toBeInTheDocument();
    await user.type(key, KEY);
    await user.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(bodyOf(fetch, "PUT", "/v1/settings/search")).toEqual({ backend: "brave", apiKey: KEY }));
    await screen.findByText(/Saved search/);
    expect(screen.getByLabelText("Search API key")).toHaveValue("");
    expect(document.body.textContent).not.toContain(KEY);
  });

  it("validates and saves limits, showing server messages on failure", async () => {
    const { fetch, user } = setup({ "PUT /v1/settings/limits": () => json({ error: "invalid", messages: ["maxRuns: too high"] }, 422) });
    const conc = await screen.findByLabelText("Max concurrency");
    await user.clear(conc);
    await user.type(conc, "50");
    await user.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("Max concurrency must be a whole number from 1 to 20.")).toBeInTheDocument();
    expect(fetch.calls.some((c) => c.method === "PUT")).toBe(false);
    await user.clear(conc);
    await user.type(conc, "4");
    await user.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("Limits: maxRuns: too high")).toBeInTheDocument();
    expect(bodyOf(fetch, "PUT", "/v1/settings/limits")).toEqual({ maxConcurrency: 4, dailyTokenBudget: 0, maxRuns: 5 });
  });

  it("keeps the failed section's error and draft on partial failure", async () => {
    const view = makeSettingsView();
    const other = { ...envProvider, origin: "saved" as const, models: [{ id: "other-model", tools: "json" as const, streaming: true }] };
    view.providers = [...view.providers, other];
    const { user } = setup(
      { "PUT /v1/settings/tiers": () => view, "PUT /v1/settings/limits": () => json({ error: "invalid", messages: ["maxRuns: too high"] }, 422) },
      view,
    );
    await user.click(await screen.findByRole("button", { name: "Add fallback for the fast tier" }));
    const conc = screen.getByLabelText("Max concurrency");
    await user.clear(conc);
    await user.type(conc, "4");
    await user.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText(/Saved tiers/)).toBeInTheDocument();
    expect(await screen.findByText("Limits: maxRuns: too high")).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByText("Limits: maxRuns: too high")).toBeInTheDocument();
    expect(screen.getByLabelText("Max concurrency")).toHaveValue("4");
  });

  it("adding a provider does not wipe an unsaved limits edit", async () => {
    let added = false;
    const withNew = () => {
      const v = makeSettingsView();
      v.providers = [...v.providers, { ...envProvider, origin: "saved" as const, id: "my-gateway", name: "My gateway", hasKey: true }];
      return v;
    };
    const { user } = setup({
      "GET /v1/settings": () => (added ? withNew() : makeSettingsView()),
      "POST /v1/settings/providers": () => {
        added = true;
        return withNew();
      },
    });
    const conc = await screen.findByLabelText("Max concurrency");
    await user.clear(conc);
    await user.type(conc, "7");
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    const dlg = within(screen.getByRole("dialog"));
    await user.type(dlg.getByLabelText("Name"), "My gateway");
    await user.type(dlg.getByLabelText("ID"), "my-gateway");
    await user.type(dlg.getByLabelText("Base URL"), "https://gw.example.com/v1");
    await user.type(dlg.getByLabelText("API key"), KEY);
    await user.click(dlg.getByRole("button", { name: "Add model" }));
    await user.type(dlg.getByLabelText("Model 1 id"), "m-1");
    await user.click(dlg.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("rowheader", { name: "My gateway" })).toBeInTheDocument();
    expect(screen.getByLabelText("Max concurrency")).toHaveValue("7");
  });
});

describe("settings save bar", () => {
  it("shows Unsaved changes, and Discard asks first then restores the saved value", async () => {
    const { user } = setup();
    expect(await screen.findByText("All changes saved")).toBeInTheDocument();
    const conc = screen.getByLabelText("Max concurrency");
    const before = (conc as HTMLInputElement).value;
    await user.clear(conc);
    await user.type(conc, "9");
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Discard" }));
    const dlg = within(screen.getByRole("dialog"));
    await user.click(dlg.getByRole("button", { name: "Cancel" }));
    expect(screen.getByLabelText("Max concurrency")).toHaveValue("9");
    await user.click(screen.getByRole("button", { name: "Discard" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Discard changes" }));
    expect(screen.getByLabelText("Max concurrency")).toHaveValue(before);
    expect(screen.getByText("All changes saved")).toBeInTheDocument();
  });

  it("reports dirtiness and keeps key inputs out of storage", async () => {
    const seen: boolean[] = [];
    const fetch = mockFetch({ "GET /v1/settings": () => makeSettingsView() });
    render(
      <ToastProvider>
        <SettingsScreen api={createApi({ fetch })} onDirtyChange={(d) => seen.push(d)} />
      </ToastProvider>,
    );
    const user = userEvent.setup();
    const conc = await screen.findByLabelText("Max concurrency");
    await user.type(conc, "1");
    expect(seen).toContain(true);
    await user.selectOptions(screen.getByLabelText("Backend"), "brave");
    await user.type(screen.getByLabelText("Search API key"), KEY);
    expect(sessionStorage.length).toBe(0);
    expect(window.location.href).not.toContain(KEY);
  });
});
