import { useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Button, Chip, EmptyState, ErrorState, Skeleton, StatusDot, Table, type TableColumn } from "@mye/ui";
import { anchorProps } from "../../anchors";
import type { Api, GraphNode, ProfileGraph } from "../../api/client";
import { useQuery } from "../../state/useQuery";
import { KEYS, seg, TierBadge } from "./common";
import { profileProblem } from "./errors";
import { forceLayout, MAX_GRAPH_NODES, truncate } from "./layout";

const FILL = { profile: "var(--accent)", private: "var(--warn)", style: "var(--text-muted)" } as const;
const W = 1000;
const H = 700;
const MAX_ZOOM = 4;
/** Labels are placed in node order; one whose box meets an already placed label is left out (tooltip, hover and focus still show it). */
const FONT = 14;
const CHAR_W = 0.58;

function Details({ node, graph }: { node: GraphNode; graph: ProfileGraph }) {
  const label = new Map(graph.nodes.map((n) => [n.id, n.label]));
  const links = graph.edges.filter((e) => e.s === node.id || e.t === node.id);
  return (
    <div className="pf-panel" role="region" aria-label="Node details">
      <h3 id="pf-node-title">{node.label}</h3>
      <div className="row">
        <TierBadge tier={node.tier} />
        <span className="pf-muted">{node.type}</span>
        <span className="pf-muted">confidence {node.conf}</span>
        <span className="pf-muted">{node.status}</span>
        {node.level !== undefined ? <span className="pf-muted">level {node.level}</span> : null}
      </div>
      <p className="pf-muted">Source: {node.src}</p>
      {node.tier === "private" ? <p className="pf-muted">Agents never see this text, only numbers derived from it.</p> : null}
      {links.length ? (
        <ul className="plain">
          {links.map((e, i) => (
            <li key={i}>
              {label.get(e.s) ?? e.s} <span className="pf-muted">{e.rel}</span> {label.get(e.t) ?? e.t}
            </li>
          ))}
        </ul>
      ) : (
        <p className="pf-muted">No connections.</p>
      )}
    </div>
  );
}

function prefersList(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 640px)").matches;
}

export function GraphTab({ api }: { api: Api }) {
  const q = useQuery<ProfileGraph>(KEYS.graph, (signal) => api.profile.graph({ signal }));
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<"map" | "list">(() => (prefersList() ? "list" : "map"));
  const [zoom, setZoom] = useState(1);
  const [hot, setHot] = useState<string | null>(null);
  const [center, setCenter] = useState({ x: W / 2, y: H / 2 });
  const drag = useRef<{ x: number; y: number; cx: number; cy: number; moved: boolean } | null>(null);
  const suppress = useRef(false);
  const g = q.data;
  const shown = useMemo(() => (g ? g.nodes.slice(0, MAX_GRAPH_NODES) : []), [g]);
  const pos = useMemo(() => forceLayout(shown, g?.edges ?? [], W, H), [shown, g]);

  if (q.loading) return <Skeleton lines={6} />;
  if (!g) return <ErrorState title="Could not load the graph" message={profileProblem(q.error).detail} onRetry={q.refetch} />;
  if (g.nodes.length === 0) return <EmptyState title="The graph is empty" description="Confirm facts in the Facts tab and they appear here." />;

  const node = g.nodes.find((n) => n.id === selected);
  const label = new Map(g.nodes.map((n) => [n.id, n.label]));
  const onKey = (id: string) => (e: KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      setSelected(id);
    }
  };
  const edges = g.edges.filter((e) => pos.has(e.s) && pos.has(e.t));
  const vw = W / zoom;
  const vh = H / zoom;
  const vx = Math.min(W - vw, Math.max(0, center.x - vw / 2));
  const vy = Math.min(H - vh, Math.max(0, center.y - vh / 2));
  const setZ = (z: number) => setZoom(Math.min(MAX_ZOOM, Math.max(1, z)));
  // label font shrinks with zoom (in map units), so more labels fit as you zoom in
  const fs = FONT / zoom;
  const placed = new Set<string>();
  {
    const boxes: { x0: number; x1: number; y0: number; y1: number }[] = [];
    const order = selected ? [...shown].sort((a, b) => Number(b.id === selected) - Number(a.id === selected)) : shown;
    for (const n of order) {
      const p = pos.get(n.id)!;
      if (p.x < vx || p.x > vx + vw || p.y < vy || p.y > vy + vh) continue;
      const w = truncate(n.label, 24).length * fs * CHAR_W;
      const box = { x0: p.x - w / 2, x1: p.x + w / 2, y0: p.y + 11 / zoom + 2 / zoom, y1: p.y + 11 / zoom + 2 / zoom + fs * 1.2 };
      // the dot itself is part of the footprint
      if (boxes.some((b) => box.x0 < b.x1 && box.x1 > b.x0 && box.y0 < b.y1 && box.y1 > b.y0)) continue;
      boxes.push(box, { x0: p.x - 11 / zoom, x1: p.x + 11 / zoom, y0: p.y - 11 / zoom, y1: p.y + 11 / zoom });
      placed.add(n.id);
    }
  }

  const onDown = (e: PointerEvent<SVGSVGElement>) => {
    drag.current = { x: e.clientX, y: e.clientY, cx: center.x, cy: center.y, moved: false };
  };
  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    if (!d || zoom === 1) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const k = vw / (rect.width || 1);
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
    setCenter({ x: d.cx - dx * k, y: d.cy - dy * k });
  };
  const onUp = () => {
    if (drag.current?.moved) {
      suppress.current = true; // the click that follows a drag must not select a node
      setTimeout(() => (suppress.current = false), 0);
    }
    drag.current = null;
  };

  const byType = new Map<string, GraphNode[]>();
  for (const n of g.nodes) byType.set(n.type, [...(byType.get(n.type) ?? []), n]);
  const nodeCols: TableColumn<GraphNode>[] = [
    { id: "label", header: "Label", rowHeader: true, cell: (n) => <button type="button" className="pf-link" onClick={() => setSelected(n.id)}>{n.label}</button> },
    { id: "tier", header: "Tier", cell: (n) => <TierBadge tier={n.tier} /> },
    { id: "conf", header: "Confidence", cell: (n) => n.conf },
    { id: "status", header: "Status", cell: (n) => <StatusDot tone={n.status === "confirmed" ? "good" : "warn"}>{n.status}</StatusDot> },
  ];
  const edgeCols: TableColumn<ProfileGraph["edges"][number]>[] = [
    { id: "from", header: "From", cell: (e) => label.get(e.s) ?? e.s },
    { id: "rel", header: "Relation", cell: (e) => e.rel },
    { id: "to", header: "To", cell: (e) => label.get(e.t) ?? e.t },
  ];

  return (
    <div className="pf-stack">
      <div className="row between">
        <h3>
          Knowledge graph <span className="pf-muted">({g.nodes.length} nodes, {g.edges.length} connections)</span>
        </h3>
        <div className="row" role="group" aria-label="Graph view">
          <Chip selected={view === "map"} aria-pressed={view === "map"} onClick={() => setView("map")}>
            Map
          </Chip>
          <Chip selected={view === "list"} aria-pressed={view === "list"} onClick={() => setView("list")}>
            List by type
          </Chip>
        </div>
      </div>
      {view === "map" ? (
        <section className="pf-block" aria-label="Graph map">
          <div className="row between">
            <div className="row pf-key" aria-label="Colour key">
              {(["profile", "private", "style"] as const).map((t) => (
                <span key={t} className="row">
                  <i className="pf-dot" style={{ background: FILL[t] }} aria-hidden="true" />
                  {t}
                </span>
              ))}
            </div>
            <div className="row" role="group" aria-label="Zoom">
              <Button size="sm" aria-label="Zoom out" disabled={zoom <= 1} onClick={() => setZ(zoom / 1.5)}>
                Zoom out
              </Button>
              <Button size="sm" aria-label="Zoom in" disabled={zoom >= MAX_ZOOM} onClick={() => setZ(zoom * 1.5)}>
                Zoom in
              </Button>
              <Button size="sm" variant="ghost" onClick={() => { setZoom(1); setCenter({ x: W / 2, y: H / 2 }); }} disabled={zoom === 1}>
                Reset
              </Button>
            </div>
          </div>
          {g.nodes.length > MAX_GRAPH_NODES ? <p className="pf-muted">Drawing the first {MAX_GRAPH_NODES} nodes. The list view has all of them.</p> : null}
          {placed.size < shown.length ? <p className="pf-muted">Some labels are hidden to avoid overlap. Zoom in, hover a node, or use the list.</p> : null}
          <svg
            className="pf-svg"
            viewBox={`${vx} ${vy} ${vw} ${vh}`}
            role="group"
            aria-label={`Knowledge graph with ${shown.length} nodes. Tab to move between nodes; Enter shows details.`}
            data-testid="graph-svg"
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerLeave={onUp}
          >
            {edges.map((e, i) => {
              const a = pos.get(e.s)!;
              const b = pos.get(e.t)!;
              return <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y} className="pf-edge" />;
            })}
            {shown.map((n) => {
              const p = pos.get(n.id)!;
              return (
                <g
                  key={n.id}
                  className="pf-node"
                  data-selected={n.id === selected || undefined}
                  transform={`translate(${p.x} ${p.y})`}
                  role="button"
                  tabIndex={0}
                  aria-pressed={n.id === selected}
                  aria-label={`${n.type}: ${n.label}, ${n.tier} tier`}
                  onClick={() => { if (!suppress.current) setSelected(n.id); }}
                  onKeyDown={onKey(n.id)}
                  onMouseEnter={() => setHot(n.id)}
                  onMouseLeave={() => setHot(null)}
                  onFocus={() => setHot(n.id)}
                  onBlur={() => setHot(null)}
                  {...anchorProps("graph-node", seg(n.id))}
                >
                  <title>{n.label}</title>
                  <circle r={11 / zoom} fill={FILL[n.tier] ?? FILL.profile} />
                  {placed.has(n.id) || n.id === hot ? (
                    <text y={11 / zoom + 2 / zoom + fs} textAnchor="middle" style={{ fontSize: fs }}>
                      {truncate(n.label, 24)}
                    </text>
                  ) : null}
                </g>
              );
            })}
          </svg>
        </section>
      ) : (
        <div className="pf-stack">
          {[...byType.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([type, nodes]) => (
              <section key={type} className="pf-group">
                <h4>
                  {type} <span className="pf-muted">({nodes.length})</span>
                </h4>
                <Table columns={nodeCols} rows={nodes} rowKey={(n) => n.id} label={`${type} nodes`} isSelected={(n) => n.id === selected} />
              </section>
            ))}
          <section className="pf-group">
            <h4>
              Connections <span className="pf-muted">({g.edges.length})</span>
            </h4>
            <Table columns={edgeCols} rows={g.edges} rowKey={(e) => `${e.s}|${e.rel}|${e.t}`} label="Connections" empty="No connections" />
          </section>
        </div>
      )}
      {node ? <Details node={node} graph={g} /> : <p className="pf-muted">Select a node to see its details.</p>}
    </div>
  );
}
