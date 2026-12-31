import type { FlowEdge, FlowNode } from './goal-flow';
import type { MapSite } from './map-data';

export const siteWidth = 424;
const gapHeight = 14;

export interface MapPoint {
  x: number;
  y: number;
}

interface Vertex extends MapPoint {
  node?: FlowNode;
  before: Vertex[];
  after: Vertex[];
}

export interface ProductionChart {
  height: number;
  steps: (MapPoint & { node: FlowNode; width: number })[];
  links: { edge: FlowEdge; path: string }[];
}

function vertex(node?: FlowNode): Vertex {
  return { x: 0, y: 0, node, before: [], after: [] };
}

function center(points: Vertex[], fallback: number): number {
  return points.length
    ? points.reduce((sum, n) => sum + n.y, 0) / points.length
    : fallback;
}

// Assign separate vertical tracks to unrelated flows. Only ingredients
// entering the same consumer may merge as they approach its input port.
function tracks(layers: Vertex[][]): Map<Vertex, number> {
  const offsets = new Map<Vertex, number>();
  for (const layer of layers.slice(1)) {
    const spans = layer
      .filter((b) => b.before.some((a) => a.y !== b.y))
      .map((b) => {
        const ys = [b.y, ...b.before.map((a) => a.y)];
        return { b, start: Math.min(...ys), end: Math.max(...ys) };
      });
    const ends: number[] = [];
    for (const { b, start, end } of spans.sort((a, b) => a.start - b.start)) {
      const available = ends.findIndex((v) => v + 4 < start);
      const index = available < 0 ? ends.length : available;
      ends[index] = end;
      offsets.set(b, index);
    }
    const dx = Math.min(5, 12 / Math.max(1, ends.length - 1));
    for (const { b } of spans)
      offsets.set(b, ((ends.length - 1) / 2 - (offsets.get(b) ?? 0)) * dx);
  }
  return offsets;
}

/** Lay out only a settlement's manufacturing DAG. Incoming loads are roots
 * here, so two-way trade cannot introduce a cycle into a local chart. */
export function productionChart(
  site: MapSite,
  english = false,
): ProductionChart {
  const pitch = english ? 92 : 80;
  const steps: ProductionChart['steps'] = [];
  const links: ProductionChart['links'] = [];
  // A crop need not be in column zero if its first use is several
  // stages to the right. Move it within that slack to shorten tall columns.
  // Keep the endpoints of every edge strictly ordered.
  const incoming = Map.groupBy(site.edges, (e) => e.to);
  const outgoing = Map.groupBy(site.edges, (e) => e.from);
  const rank = new Map<string, number>();
  function column(id: string): number {
    const value = rank.get(id);
    if (value !== undefined) return value;
    const inputs = incoming.get(id) ?? [];
    const next = Math.max(0, ...inputs.map((e) => column(e.from) + 1));
    rank.set(id, next);
    return next;
  }
  const graph = Object.fromEntries(site.nodes.map((n) => [n.id, vertex(n)]));
  const depth = Math.max(
    Math.min(site.nodes.length, 3),
    ...site.nodes.map((n) => column(n.id) + 1),
  );
  const slots = Array.from({ length: depth }, () => 0);
  function score(): number {
    slots.fill(0);
    for (const i of rank.values()) slots[i] += pitch;
    for (const e of site.edges)
      for (let i = column(e.from) + 1; i < column(e.to); i++)
        slots[i] += gapHeight;
    return Math.max(...slots) * pitch + slots.reduce((s, n) => s + n * n, 0);
  }
  const ids = Object.keys(graph).sort((a, b) => column(b) - column(a));
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const id of ids) {
      const start = column(id);
      const first = Math.max(
        0,
        ...(incoming.get(id) ?? []).map((e) => column(e.from) + 1),
      );
      const last = Math.min(
        depth - 1,
        ...(outgoing.get(id) ?? []).map((e) => column(e.to) - 1),
      );
      if (first === last) continue;
      let best = start,
        minimum = score();
      for (let i = first; i <= last; i++) {
        if (i === start) continue;
        rank.set(id, i);
        const cost = score();
        if (cost < minimum) {
          minimum = cost;
          best = i;
        }
      }
      rank.set(id, best);
      if (best !== start) changed = true;
    }
    if (!changed) break;
    ids.reverse();
  }
  const layers = Array.from({ length: depth }, () => [] as Vertex[]);
  for (const [id, point] of Object.entries(graph))
    layers[column(id)].push(point);

  // Reserve a small gap for every bypass instead of routing through icons.
  const paths = site.edges.map((edge) => {
    const path = [graph[edge.from]];
    for (let c = column(edge.from) + 1; c < column(edge.to); c++) {
      const gap = vertex();
      layers[c].push(gap);
      path.push(gap);
    }
    path.push(graph[edge.to]);
    for (let i = 1; i < path.length; i++) {
      path[i - 1].after.push(path[i]);
      path[i].before.push(path[i - 1]);
    }
    return { edge, path };
  });
  const span = (v: Vertex): number => (v.node ? pitch : gapHeight);
  const sizes = layers.map((layer) => layer.reduce((h, v) => h + span(v), 0));
  const height = Math.max(0, ...sizes);
  const spacing = (columns: number): number =>
    Math.min(146, (siteWidth - 12) / Math.max(columns, 1));
  const dx = spacing(depth);
  function position(layer: Vertex[], index: number): void {
    let top = (height - sizes[index]) / 2;
    for (const v of layer) {
      v.x = siteWidth / 2 + (index - (depth - 1) / 2) * dx;
      v.y = top + (v.node ? 26 : gapHeight / 2);
      top += span(v);
    }
  }
  layers.forEach(position);
  // Stable barycentric sweeps keep shared inputs next to their consumers.
  for (const side of ['before', 'after', 'before', 'after'] as const) {
    for (let i = 0; i < depth; i++) {
      const c = side === 'before' ? i : depth - i - 1;
      layers[c].sort((a, b) => center(a[side], a.y) - center(b[side], b.y));
      position(layers[c], c);
    }
  }
  for (const { node, x, y } of layers.flat())
    if (node) steps.push({ node, x, y, width: dx - 19 });
  const offsets = tracks(layers);
  for (const { edge, path } of paths) {
    let d = `M${path[0].x + 19} ${path[0].y}`;
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1],
        b = path[i];
      const middle = (a.x + b.x) / 2 + (offsets.get(b) ?? 0);
      const end = b.node ? b.x - 22 : b.x;
      const radius = Math.min(5, Math.abs(b.y - a.y) / 2);
      const dy = Math.sign(b.y - a.y) * radius;
      d += ` H${middle - radius} q${radius} 0 ${radius} ${dy} V${b.y - dy} q0 ${dy} ${radius} ${dy} H${end}`;
    }
    links.push({ edge, path: d });
  }
  return { height, steps, links };
}
