import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";

export interface Ctx {
  route: string;
  width: number;
  theme: "light" | "dark";
}
export const label = (c: Ctx): string => `[${c.route} @${c.width} ${c.theme}]`;

const INTERACTIVE = 'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="switch"], [role="menuitem"]';

/** Everything runs in the page so selectors, visibility and layout are the browser's own. */
interface PageReport {
  overflowDoc: number;
  overflowMain: number;
  h1: number;
  unnamed: string[];
  small: string[];
}

export async function inspect(page: Page, small: boolean): Promise<PageReport> {
  return page.evaluate(
    ({ sel, small }) => {
      const visible = (el: Element): boolean => {
        const h = el as HTMLElement;
        if (typeof h.checkVisibility === "function" && !h.checkVisibility({ visibilityProperty: true })) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const css = (el: Element): string => {
        const parts: string[] = [];
        let cur: Element | null = el;
        while (cur && cur !== document.body && parts.length < 4) {
          const a = cur.getAttribute("data-anchor");
          const cls = [...cur.classList].slice(0, 2).join(".");
          parts.unshift(cur.id ? `#${cur.id}` : a ? `${cur.tagName.toLowerCase()}[data-anchor="${a}"]` : `${cur.tagName.toLowerCase()}${cls ? "." + cls : ""}`);
          if (cur.id || a) break;
          cur = cur.parentElement;
        }
        const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 30);
        return `${parts.join(" > ")}${text ? ` "${text}"` : ""}`;
      };
      const text = (el: Element | null): string => (el ? (el as HTMLElement).innerText ?? el.textContent ?? "" : "").trim();
      const name = (el: Element): string => {
        const aria = el.getAttribute("aria-label")?.trim();
        if (aria) return aria;
        const by = el.getAttribute("aria-labelledby");
        if (by) {
          const t = by.split(/\s+/).map((id) => text(document.getElementById(id))).join(" ").trim();
          if (t) return t;
        }
        const labels = (el as HTMLInputElement).labels;
        if (labels && [...labels].some((l) => text(l))) return "label";
        const inp = el as HTMLInputElement;
        if (el.tagName === "INPUT" && ["button", "submit", "reset"].includes(inp.type) && inp.value) return inp.value;
        if (el.getAttribute("title")?.trim()) return "title";
        if (el.tagName !== "INPUT" && el.tagName !== "SELECT" && el.tagName !== "TEXTAREA") {
          if (text(el)) return "text";
          const img = el.querySelector("img[alt]:not([alt=''])");
          if (img) return "alt";
          const svg = el.querySelector("svg title, svg[aria-label]");
          if (svg) return "svg";
        }
        return "";
      };
      const inlineInText = (el: Element): boolean => {
        if (el.tagName !== "A") return false;
        const p = el.parentElement;
        if (!p || getComputedStyle(el).display !== "inline") return false;
        return [...p.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? "").trim().length > 0);
      };
      const unnamed: string[] = [];
      const tiny: string[] = [];
      for (const el of document.querySelectorAll(sel)) {
        if (!visible(el)) continue;
        if (!name(el)) unnamed.push(css(el));
        if (small && !inlineInText(el)) {
          const r = el.getBoundingClientRect();
          if (r.width < 24 || r.height < 24) tiny.push(`${css(el)} ${Math.round(r.width)}x${Math.round(r.height)}`);
        }
      }
      const main = document.querySelector(".mye-frame-main");
      const se = document.scrollingElement ?? document.documentElement;
      return {
        overflowDoc: se.scrollWidth - window.innerWidth,
        overflowMain: main ? main.scrollWidth - main.clientWidth : 0,
        h1: [...document.querySelectorAll("h1")].filter(visible).length,
        unnamed,
        small: tiny,
      };
    },
    { sel: INTERACTIVE, small },
  );
}

/** Returns one line per failed rule, each starting with the route, width and theme. */
export async function responsiveProblems(page: Page, c: Ctx): Promise<string[]> {
  const r = await inspect(page, c.width <= 390);
  const l = label(c);
  const out: string[] = [];
  if (r.overflowDoc > 1) out.push(`${l} overflow: page scrollWidth exceeds viewport by ${r.overflowDoc}px`);
  if (r.overflowMain > 1) out.push(`${l} overflow: .mye-frame-main scrollWidth exceeds clientWidth by ${r.overflowMain}px`);
  if (r.h1 !== 1) out.push(`${l} h1: expected exactly 1 visible h1, found ${r.h1}`);
  for (const s of r.unnamed) out.push(`${l} name: no accessible name: ${s}`);
  for (const s of r.small) out.push(`${l} target: smaller than 24x24 px: ${s}`);
  return out;
}

export async function axeProblems(page: Page, c: Ctx): Promise<string[]> {
  const res = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const l = label(c);
  return res.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .flatMap((v) => v.nodes.map((n) => `${l} axe ${v.id} (${v.impact}): ${n.target.join(" ")} | ${(n.failureSummary ?? "").split("\n")[1]?.trim() ?? v.help}`));
}
