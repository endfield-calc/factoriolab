import { ElkExtendedEdge, ElkNode } from 'elkjs';

import { FlowData } from '~/flow/flow-data';
import { Link, linkMaterial } from '~/flow/link';
import { ElkAlgorithm } from '~/state/preferences/elk-algorithm';
import { toRecord } from '~/utils/record';

import { BoxEdge, BoxNode } from './models';

interface LayoutEdge extends ElkExtendedEdge {
  index: number;
  reverse?: boolean;
}

interface BoxGraph extends ElkNode {
  children: BoxNode[];
  edges: LayoutEdge[];
}

export function boxGraph(
  flow: FlowData,
  algorithm: ElkAlgorithm,
  routed: boolean,
): BoxGraph {
  const graph: BoxGraph = {
    id: 'root',
    layoutOptions: { 'elk.algorithm': algorithm },
    children: flow.nodes.map((n) => ({ ...n, width: 38, height: 38 })),
    edges: flow.links.map(({ source, target }, index) => ({
      id: `flow-edge-${index}`,
      index,
      sources: [source],
      targets: [target],
    })),
  };
  if (!routed) return graph;
  graph.layoutOptions = {
    'elk.algorithm': 'layered',
    'elk.direction': 'RIGHT',
    'elk.separateConnectedComponents': 'false',
    'elk.layered.spacing.nodeNodeBetweenLayers': '32',
    'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
    'elk.spacing.nodeNode': '22',
  };
  const nodes = toRecord(graph.children);
  const sources = new Set(flow.links.map((l) => l.source));
  for (const node of graph.children) {
    node.product =
      !sources.has(node.id) &&
      (/(^|\|)o\|/.test(node.id) || node.id.startsWith('final|'));
    if (/(^|\|)(i|m|warehouse)\|/.test(node.id))
      node.caption = node.name.split(' · ').at(-1);
    node.layoutOptions = {
      'elk.portConstraints': 'FIXED_SIDE',
      ...(node.product && { 'elk.layered.layering.layerConstraint': 'LAST' }),
    };
  }

  // A shared port lets ELK route a single trunk. Keep every consumer's
  // inlet separate so even equal rates and parallel edges keep their identity.
  const outlets = new Map<string, string>();
  const consumers = Map.groupBy(flow.links, (l) => l.source);
  function port(node: BoxNode, side: string, width: number): string {
    const ports = (node.ports ??= []);
    const id = `flow-port-${node.id}-${ports.length}`;
    ports.push({
      id,
      width,
      height: 0,
      layoutOptions: { 'elk.port.side': side },
    });
    return id;
  }
  for (const edge of graph.edges) {
    const link = flow.links[edge.index],
      material = link[linkMaterial];
    const a = nodes[link.source],
      b = nodes[link.target];
    // The returned input travels upstream. Orient the pair together only
    // for layering; restore its original direction before drawing.
    const reverse = !!material?.returning;
    const key =
      material && !reverse ? JSON.stringify([a.id, material.id]) : undefined;
    let outlet = key && outlets.get(key);
    if (!outlet) {
      outlet = port(a, reverse ? 'WEST' : 'EAST', 0);
      if (key) outlets.set(key, outlet);
    }
    const width =
      (link.text ? Math.ceil(link.text.length * 7.2) + 16 : 10) +
      (material &&
      !reverse &&
      (b.product || (consumers.get(a.id)?.length ?? 0) > 1)
        ? 32
        : 0);
    const inlet = port(b, reverse ? 'EAST' : 'WEST', width);
    edge.reverse = reverse;
    edge.sources = [reverse ? inlet : outlet];
    edge.targets = [reverse ? outlet : inlet];
  }
  for (const node of graph.children) {
    const count = (side: string): number =>
      (node.ports ?? []).filter(
        (p) => p.layoutOptions?.['elk.port.side'] === side,
      ).length;
    const rows = Math.max(count('WEST'), count('EAST'));
    node.width = node.product
      ? Math.min(210, Math.max(136, node.name.length * 12 + 58))
      : node.caption
        ? Math.min(94, Math.max(58, node.caption.length * 11 + 12))
        : 44;
    node.height = Math.max(
      node.product || node.caption ? 58 : 44,
      (rows + 1) * 22,
    );
  }
  return graph;
}

// Compare the span in diagram units, excluding shared detours around obstacles.
function distance(e: BoxEdge): number {
  if (!e.section) return 0;
  const { startPoint, endPoint } = e.section;
  return (
    Math.abs(endPoint.x - startPoint.x) + Math.abs(endPoint.y - startPoint.y)
  );
}

export function boxEdges(
  children: BoxNode[],
  layout: LayoutEdge[],
  links: Link[],
  routed: boolean,
): BoxEdge[] {
  const nodes = toRecord(children);
  const branchesByPort = new Map<string, BoxEdge[]>();
  const edges: BoxEdge[] = layout.map((edge) => {
    const link = links[edge.index];
    const sourceNode = nodes[link.source],
      targetNode = nodes[link.target];
    const out: BoxEdge = { ...link, id: edge.id, sourceNode, targetNode };
    const section = edge.sections?.[0];
    if (!routed || !section) return out;
    const reverse = !!edge.reverse;
    const startPoint = reverse ? section.endPoint : section.startPoint;
    const inlet = reverse ? section.startPoint : section.endPoint;
    const bendPoints = reverse
      ? section.bendPoints?.slice().reverse()
      : section.bendPoints;
    const x = (targetNode.x ?? 0) + (reverse ? (targetNode.width ?? 0) : 0);
    out.inlet = {
      x: Math.min(x, inlet.x),
      y: inlet.y,
      width: Math.abs(inlet.x - x),
      reverse,
      chip: !!(targetNode.product && link[linkMaterial]),
    };
    out.section = {
      ...section,
      startPoint,
      bendPoints,
      endPoint: { x, y: inlet.y },
    };
    out.junctions = edge.junctionPoints;
    const key = edge.sources[0];
    const branches = branchesByPort.get(key);
    if (branches) branches.push(out);
    else branchesByPort.set(key, [out]);
    return out;
  });
  if (!routed) return edges;
  // Keep one connection at each end, including products whose inputs all
  // come from distant branches. Fold shared feeds spanning about three columns.
  const closest = new Set<BoxEdge>();
  for (const groups of [branchesByPort, Map.groupBy(edges, (e) => e.target)]) {
    for (const branches of groups.values())
      closest.add(
        branches.reduce((a, b) => (distance(a) <= distance(b) ? a : b)),
      );
  }
  for (const edge of edges) {
    if (
      edge.inlet &&
      !edge.inlet.reverse &&
      edge[linkMaterial] &&
      !closest.has(edge) &&
      distance(edge) > 480
    ) {
      edge.local = true;
      edge.inlet.chip = true;
    }
  }
  // ELK attaches a fork to just one of its branches. Its dot may become
  // a plain corner when other branches on the same port are folded.
  for (const group of branchesByPort.values()) {
    if (!group.some((e) => e.local)) continue;
    const visible = group.filter((e) => !e.local);
    for (const e of visible)
      for (const p of e.junctions ?? []) p.trunkOnly = !isFork(p, visible);
  }
  return edges;
}

function isFork(p: { x: number; y: number }, branches: BoxEdge[]): boolean {
  const directions = new Set<string>();
  for (const { section } of branches) {
    if (!section) continue;
    let a = section.startPoint;
    for (const b of [...(section.bendPoints ?? []), section.endPoint]) {
      if (
        p.x >= Math.min(a.x, b.x) &&
        p.x <= Math.max(a.x, b.x) &&
        p.y >= Math.min(a.y, b.y) &&
        p.y <= Math.max(a.y, b.y)
      ) {
        for (const q of [a, b])
          if (q.x !== p.x || q.y !== p.y)
            directions.add(`${Math.sign(q.x - p.x)},${Math.sign(q.y - p.y)}`);
        if (directions.size >= 3) return true;
      }
      a = b;
    }
  }
  return false;
}
