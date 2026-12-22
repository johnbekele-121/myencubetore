// Tiny deterministic force layout (Fruchterman-Reingold). Fixed iterations, seeded start, no graph library.
export interface Pos {
  x: number;
  y: number;
}

export const MAX_GRAPH_NODES = 200;
export const LAYOUT_ITERATIONS = 120;
export const GRAPH_W = 640;
export const GRAPH_H = 420;
const SEED = 0x9e3779b9;
const PAD = 24;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const r1 = (n: number): number => Math.round(n * 10) / 10;

/** Positions for at most MAX_GRAPH_NODES nodes (extra nodes are ignored). Same input, same output. */
export function forceLayout(
  nodes: readonly { id: string }[],
  edges: readonly { s: string; t: string }[],
  w = GRAPH_W,
  h = GRAPH_H,
  iterations = LAYOUT_ITERATIONS,
): Map<string, Pos> {
  const ids = nodes.slice(0, MAX_GRAPH_NODES).map((n) => n.id).sort();
  const n = ids.length;
  const out = new Map<string, Pos>();
  if (n === 0) return out;
  if (n === 1) {
    out.set(ids[0]!, { x: w / 2, y: h / 2 });
    return out;
  }
  const index = new Map(ids.map((id, i) => [id, i]));
  const rand = mulberry32(SEED);
  const px = new Float64Array(n);
  const py = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n + rand() * 0.5;
    const rad = Math.min(w, h) * (0.25 + rand() * 0.15);
    px[i] = w / 2 + Math.cos(a) * rad;
    py[i] = h / 2 + Math.sin(a) * rad;
  }
  const pairs: [number, number][] = [];
  for (const e of edges) {
    const a = index.get(e.s);
    const b = index.get(e.t);
    if (a !== undefined && b !== undefined && a !== b) pairs.push([a, b]);
  }
  const k = 0.8 * Math.sqrt((w * h) / n);
  const dx = new Float64Array(n);
  const dy = new Float64Array(n);
  for (let it = 0; it < iterations; it++) {
    const temp = (Math.min(w, h) / 8) * (1 - it / iterations) + 0.5;
    dx.fill(0);
    dy.fill(0);
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let ox = px[i]! - px[j]!;
        let oy = py[i]! - py[j]!;
        let d2 = ox * ox + oy * oy;
        if (d2 < 0.01) {
          ox = (rand() - 0.5) * 0.1;
          oy = (rand() - 0.5) * 0.1;
          d2 = ox * ox + oy * oy + 0.01;
        }
        const f = (k * k) / d2; // repulsion k^2/d, applied along the unit vector
        dx[i] = dx[i]! + ox * f;
        dy[i] = dy[i]! + oy * f;
        dx[j] = dx[j]! - ox * f;
        dy[j] = dy[j]! - oy * f;
      }
    }
    for (const [a, b] of pairs) {
      const ox = px[a]! - px[b]!;
      const oy = py[a]! - py[b]!;
      const d = Math.sqrt(ox * ox + oy * oy) + 0.01;
      const f = d / k; // attraction d^2/k
      dx[a] = dx[a]! - ox * f;
      dy[a] = dy[a]! - oy * f;
      dx[b] = dx[b]! + ox * f;
      dy[b] = dy[b]! + oy * f;
    }
    for (let i = 0; i < n; i++) {
      // mild pull to the centre keeps disconnected components on screen
      dx[i] = dx[i]! + (w / 2 - px[i]!) * 0.02;
      dy[i] = dy[i]! + (h / 2 - py[i]!) * 0.02;
      const len = Math.sqrt(dx[i]! * dx[i]! + dy[i]! * dy[i]!) + 0.0001;
      const step = Math.min(len, temp);
      px[i] = Math.min(w - PAD, Math.max(PAD, px[i]! + (dx[i]! / len) * step));
      py[i] = Math.min(h - PAD, Math.max(PAD, py[i]! + (dy[i]! / len) * step));
    }
  }
  ids.forEach((id, i) => out.set(id, { x: r1(px[i]!), y: r1(py[i]!) }));
  return out;
}

export const truncate = (s: string, max = 18): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
