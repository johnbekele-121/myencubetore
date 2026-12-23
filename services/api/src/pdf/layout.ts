import { PDFString, type PDFDocument, type PDFFont, type PDFPage, rgb, type Color } from "pdf-lib";

/**
 * Small page-layout helper on top of pdf-lib: greedy word wrapping over styled segments, a cursor that
 * breaks pages, bullets with a hanging indent, and keep-together blocks. All text it draws has already
 * been cleaned by `makeText`, so the glyph lookup never fails.
 */

export type FontKey = "regular" | "bold" | "italic";
export type Rgb = readonly [number, number, number];

export const hex = (h: string): Rgb => [Number.parseInt(h.slice(1, 3), 16) / 255, Number.parseInt(h.slice(3, 5), 16) / 255, Number.parseInt(h.slice(5, 7), 16) / 255];
const color = (c: Rgb): Color => rgb(c[0], c[1], c[2]);

export interface Seg {
  text: string;
  font: FontKey;
  size: number;
  color: Rgb;
  /** Background chip colour; the chip is `pad` wider on each side. */
  bg?: Rgb;
  pad?: number;
  /** Never break inside this segment (chips). */
  nowrap?: boolean;
  /** Raised baseline (superscript-style references). */
  rise?: number;
  underline?: boolean;
  /** Absolute http(s) URL to attach as a link annotation. */
  link?: string;
}

export interface Item {
  seg: Seg;
  text: string;
  width: number;
}
export interface Line {
  items: Item[];
  width: number;
  height: number;
}
export type Measure = (text: string, font: FontKey, size: number) => number;

export const LINE_HEIGHT = 1.45;

interface Piece {
  seg: Seg;
  text: string;
  width: number;
}
const SPACE = /^\s+$/;

/** Greedy wrap of styled segments to `maxWidth`. Pure: widths come from `measure`. Never returns an empty list. */
export function wrapSegments(segs: readonly Seg[], maxWidth: number, measure: Measure): Line[] {
  const w = (s: Seg, t: string) => measure(t, s.font, s.size) + (s.nowrap && s.pad ? 2 * s.pad : 0);
  // words: runs of non-space pieces, possibly spanning segments ("[1]" next to "[4]" stay together)
  const tokens: Piece[][] = [];
  let open: Piece[] | null = null;
  for (const seg of segs) {
    const parts = seg.nowrap ? [seg.text] : seg.text.split(/(\s+)/).filter((p) => p !== "");
    for (const p of parts) {
      if (!seg.nowrap && SPACE.test(p)) {
        tokens.push([{ seg, text: " ", width: w(seg, " ") }]);
        open = null;
      } else {
        const piece = { seg, text: p, width: w(seg, p) };
        if (open) open.push(piece);
        else tokens.push((open = [piece]));
      }
    }
  }

  const lines: Line[] = [];
  let cur: Item[] = [];
  let curW = 0;
  const push = (seg: Seg, text: string, width: number) => {
    const last = cur[cur.length - 1];
    if (last && last.seg === seg && !seg.nowrap) {
      last.text += text;
      last.width += width;
    } else cur.push({ seg, text, width });
    curW += width;
  };
  const flush = () => {
    while (cur.length) {
      const last = cur[cur.length - 1]!;
      const trimmed = last.text.replace(/\s+$/, "");
      if (trimmed === last.text) break;
      curW -= last.width;
      if (!trimmed) {
        cur.pop();
        continue;
      }
      last.text = trimmed;
      last.width = w(last.seg, trimmed);
      curW += last.width;
      break;
    }
    if (cur.length) {
      const size = Math.max(...cur.map((i) => i.seg.size));
      lines.push({ items: cur, width: curW, height: size * LINE_HEIGHT });
    }
    cur = [];
    curW = 0;
  };

  for (const tok of tokens) {
    const isSpace = tok.length === 1 && tok[0]!.text === " " && SPACE.test(tok[0]!.text);
    const tw = tok.reduce((a, p) => a + p.width, 0);
    if (isSpace) {
      if (cur.length) push(tok[0]!.seg, " ", tok[0]!.width);
      continue;
    }
    if (cur.length && curW + tw > maxWidth) flush();
    if (tw <= maxWidth) {
      for (const p of tok) push(p.seg, p.text, p.width);
      continue;
    }
    // a single token wider than the line: break between characters
    for (const p of tok) {
      for (const ch of p.seg.nowrap ? [p.text] : Array.from(p.text)) {
        const cw = p.seg.nowrap ? p.width : w(p.seg, ch);
        if (cur.length && curW + cw > maxWidth) flush();
        push(p.seg, ch, cw);
      }
    }
  }
  flush();
  if (!lines.length) {
    const size = segs[0]?.size ?? 10;
    lines.push({ items: [], width: 0, height: size * LINE_HEIGHT });
  }
  return lines;
}

export const heightOf = (lines: readonly Line[]): number => lines.reduce((a, l) => a + l.height, 0);

export interface PageGeometry {
  width: number;
  height: number;
  margin: number;
  /** Space reserved above/below the content area for the repeated header and footer. */
  top: number;
  bottom: number;
}

export class Doc {
  readonly pages: PDFPage[] = [];
  private page!: PDFPage;
  /** Distance from the top of the page to the next free line. */
  y = 0;
  private readonly fonts: Record<FontKey, PDFFont>;

  constructor(
    readonly pdf: PDFDocument,
    fonts: Record<FontKey, PDFFont>,
    readonly geo: PageGeometry,
  ) {
    this.fonts = fonts;
    this.newPage();
  }

  readonly measure: Measure = (text, font, size) => this.fonts[font].widthOfTextAtSize(text, size);

  get contentWidth(): number {
    return this.geo.width - 2 * this.geo.margin;
  }
  get left(): number {
    return this.geo.margin;
  }
  private get limit(): number {
    return this.geo.height - this.geo.bottom;
  }
  get remaining(): number {
    return this.limit - this.y;
  }

  newPage(): void {
    this.page = this.pdf.addPage([this.geo.width, this.geo.height]);
    this.pages.push(this.page);
    this.y = this.geo.top;
  }

  /** Starts a new page unless `h` points still fit. A block taller than a page is left to flow. */
  ensure(h: number): void {
    const room = this.limit - this.geo.top;
    if (this.y + h > this.limit && this.y > this.geo.top && h <= room) this.newPage();
  }
  space(h: number): void {
    if (this.y > this.geo.top) this.y += h;
  }

  wrap(segs: readonly Seg[], width: number): Line[] {
    return wrapSegments(segs, width, this.measure);
  }

  /** Draws lines at x, breaking pages between lines. Blocks shorter than a quarter page are kept whole. */
  draw(lines: readonly Line[], x: number, opts: { keepTogether?: boolean } = {}): void {
    const h = heightOf(lines);
    if (opts.keepTogether ?? h < (this.limit - this.geo.top) / 4) this.ensure(h);
    for (const line of lines) {
      if (this.y + line.height > this.limit && this.y > this.geo.top) this.newPage();
      this.drawLine(this.page, line, x, this.geo.height - this.y, line.height);
      this.y += line.height;
    }
  }

  /** One line of text at a fixed place (header, footer, table cells): `top` is the page-space y of the line top. */
  drawAt(page: PDFPage, segs: readonly Seg[], x: number, top: number, width = Infinity, align: "left" | "right" = "left"): void {
    const line = wrapSegments(segs, width, this.measure)[0]!;
    this.drawLine(page, line, align === "right" ? x - line.width : x, top, line.height);
  }

  /** Cell text wrapped to `width`, drawn from page-space `top`; returns the height used. */
  drawBlockAt(page: PDFPage, segs: readonly Seg[], x: number, top: number, width: number): number {
    let t = top;
    for (const line of wrapSegments(segs, width, this.measure)) {
      this.drawLine(page, line, x, t, line.height);
      t -= line.height;
    }
    return top - t;
  }

  currentPage(): PDFPage {
    return this.page;
  }
  /** Page-space y of the cursor. */
  get cursorTop(): number {
    return this.geo.height - this.y;
  }

  private drawLine(page: PDFPage, line: Line, x: number, top: number, height: number): void {
    const size = Math.max(0, ...line.items.map((i) => i.seg.size));
    const baseline = top - height / 2 - size * 0.33;
    let cx = x;
    for (const it of line.items) {
      const s = it.seg;
      const pad = s.nowrap && s.pad ? s.pad : 0;
      if (s.bg) page.drawRectangle({ x: cx, y: baseline - s.size * 0.28, width: it.width, height: s.size * 1.2, color: color(s.bg) });
      const tx = cx + pad;
      const ty = baseline + (s.rise ?? 0);
      if (it.text.trim() !== "") page.drawText(it.text, { x: tx, y: ty, size: s.size, font: this.fonts[s.font], color: color(s.color) });
      const tw = it.width - 2 * pad;
      if (s.underline) page.drawLine({ start: { x: tx, y: ty - 1.5 }, end: { x: tx + tw, y: ty - 1.5 }, thickness: 0.5, color: color(s.color) });
      if (s.link) this.addLink(page, s.link, tx, ty - s.size * 0.25, tw, s.size * 1.1);
      cx += it.width;
    }
  }

  private addLink(page: PDFPage, url: string, x: number, y: number, w: number, h: number): void {
    const ctx = this.pdf.context;
    const escaped = url.replace(/[\\()]/g, (c) => `\\${c}`);
    const annot = ctx.obj({
      Type: "Annot",
      Subtype: "Link",
      Rect: [x, y, x + w, y + h],
      Border: [0, 0, 0],
      A: ctx.obj({ Type: "Action", S: "URI", URI: PDFString.of(escaped) }),
    });
    page.node.addAnnot(ctx.register(annot));
  }
}
