import type { ELK, ElkNode, ElkPoint } from 'elkjs';

import type { FlowEdge, FlowNode, Freight, GoalFlow } from './goal-flow';

export interface FlowLayout {
  width: number;
  height: number;
  simple: boolean;
  nodes: (ElkPoint & { node: FlowNode })[];
  wires: { edge: FlowEdge; path: string }[];
  transport: (ElkPoint & { freight: Freight })[];
}

export interface FlowBranch {
  node: FlowNode;
  inputs: {
    node: FlowNode;
    item: string;
    level: number;
    amount: number;
    repeated: boolean;
  }[];
}

/** On a phone, trace ingredients from each delivery without shrinking the
 * whole network to a thumbnail. Cross references share a machine count. */
export function flowBranches(graph: GoalFlow): FlowBranch[] {
  const nodes = Object.fromEntries(graph.nodes.map((n) => [n.id, n]));
  const incoming = Map.groupBy(graph.edges, (e) => e.to);
  const seen = new Set<string>();
  const branches: FlowBranch[] = [];
  function trace(node: FlowNode): void {
    const inputs: FlowBranch['inputs'] = [];
    function walk(current: FlowNode, level: number): void {
      seen.add(current.id);
      for (const e of incoming.get(current.id) ?? []) {
        const source = nodes[e.from];
        const repeated = seen.has(source.id);
        inputs.push({
          node: source,
          level,
          item: e.item,
          amount: e.amount,
          repeated,
        });
        if (!repeated) walk(source, level + 1);
      }
    }
    walk(node, 0);
    branches.push({ node, inputs });
  }
  for (const n of graph.nodes)
    if (
      n.kind === 'delivery' ||
      n.kind === 'people' ||
      n.kind === 'homes' ||
      n.kind === 'income'
    )
      trace(n);
  const outputs = new Set(graph.edges.map((e) => e.from));
  for (const n of graph.nodes)
    if (!seen.has(n.id) && !outputs.has(n.id)) trace(n);
  for (const n of graph.nodes) if (!seen.has(n.id)) trace(n);
  return branches;
}

const width = 266,
  height = 98;

/** A single simple chain needs no layout engine. Render transport on its
 * arrow only when there is no split or merge and no amount is hidden. */
export function linearLayout(
  graph: GoalFlow,
  vertical: boolean,
): FlowLayout | undefined {
  const { nodes, edges } = graph;
  if (!nodes.length || nodes.length !== edges.length + 1) return;
  const next = new Map(edges.map((e) => [e.from, e]));
  if (
    next.size !== edges.length ||
    new Set(edges.map((e) => e.to)).size !== edges.length
  )
    return;
  const chain: FlowNode[] = [];
  let node = nodes.find((n) => !edges.some((e) => e.to === n.id));
  while (node && chain.length < nodes.length) {
    chain.push(node);
    const step = next.get(node.id);
    node = step && nodes.find((n) => n.id === step.to);
  }
  if (node || chain.length !== nodes.length) return;
  const layout: FlowLayout = {
    simple: true,
    nodes: [],
    wires: [],
    transport: [],
    width: 0,
    height: 0,
  };
  let x = vertical ? 18 : 46;
  let y = vertical ? 44 : 65;
  for (let i = 0; i < chain.length; i++) {
    const n = chain[i];
    if (n.freight) return;
    layout.nodes.push({ node: n, x, y });
    if (i === chain.length - 1) break;
    const link = next.get(n.id);
    if (!link) return;
    let target = link.to;
    const freight = chain[i + 1].freight;
    if (freight) {
      const onward = next.get(target);
      if (onward?.amount !== link.amount || link.amount !== freight.rate)
        return;
      target = onward.to;
      i++;
    }
    const gap = vertical ? (freight ? 68 : 35) : freight ? 144 : 66;
    const a = x + (vertical ? width / 2 : width);
    const b = y + (vertical ? height : height / 2);
    if (freight)
      layout.transport.push({
        freight,
        x: a + (vertical ? 0 : gap / 2),
        y: b + (vertical ? gap / 2 : 0),
      });
    layout.wires.push({
      edge: { ...link, to: target },
      path: `M${a} ${b} ${vertical ? 'v' : 'h'}${gap}`,
    });
    if (vertical) y += height + gap;
    else x += width + gap;
  }
  layout.width = x + width + (vertical ? 18 : 46);
  layout.height = y + height + (vertical ? 16 : 59);
  return layout;
}

let engine: Promise<ELK> | undefined;
export async function networkLayout(
  graph: GoalFlow,
  vertical: boolean,
): Promise<FlowLayout> {
  // Use the upstream flow view's ELK router. The initial two-machine example
  // and all other simple chains never need this lazy chunk.
  const elk = await (engine ??= import('elkjs').then(
    ({ default: Elk }) => new Elk(),
  ));
  const input: ElkNode = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': vertical ? 'DOWN' : 'RIGHT',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.layered.spacing.nodeNodeBetweenLayers': '50',
      'elk.spacing.nodeNode': '24',
      'elk.padding': '[top=52,left=26,bottom=26,right=26]',
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
    },
    children: graph.nodes.map(({ id }) => ({ id, width: 228, height })),
    edges: graph.edges.map((e, i) => ({
      id: String(i),
      sources: [e.from],
      targets: [e.to],
    })),
  };
  const layout = await elk.layout(input);
  const index = Object.fromEntries(graph.nodes.map((n) => [n.id, n]));
  if (!layout.width || !layout.height || !layout.children || !layout.edges)
    throw new Error('Incomplete flow layout');
  return {
    width: layout.width,
    height: layout.height,
    simple: false,
    transport: [],
    nodes: layout.children.map((n) => ({
      node: index[n.id],
      x: n.x ?? 0,
      y: n.y ?? 0,
    })),
    wires: layout.edges.flatMap((e) =>
      (e.sections ?? []).map((s) => ({
        edge: graph.edges[Number(e.id)],
        path:
          'M' +
          [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]
            .map((p) => `${p.x} ${p.y}`)
            .join(' L'),
      })),
    ),
  };
}
