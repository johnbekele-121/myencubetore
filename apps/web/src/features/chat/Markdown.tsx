import { Fragment, memo, useMemo, type ReactNode } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import type { PersonaCard, StoredVersion } from "../../api/client";
import { useRememberedIdea } from "../../app/useIdeaId";
import { anchorProps } from "../../anchors";
import { getQueryData } from "../../state/useQuery";
import { indexFindings, slug } from "../report/parts";

/**
 * Small, safe markdown renderer for chat replies. It only ever builds React elements (no raw HTML, no
 * dangerouslySetInnerHTML), and it tolerates partial input: an unclosed marker stays literal text until it closes.
 */

const MAX_LIST_DEPTH = 3;
const MAX_QUOTE_DEPTH = 3;

// ---------- inline ----------

const FINDING_ID = /^f-([a-z][a-z_]*)-(\d+)(?![\w-])/;
const URL_AT = /^https?:\/\/[^\s<>]+/;
const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);

/** http(s) only; anything else (javascript:, data:, relative) is not a link. */
export function safeUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="md-link" href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

/** Index of the closing single-char emphasis marker, or -1. Skips `**` pairs and code spans. */
function closeEmphasis(s: string, from: number, m: string): number {
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "`") {
      const end = s.indexOf("`", i + 1);
      if (end > 0) i = end;
      continue;
    }
    if (c !== m) continue;
    if (m === "*" && s[i + 1] === "*") {
      i++;
      continue;
    }
    if (isSpace(s[i - 1])) continue;
    if (m === "_" && isWord(s[i + 1])) continue;
    return i;
  }
  return -1;
}

export function renderInline(s: string, inLink = false): ReactNode[] {
  const out: ReactNode[] = [];
  let buf = "";
  let k = 0;
  const flush = () => {
    if (buf) out.push(buf);
    buf = "";
  };
  const push = (n: ReactNode) => {
    flush();
    out.push(<Fragment key={k++}>{n}</Fragment>);
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    const prev = s[i - 1];
    if (c === "\\" && i + 1 < s.length && /[\\`*_[\]()#>|~-]/.test(s[i + 1]!)) {
      buf += s[i + 1];
      i += 2;
      continue;
    }
    if (c === "\n") {
      push(<br />);
      i++;
      continue;
    }
    if (c === "`") {
      let n = 1;
      while (s[i + n] === "`") n++;
      const fence = "`".repeat(n);
      const end = s.indexOf(fence, i + n);
      if (end > i + n) {
        push(<code className="md-code">{s.slice(i + n, end)}</code>);
        i = end + n;
        continue;
      }
      buf += fence;
      i += n;
      continue;
    }
    if (c === "*" && s[i + 1] === "*") {
      const end = s.indexOf("**", i + 2);
      if (end > i + 2 && !isSpace(s[i + 2]) && !isSpace(s[end - 1])) {
        push(<strong>{renderInline(s.slice(i + 2, end), inLink)}</strong>);
        i = end + 2;
        continue;
      }
      buf += "**";
      i += 2;
      continue;
    }
    if ((c === "*" || c === "_") && !isSpace(s[i + 1]) && s[i + 1] !== c && !(c === "_" && (isWord(prev) || prev === "_"))) {
      const end = closeEmphasis(s, i + 1, c);
      if (end > i + 1) {
        push(<em>{renderInline(s.slice(i + 1, end), inLink)}</em>);
        i = end + 1;
        continue;
      }
    }
    if (c === "[" && !inLink) {
      const mid = s.indexOf("](", i + 1);
      const close = mid > 0 ? s.indexOf(")", mid + 2) : -1;
      if (mid > i + 1 && close > mid + 2) {
        const label = s.slice(i + 1, mid);
        const url = s.slice(mid + 2, close).trim();
        if (!/\s/.test(url) && !label.includes("[")) {
          const href = safeUrl(url);
          push(href ? <ExternalLink href={href}>{renderInline(label, true)}</ExternalLink> : <>{renderInline(label, true)}</>);
          i = close + 1;
          continue;
        }
      }
    }
    if (c === "h" && !inLink && !isWord(prev)) {
      const m = URL_AT.exec(s.slice(i));
      if (m) {
        const url = m[0].replace(/[.,;:!?)*_'"]+$/, "");
        const href = safeUrl(url);
        if (href) {
          push(<ExternalLink href={href}>{url}</ExternalLink>);
          i += url.length;
          continue;
        }
      }
    }
    if (c === "f" && !isWord(prev) && prev !== "-") {
      const m = FINDING_ID.exec(s.slice(i, i + 64));
      if (m) {
        push(<FindingRef token={m[0]} persona={m[1]!} n={Number(m[2])} />);
        i += m[0].length;
        continue;
      }
    }
    buf += c;
    i++;
  }
  flush();
  return out;
}

// ---------- finding chips ----------

function titleCase(id: string): string {
  return id.charAt(0).toUpperCase() + id.slice(1).replace(/_/g, " ");
}

/** Persona name + number, linking to the report's dimension tab and the finding row. Reads caches only (no fetch). */
function FindingRef(props: { token: string; persona: string; n: number }) {
  const inRouter = useInRouterContext();
  return inRouter ? <FindingChip {...props} /> : <span className="md-chip">{props.token}</span>;
}

function FindingChip({ token, persona, n }: { token: string; persona: string; n: number }) {
  const ideaId = useRememberedIdea();
  const report = ideaId ? getQueryData<StoredVersion>(`report:${ideaId}:latest`)?.report : undefined;
  const name = getQueryData<PersonaCard[]>("personas")?.find((p) => p.id === persona)?.name ?? titleCase(persona);
  const hit = report ? indexFindings(report.findings).find((x) => x.finding.id === token || (x.finding.persona === persona && x.n === n)) : undefined;
  const dim = hit ? report?.dimensions.find((d) => d.key === hit.finding.dimension) : undefined;
  const base = ideaId ? `/ideas/${encodeURIComponent(ideaId)}/report` : "/";
  const to = dim ? `${base}?tab=${encodeURIComponent(slug(dim.label))}` : base;
  const label = `${name} · ${(hit?.n ?? n) + 1}`;
  const target = hit ? anchorProps("finding", hit.finding.persona, hit.n)["data-anchor"] : undefined;

  const onClick = () => {
    if (!target) return;
    let tries = 0;
    const seek = () => {
      const el = document.querySelector<HTMLElement>(`[data-anchor="${target}"]`);
      if (el) el.scrollIntoView?.({ block: "center" });
      else if (++tries < 25) setTimeout(seek, 100);
    };
    setTimeout(seek, 0);
  };

  return (
    <Link className="mye-chip md-chip" to={to} onClick={onClick} title={hit?.finding.text ?? token}>
      {label}
    </Link>
  );
}

// ---------- blocks ----------

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+-]*)/;

/** A closing fence is a line made only of the opening fence character, at least as long as the opening fence. */
function isClosingFence(line: string, marker: string): boolean {
  const t = line.trim();
  if (t.length < marker.length) return false;
  for (const ch of t) if (ch !== marker[0]) return false;
  return true;
}
const HEADING = /^\s{0,3}(#{1,3})\s+(.*?)\s*#*\s*$/;
const HR = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/;

type Align = "left" | "right" | "center" | undefined;
interface Item {
  text: string;
  children: ListNode[];
}
interface ListNode {
  ordered: boolean;
  start: number;
  items: Item[];
}

function splitRow(line: string): string[] {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  return t.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

const startsTable = (lines: string[], i: number) => lines[i]!.includes("|") && i + 1 < lines.length && lines[i + 1]!.includes("-") && lines[i + 1]!.includes("|") && TABLE_SEP.test(lines[i + 1]!);

function startsBlock(lines: string[], i: number): boolean {
  const l = lines[i]!;
  return FENCE.test(l) || HEADING.test(l) || HR.test(l) || QUOTE.test(l) || ITEM.test(l) || startsTable(lines, i);
}

function buildList(rows: { indent: number; ordered: boolean; start: number; text: string }[]): ListNode[] {
  const root: ListNode[] = [];
  const stack: { indent: number; list: ListNode; into: ListNode[] }[] = [];
  for (const r of rows) {
    if (r.text === "\u0000") continue;
    while (stack.length && r.indent < stack[stack.length - 1]!.indent - 1) stack.pop();
    let top = stack[stack.length - 1];
    if (top && r.indent - top.indent >= 2 && stack.length < MAX_LIST_DEPTH) {
      const parent = top.list.items[top.list.items.length - 1]!;
      const list: ListNode = { ordered: r.ordered, start: r.start, items: [] };
      parent.children.push(list);
      top = { indent: r.indent, list, into: parent.children };
      stack.push(top);
    } else if (!top || top.list.ordered !== r.ordered) {
      const into = top ? top.into : root;
      const list: ListNode = { ordered: r.ordered, start: r.start, items: [] };
      into.push(list);
      const indent = top ? top.indent : r.indent;
      if (top) stack.pop();
      top = { indent, list, into };
      stack.push(top);
    }
    top.list.items.push({ text: r.text, children: [] });
  }
  return root;
}

function List({ node }: { node: ListNode }) {
  const Tag = node.ordered ? "ol" : "ul";
  return (
    <Tag className="md-list" {...(node.ordered && node.start !== 1 ? { start: node.start } : {})}>
      {node.items.map((it, i) => (
        <li key={i}>
          {renderInline(it.text)}
          {it.children.map((c, j) => (
            <List key={j} node={c} />
          ))}
        </li>
      ))}
    </Tag>
  );
}

function parseBlocks(lines: string[], depth: number): ReactNode[] {
  const out: ReactNode[] = [];
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const body: string[] = [];
      i++;
      while (i < lines.length && !isClosingFence(lines[i]!, marker)) body.push(lines[i++]!);
      i++; // closing fence (or end of input while streaming)
      out.push(
        <pre key={key++} className="md-pre" tabIndex={0}>
          <code>{body.join("\n")}</code>
        </pre>,
      );
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      out.push(
        <p key={key++} className="md-h" data-level={h[1]!.length}>
          {renderInline(h[2]!)}
        </p>,
      );
      i++;
      continue;
    }
    if (HR.test(line)) {
      out.push(<hr key={key++} className="md-hr" />);
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) inner.push(QUOTE.exec(lines[i]!)![1]!), i++;
      out.push(
        <blockquote key={key++} className="md-quote">
          {depth < MAX_QUOTE_DEPTH ? parseBlocks(inner, depth + 1) : <p className="md-p">{renderInline(inner.join("\n"))}</p>}
        </blockquote>,
      );
      continue;
    }
    if (startsTable(lines, i)) {
      const head = splitRow(line);
      const aligns: Align[] = splitRow(lines[i + 1]!).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : undefined));
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes("|")) rows.push(splitRow(lines[i++]!));
      const cell = (c: string | undefined, j: number) => ({ style: aligns[j] ? { textAlign: aligns[j] } : undefined, content: renderInline(c ?? "") });
      out.push(
        <div key={key++} className="md-table-wrap" tabIndex={0} role="region" aria-label="Table">
          <table className="md-table">
            <thead>
              <tr>
                {head.map((c, j) => (
                  <th key={j} scope="col" style={cell(c, j).style}>
                    {cell(c, j).content}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {head.map((_, j) => (
                    <td key={j} style={cell(r[j], j).style}>
                      {cell(r[j], j).content}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    if (ITEM.test(line)) {
      const rows: { indent: number; ordered: boolean; start: number; text: string }[] = [];
      while (i < lines.length) {
        const l = lines[i]!;
        const m = ITEM.exec(l);
        if (m && !HR.test(l)) {
          const marker = m[2]!;
          rows.push({ indent: m[1]!.replace(/\t/g, "  ").length, ordered: /\d/.test(marker), start: parseInt(marker, 10) || 1, text: m[3]! });
          i++;
        } else if (!l.trim()) {
          // one blank line is allowed between items of the same list
          let j = i;
          while (j < lines.length && !lines[j]!.trim()) j++;
          if (j < lines.length && j - i <= 1 && ITEM.test(lines[j]!) && !HR.test(lines[j]!)) i = j;
          else break;
        } else if (/^\s{2,}\S/.test(l) && rows.length && !startsBlock(lines, i)) {
          rows[rows.length - 1]!.text += `\n${l.trim()}`;
          i++;
        } else break;
      }
      out.push(
        buildList(rows).map((n, j) => <List key={`${key}-${j}`} node={n} />),
      );
      key++;
      continue;
    }
    const para: string[] = [line];
    i++;
    while (i < lines.length && lines[i]!.trim() && !startsBlock(lines, i)) para.push(lines[i++]!);
    out.push(
      <p key={key++} className="md-p">
        {renderInline(para.map((l) => l.trim()).join("\n"))}
      </p>,
    );
  }
  return out;
}

export function parseMarkdown(src: string): ReactNode[] {
  return parseBlocks(src.replace(/\r\n?/g, "\n").split("\n"), 0);
}

/** Renders assistant markdown. Memoized on the input string, so a stable message never re-parses. */
export const Markdown = memo(function Markdown({ text, className = "" }: { text: string; className?: string }) {
  const tree = useMemo(() => parseMarkdown(text), [text]);
  return <div className={`chat-text chat-md ${className}`.trim()}>{tree}</div>;
});
