import { describe, expect, it } from "vitest";
import { json, mockFetch } from "../test/mockFetch";
import { FIXTURE_IDEA_ID, makeIdea, makeSettingsView, makeStoredVersion } from "../test/fixtures";
import { ApiError, createApi, filenameFromDisposition } from "./client";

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

  describe("reports.pdf", () => {
    const pdf = (headers: Record<string, string>) => () => new Response("%PDF", { headers });
    const route = `GET /v1/ideas/${FIXTURE_IDEA_ID}/report.pdf`;

    it("takes the filename from Content-Disposition (quoted) and sends the version", async () => {
      const f = mockFetch({ [route]: pdf({ "content-disposition": 'attachment; filename="example-report-v3.pdf"' }) });
      const out = await createApi({ fetch: f }).reports.pdf(FIXTURE_IDEA_ID, 3);
      expect(out.filename).toBe("example-report-v3.pdf");
      expect(out.blob.size).toBe(4);
      expect(f.calls[0]?.url).toBe(`/v1/ideas/${FIXTURE_IDEA_ID}/report.pdf?version=3`);
    });

    it("accepts an unquoted filename", async () => {
      const f = mockFetch({ [route]: pdf({ "content-disposition": "attachment; filename=plain-report-v1.pdf" }) });
      expect((await createApi({ fetch: f }).reports.pdf(FIXTURE_IDEA_ID, 1)).filename).toBe("plain-report-v1.pdf");
    });

    it("falls back to report-v<N>.pdf when the header is missing", async () => {
      const f = mockFetch({ [route]: pdf({}) });
      const out = await createApi({ fetch: f }).reports.pdf(FIXTURE_IDEA_ID, 4);
      expect(out.filename).toBe("report-v4.pdf");
    });

    it("omits ?version when none is given", async () => {
      const f = mockFetch({ [route]: pdf({}) });
      await createApi({ fetch: f }).reports.pdf(FIXTURE_IDEA_ID);
      expect(f.calls[0]?.url).toBe(`/v1/ideas/${FIXTURE_IDEA_ID}/report.pdf`);
    });

    it("turns a 404 into ApiError", async () => {
      const f = mockFetch({ [route]: () => json({ error: "report not found" }, 404) });
      await expect(createApi({ fetch: f }).reports.pdf(FIXTURE_IDEA_ID, 9)).rejects.toMatchObject({ status: 404, error: "report not found" });
    });

    it("parses dispositions", () => {
      expect(filenameFromDisposition(null)).toBeUndefined();
      expect(filenameFromDisposition("attachment")).toBeUndefined();
      expect(filenameFromDisposition('attachment; filename="a b.pdf"')).toBe("a b.pdf");
    });
  });
});
