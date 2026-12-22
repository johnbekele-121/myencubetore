import { useMemo, useState, type KeyboardEvent } from "react";
import { Card, EmptyState, ErrorState, Spinner } from "@mye/ui";
import { anchorProps } from "../../anchors";
import type { Api, GraphNode, ProfileGraph } from "../../api/client";
import { useQuery } from "../../state/useQuery";
import { KEYS, seg, TierBadge } from "./common";
import { profileProblem } from "./errors";
import { forceLayout, GRAPH_H, GRAPH_W, MAX_GRAPH_NODES, truncate } from "./layout";

const FILL = { profile: "var(--accent)", private: "var(--warn)", style: "var(--muted)" } as const;

function Details({ node, graph }: { node: GraphNode; graph: ProfileGraph }) {
  const label = new Map(graph.nodes.map((n) => [n.id, n.label]));
  const links = graph.edges.filter((e) => e.s === node.id || e.t === node.id);
  return (
    <Card>
      <h3 id="pf-node-title">{node.label}</h3>
      <div className="row">
        <TierBadge tier={node.tier} />
        <span className="muted">{node.type}</span>
        <span className="muted">confidence {node.conf}</span>
        <span className="muted">{node.status}</span>
        {node.level !== undefined ? <span className="muted">level {node.level}</span> : null}
      </div>
      <p className="muted">Source: {node.src}</p>
      {node.tier === "private" ? <p className="muted">Agents never see this text, only numbers derived from it.</p> : null}
      {links.length ? (
        <ul className="plain">
          {links.map((e, i) => (
            <li key={i}>
              {label.get(e.s) ?? e.s} <span className="muted">{e.rel}</span> {label.get(e.t) ?? e.t}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No connections.</p>
      )}
    </Card>
  );
}

export function GraphTab({ api }: { api: Api }) {
  const q = useQuery<ProfileGraph>(KEYS.graph, (signal) => api.profile.graph({ signal }));
  const [selected, setSelected] = useState<string | null>(null);
  const g = q.data;
  const shown = useMemo(() => (g ? g.nodes.slice(0, MAX_GRAPH_NODES) : []), [g]);
  const pos = useMemo(() => forceLayout(shown, g?.edges ?? []), [shown, g]);

  if (q.loading) return <Spinner label="Loading graph" />;
  if (!g) return <ErrorState title="Could not load the graph" message={profileProblem(q.error).detail} onRetry={q.refetch} />;
  if (g.nodes.length === 0) return <EmptyState title="The graph is empty" description="Confirm facts in the Builder profile tab and they appear here." />;

  const node = g.nodes.find((n) => n.id === selected);
  const label = new Map(g.nodes.map((n) => [n.id, n.label]));
  const onKey = (id: string) => (e: KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      setSelected(id);
    }
  };
  const edges = g.edges.filter((e) => pos.has(e.s) && pos.has(e.t));

  return (
    <div className="pf-stack">
      <Card>
        <div className="row between">
          <h3>
            Knowledge graph <span className="muted">({g.nodes.length} nodes, {g.edges.length} edges)</span>
          </h3>
          <div className="row pf-key" aria-label="Colour key">
            {(["profile", "private", "style"] as const).map((t) => (
              <span key={t} className="row">
                <i className="pf-dot" style={{ background: FILL[t] }} aria-hidden="true" />
                {t}
              </span>
            ))}
          </div>
        </div>
        {g.nodes.length > MAX_GRAPH_NODES ? <p className="muted">Drawing the first {MAX_GRAPH_NODES} nodes. The table lists all of them.</p> : null}
        <svg className="pf-svg" viewBox={`0 0 ${GRAPH_W} ${GRAPH_H}`} role="group" aria-label={`Knowledge graph with ${shown.length} nodes. Tab to move between nodes; Enter shows details.`} data-testid="graph-svg">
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
                onClick={() => setSelected(n.id)}
                onKeyDown={onKey(n.id)}
                {...anchorProps("graph-node", seg(n.id))}
              >
                <circle r={9} fill={FILL[n.tier] ?? FILL.profile} />
                <text y={22} textAnchor="middle">
                  {truncate(n.label)}
                </text>
              </g>
            );
          })}
        </svg>
      </Card>
      {node ? <Details node={node} graph={g} /> : <p className="muted">Select a node to see its details.</p>}
      <Card>
        <h3>Nodes and edges (table)</h3>
        <div className="pf-scroll">
          <table className="pf-table">
            <caption className="sr-only">Nodes</caption>
            <thead>
              <tr>
                <th scope="col">Label</th>
                <th scope="col">Type</th>
                <th scope="col">Tier</th>
                <th scope="col">Confidence</th>
              </tr>
            </thead>
            <tbody>
              {g.nodes.map((n) => (
                <tr key={n.id}>
                  <th scope="row">{n.label}</th>
                  <td>{n.type}</td>
                  <td>{n.tier}</td>
                  <td>{n.conf}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="pf-scroll">
          <table className="pf-table">
            <caption className="sr-only">Edges</caption>
            <thead>
              <tr>
                <th scope="col">From</th>
                <th scope="col">Relation</th>
                <th scope="col">To</th>
              </tr>
            </thead>
            <tbody>
              {g.edges.length === 0 ? (
                <tr>
                  <td colSpan={3}>No edges</td>
                </tr>
              ) : (
                g.edges.map((e, i) => (
                  <tr key={i}>
                    <td>{label.get(e.s) ?? e.s}</td>
                    <td>{e.rel}</td>
                    <td>{label.get(e.t) ?? e.t}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
