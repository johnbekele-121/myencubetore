import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, PDFStream, PDFString, PDFHexString } from "pdf-lib";

/** Test-only text and link extraction: decodes the content streams and maps glyph ids back through each font's ToUnicode CMap. */
export interface Extracted {
  pages: string[];
  links: string[];
  linkPages: number[];
}

const text = (b: Uint8Array) => Buffer.from(b).toString("latin1");
const u16 = (h: string) => {
  let out = "";
  for (let i = 0; i < h.length; i += 4) out += String.fromCharCode(Number.parseInt(h.slice(i, i + 4), 16));
  return out;
};

function parseCMap(src: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const block of src.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) map.set(Number.parseInt(m[1]!, 16), u16(m[2]!));
  }
  for (const block of src.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      const lo = Number.parseInt(m[1]!, 16);
      const hi = Number.parseInt(m[2]!, 16);
      const start = Number.parseInt(m[3]!, 16);
      for (let g = lo; g <= hi; g++) map.set(g, String.fromCharCode(start + g - lo));
    }
  }
  return map;
}

export async function extract(bytes: Uint8Array): Promise<Extracted> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const out: Extracted = { pages: [], links: [], linkPages: [] };
  doc.getPages().forEach((page, pageNo) => {
    const ctx = doc.context;
    const fonts = page.node.Resources()!.lookup(PDFName.of("Font"), PDFDict);
    const cmaps = new Map<string, Map<number, string>>();
    for (const [name] of fonts.entries()) {
      const f = fonts.lookup(name, PDFDict);
      const tu = f.lookup(PDFName.of("ToUnicode"), PDFStream);
      cmaps.set(name.asString(), parseCMap(text(decodePDFRawStream(tu as unknown as PDFRawStream).decode())));
    }
    const contents = page.node.Contents();
    const refs = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : [];
    let stream = "";
    for (const r of refs) stream += `${text(decodePDFRawStream(ctx.lookup(r as PDFRef) as PDFRawStream).decode())}\n`;
    let cur = new Map<number, string>();
    const parts: string[] = [];
    for (const m of stream.matchAll(/(\/\S+)\s+[\d.]+\s+Tf|<([0-9a-fA-F]+)>\s*Tj/g)) {
      if (m[1]) cur = cmaps.get(m[1]) ?? new Map();
      else {
        const h = m[2]!;
        let s = "";
        for (let i = 0; i < h.length; i += 4) s += cur.get(Number.parseInt(h.slice(i, i + 4), 16)) ?? "";
        parts.push(s);
      }
    }
    out.pages.push(parts.join(" ").replace(/\s+/g, " ").trim());
    const annots = page.node.Annots();
    for (const a of annots?.asArray() ?? []) {
      const d = ctx.lookup(a, PDFDict);
      const act = d.lookup(PDFName.of("A"), PDFDict);
      const uri = act.lookup(PDFName.of("URI"));
      if (uri instanceof PDFString || uri instanceof PDFHexString) {
        out.links.push(uri.decodeText());
        out.linkPages.push(pageNo);
      }
    }
  });
  return out;
}
