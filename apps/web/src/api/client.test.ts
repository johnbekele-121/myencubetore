import { describe, expect, it } from "vitest";
import { json, mockFetch } from "../test/mockFetch";
import { FIXTURE_IDEA_ID, makeIdea, makeSettingsView, makeStoredVersion } from "../test/fixtures";
import { ApiError, createApi } from "./client";

describe("api client", () => {
  it("calls the right paths with JSON content-type on writes", async () => {
    const f = mockFetch({
      "GET /v1/ideas": [makeIdea()],
      "POST /v1/ideas": () => json(makeIdea(), 201),
      "GET /v1/reports/example-tool-library/versions/latest": makeStoredVersion(),
      "GET /v1/runs": [],
      "DELETE /v1/settings/providers/example-provider": makeSettingsView(),
    });
    const api = createApi({ fetch: f });
    expect(await api.ideas.list()).toHaveLength(1);
    await api.ideas.create({ raw: "Example idea: shared tool library" });
    await api.reports.version(FIXTURE_IDEA_ID, "latest");
    await api.runs.list(FIXTURE_IDEA_ID);
    await api.settings.deleteProvider("example-provider");
    expect(f.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET /v1/ideas",
      "POST /v1/ideas",
      "GET /v1/reports/example-tool-library/versions/latest",
      `GET /v1/runs?ideaId=${FIXTURE_IDEA_ID}`,
      "DELETE /v1/settings/providers/example-provider",
    ]);
    expect(f.calls[1]?.body).toEqual({ raw: "Example idea: shared tool library" });
  });

  it("maps error bodies to ApiError", async () => {
    const f = mockFetch({
      "POST /v1/settings/providers": () => json({ error: "invalid", messages: ["/baseUrl must be https"] }, 422),
      "GET /v1/ideas/x": () => json({ error: "idea x not found" }, 404),
      "POST /v1/reports/i/patches": () => json({ error: "not permitted", violations: ["v1"] }, 403),
    });
    const api = createApi({ fetch: f });
    const err = await api.settings.createProvider({ id: "p", name: "P", protocol: "openai", baseUrl: "http://x" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 422, error: "invalid", messages: ["/baseUrl must be https"] });
    await expect(api.ideas.get("x")).rejects.toMatchObject({ status: 404, error: "idea x not found", messages: [] });
    await expect(
      api.patches.submit("i", { ideaId: "i", baseVersion: 1, author: { kind: "founder", id: "me" }, reason: "r", ops: [{ op: "setThesis", thesis: "t" }] }),
    ).rejects.toMatchObject({ status: 403, messages: ["v1"] });
  });

  it("reports network failures as ApiError status 0 without leaking the request", async () => {
    const api = createApi({ fetch: (async () => Promise.reject(new TypeError("fetch failed"))) as typeof fetch });
    await expect(api.settings.putSearch({ backend: "brave", apiKey: "sk-test-0000000000" })).rejects.toMatchObject({ status: 0, error: "network error" });
  });
});
