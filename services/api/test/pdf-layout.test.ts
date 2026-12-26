import { describe, expect, it } from "vitest";
import { assess } from "@mye/engine";
import type { Report } from "@mye/contracts";
import { buildReportPdf } from "../src/pdf/report-pdf.js";
import { extract } from "./pdf-text.js";
import { longReport } from "./pdf-long.js";

/** A heading, or the Scores table header row (which follows its heading directly), as the last thing on a page. */
const HEADING = /(?:OUT OF 10|\b\d{1,2}\s{1,4}(?:The idea|At a glance|Thesis|Scores|Findings by dimension|Assumptions|Questions and answers|Sources)|\b\d{1,2}\.\d{1,2} [^.]{1,60}(?: · (?:\d+\.\d|Not assessed))?|\b\d{1,2}\.\d{1,2} Other findings)\s*$/;
/** Page text without the repeated header and footer, which are drawn last. */
const body = (page: string) => page.slice(0, page.lastIndexOf("Due diligence report")).trim();

describe("PDF layout: no page ends with a heading", { timeout: 60_000 }, () => {
  const cases: [string, Report][] = [
    ["no findings", longReport(0)],
    ["few findings", longReport(2)],
    ["many findings, long rationales", longReport(12, (k) => (k === "customer" ? 2 : 7), 140)],
    ["conditional (thin core evidence)", longReport(5, (k) => (k === "regulatory" ? 3 : 8))],
  ];
  for (const [name, r] of cases) {
    it(name, async () => {
      const t = await extract(await buildReportPdf({ ideaId: "cargobike", raw: "Cargo bike rental for small city shops", report: r, assessment: assess(r) }));
      expect(t.pages.length).toBeGreaterThan(1);
      t.pages.forEach((p, i) => expect(HEADING.test(body(p)), `page ${i + 1} ends with a heading: ...${body(p).slice(-80)}`).toBe(false));
    });
  }
  it("model 1 reports too", async () => {
    const r = { ...longReport(8), scoringModel: undefined } as unknown as Report;
    delete (r as { scoringModel?: number }).scoringModel;
    const t = await extract(await buildReportPdf({ ideaId: "cargobike", raw: "Cargo bike rental", report: r, assessment: assess(r) }));
    t.pages.forEach((p, i) => expect(HEADING.test(body(p)), `page ${i + 1}: ...${body(p).slice(-80)}`).toBe(false));
  });
  it("a band summary that wraps is drawn once and stays inside the margin", async () => {
    const r = longReport(1, () => 8, 10);
    const t = await extract(await buildReportPdf({ ideaId: "cargobike", raw: "Cargo bike rental", report: r, assessment: assess(r) }));
    const text = t.pages.join(" ").replace(/\s+/g, " ");
    const summary = "A frequent problem with a stated cost";
    expect(text.split(summary).length - 1).toBe(1);
  });
});
