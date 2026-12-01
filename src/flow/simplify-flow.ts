import { Rational, rational } from '~/rational/rational';

import { Node } from './node';

/** A material edge expressed as a fraction of that material's total flow. */
export interface MaterialLink {
  source: string;
  target: string;
  itemId: string;
  fraction: Rational;
}

export interface MaterialFlow {
  nodes: Node[];
  links: MaterialLink[];
}

export interface SimplifyFlowOptions {
  /** Only known, non-manufacturing recipe nodes should be eligible. */
  canSimplify: (node: Node) => boolean;
  /** Nodes denoting a base, warehouse or other external boundary. */
  boundaryNodeIds?: ReadonlySet<string>;
}

/**
 * Fold a single-output process into its consumers. Shared output is allocated
 * in proportion to the existing material flows, so each input is counted once.
 * Boundaries, objectives, unknown sources, byproducts and cycles remain visible.
 * The input graph and its nodes/links are not mutated.
 */
export function simplifyFlow(
  original: MaterialFlow,
  { canSimplify, boundaryNodeIds = new Set() }: SimplifyFlowOptions,
): MaterialFlow {
  let nodes = [...original.nodes];
  let links = original.links.map((link) => ({ ...link }));
  const nodeIds = new Set(nodes.map((node) => node.id));

  // Ambiguous or incomplete graphs cannot be safely contracted.
  if (
    nodeIds.size !== nodes.length ||
    links.some((link) => !nodeIds.has(link.source) || !nodeIds.has(link.target))
  )
    return { nodes, links };

  let changed = true;
  while (changed) {
    changed = false;
    const nodeById = new Map(nodes.map((node) => [node.id, node]));

    for (const node of nodes) {
      if (
        node.recipe == null ||
        node.recipeObjectiveId != null ||
        boundaryNodeIds.has(node.id) ||
        !canSimplify(node)
      )
        continue;

      const inputs = links.filter((link) => link.target === node.id);
      const outputs = links.filter((link) => link.source === node.id);
      if (
        !inputs.length ||
        inputs.some(
          (link) =>
            link.source !== `i|${link.itemId}` ||
            !link.fraction.gt(rational.zero),
        ) ||
        outputs.length !== 1
      )
        continue;

      const output = outputs[0];
      const item = nodeById.get(output.target);
      if (
        item?.id !== `i|${output.itemId}` ||
        boundaryNodeIds.has(item.id) ||
        !output.fraction.isOne()
      )
        continue;

      const producers = links.filter((link) => link.target === item.id);
      const consumers = links.filter((link) => link.source === item.id);
      if (
        producers.length !== 1 ||
        consumers.length === 0 ||
        consumers.some((link) => {
          const target = nodeById.get(link.target);
          const isMaterialDestination =
            target?.id === `o|${output.itemId}` ||
            target?.id === `s|${output.itemId}`;
          return (
            link.itemId !== output.itemId ||
            !link.fraction.gt(rational.zero) ||
            (target?.recipe == null && !isMaterialDestination) ||
            boundaryNodeIds.has(link.target)
          );
        }) ||
        !consumers
          .reduce((sum, link) => sum.add(link.fraction), rational.zero)
          .isOne() ||
        consumers.some((link) => reaches(links, link.target, node.id))
      )
        continue;

      const removed = new Set([node.id, item.id]);
      const additions: MaterialLink[] = [];
      for (const input of inputs) {
        for (const consumer of consumers) {
          additions.push({
            source: input.source,
            target: consumer.target,
            itemId: input.itemId,
            fraction: input.fraction.mul(consumer.fraction),
          });
        }
      }

      const targetIds = new Set(consumers.map((link) => link.target));
      const folded = [...(node.simplifiedRecipeNames ?? []), node.name];
      nodes = nodes
        .filter((entry) => !removed.has(entry.id))
        .map((entry) =>
          targetIds.has(entry.id)
            ? {
                ...entry,
                simplifiedRecipeNames: Array.from(
                  new Set([...(entry.simplifiedRecipeNames ?? []), ...folded]),
                ),
              }
            : entry,
        );
      links = combineLinks([
        ...links.filter(
          (link) => !removed.has(link.source) && !removed.has(link.target),
        ),
        ...additions,
      ]);
      changed = true;
      break;
    }
  }

  return { nodes, links };
}

function reaches(links: MaterialLink[], from: string, to: string): boolean {
  const seen = new Set<string>();
  const pending = [from];
  while (pending.length) {
    const current = pending.pop();
    if (current == null || seen.has(current)) continue;
    if (current === to) return true;
    seen.add(current);
    for (const link of links)
      if (link.source === current) pending.push(link.target);
  }
  return false;
}

function combineLinks(links: MaterialLink[]): MaterialLink[] {
  const result: MaterialLink[] = [];
  const bySource = new Map<string, Map<string, Map<string, MaterialLink>>>();
  for (const link of links) {
    let byTarget = bySource.get(link.source);
    if (byTarget == null)
      bySource.set(
        link.source,
        (byTarget = new Map<string, Map<string, MaterialLink>>()),
      );
    let byItem = byTarget.get(link.target);
    if (byItem == null)
      byTarget.set(link.target, (byItem = new Map<string, MaterialLink>()));
    const previous = byItem.get(link.itemId);
    if (previous != null)
      previous.fraction = previous.fraction.add(link.fraction);
    else {
      const copy = { ...link };
      byItem.set(link.itemId, copy);
      result.push(copy);
    }
  }
  return result;
}
