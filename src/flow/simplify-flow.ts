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
  canSimplify: (node: Node, soleConsumer: Node | undefined) => boolean;
  /** Which processes may be included in a larger production line. */
  canGroup?: (node: Node) => boolean;
  hiddenNodeIds?: ReadonlySet<string>;
  isExpanded?: (id: string) => boolean;
  /** Nodes denoting a base, warehouse or other external boundary. */
  boundaryNodeIds?: ReadonlySet<string>;
}

/**
 * Fold a single-output process into its consumers. Shared output is allocated
 * in proportion to the existing material flows, so each input is counted once.
 * Dedicated branches can then be shown as a single unit with its actual
 * inputs and outputs. This second step never allocates or nets material.
 * The input graph and its nodes/links are not mutated.
 */
export function simplifyFlow(
  original: MaterialFlow,
  {
    canSimplify,
    canGroup,
    boundaryNodeIds: protectedIds = new Set(),
    hiddenNodeIds = new Set(),
    isExpanded,
  }: SimplifyFlowOptions,
): MaterialFlow {
  const nodeById = new Map(original.nodes.map((node) => [node.id, node]));
  const boundaryNodeIds = new Set([...protectedIds, ...hiddenNodeIds]);

  // Ambiguous or incomplete graphs cannot be safely contracted.
  if (
    nodeById.size !== original.nodes.length ||
    original.links.some(
      (link) => !nodeById.has(link.source) || !nodeById.has(link.target),
    )
  )
    return original;

  const plan = new Map<Node, Node>();
  let links = original.links;
  const groups = new Map<string, Set<Node>>();

  let changed = true;
  while (changed) {
    changed = false;

    for (const node of original.nodes) {
      if (
        plan.has(node) ||
        node.recipe == null ||
        node.recipeObjectiveId != null ||
        boundaryNodeIds.has(node.id)
      )
        continue;

      const inputs = links.filter((link) => link.target === node.id);
      const outputs = links.filter((link) => link.source === node.id);
      if (
        inputs.every((link) => hiddenNodeIds.has(link.source)) ||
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
        !canSimplify(
          node,
          consumers.length === 1
            ? nodeById.get(consumers[0].target)
            : undefined,
        ) ||
        consumers.some((link) => {
          const target = nodeById.get(link.target);
          // Steps normally arrive product-first. A downstream process may
          // already have moved this input to its own output or surplus.
          const isMaterialDestination =
            target?.id === `o|${output.itemId}` ||
            target?.id === `s|${output.itemId}` ||
            groups.has(link.target);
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

      const next = redirect(links, node, item, inputs, consumers);
      // A junction is clearer than a fan of edges from every input to every
      // consumer. Count after combining with existing direct uses.
      if (next.length >= links.length) continue;

      for (const { target } of consumers) {
        const group = groups.get(target) ?? new Set<Node>();
        for (const member of groups.get(node.id) ?? []) group.add(member);
        group.add(node);
        groups.set(target, group);
      }
      groups.delete(node.id);
      plan.set(node, item);
      links = next;
      changed = true;
      break;
    }
  }

  const branches = canGroup
    ? productionBranches(
        nodeById,
        links,
        boundaryNodeIds,
        hiddenNodeIds,
        canGroup,
      )
    : new Map<string, string>();
  for (const [id, anchor] of branches) {
    const member = nodeById.get(id);
    if (!member?.recipe) continue;
    const group = groups.get(anchor) ?? new Set<Node>();
    for (const step of groups.get(id) ?? []) group.add(step);
    group.add(member);
    groups.set(anchor, group);
    groups.delete(id);
  }

  // Replay the same groups in the same order. Re-evaluating the savings after
  // opening a shared branch can move the other groups to different nodes.
  const visible = new Set<Node>();
  for (const [id, members] of groups) {
    if (isExpanded?.(id)) for (const member of members) visible.add(member);
  }
  const removed = new Set<Node>();
  if (visible.size) links = original.links;
  for (const [node, item] of plan) {
    if (visible.has(node)) continue;
    removed.add(node);
    removed.add(item);
    if (visible.size) links = redirect(links, node, item);
  }

  if (branches.size) {
    for (const [id, anchor] of branches)
      if (isExpanded?.(anchor)) branches.delete(id);
    // Project each crossing onto the two visible endpoints. The same
    // material in opposite directions remains two distinct flows.
    if (branches.size)
      links = combineLinks(
        links.flatMap((link) => {
          const source = branches.get(link.source) ?? link.source;
          const target = branches.get(link.target) ?? link.target;
          return source === target &&
            (branches.has(link.source) || branches.has(link.target))
            ? []
            : [{ ...link, source, target }];
        }),
      );
  }

  const nodes = original.nodes
    .filter((node) => !removed.has(node) && !branches.has(node.id))
    .map((node) => {
      const group = groups.get(node.id);
      if (!group) return node;
      if (isExpanded?.(node.id)) return { ...node, expanded: true };
      const names = [...group]
        .filter((member) => removed.has(member) || branches.has(member.id))
        .map((member) => member.name);
      return names.length ? { ...node, simplifiedRecipeNames: names } : node;
    });
  return { nodes, links };
}

/** Join branches at their first common destination, including cases where
 * two coproducts travel through different processes before meeting again. */
function productionBranches(
  nodes: Map<string, Node>,
  links: MaterialLink[],
  boundaries: ReadonlySet<string>,
  hidden: ReadonlySet<string>,
  canGroup: (node: Node) => boolean,
): Map<string, string> {
  const inputs = Map.groupBy(links, (link) => link.target);
  const outputs = Map.groupBy(links, (link) => link.source);
  const next = new Map<string, string[]>();
  const fixed = new Set(boundaries);
  for (const [id, edges] of outputs) {
    const node = nodes.get(id);
    const incoming = inputs.get(id);
    if (
      !node ||
      !incoming ||
      node.recipeObjectiveId != null ||
      edges.some(
        (e) => boundaries.has(e.target) || !e.fraction.gt(rational.zero),
      )
    )
      continue;
    if (node.recipe != null) {
      if (!canGroup(node) || incoming.every((link) => hidden.has(link.source)))
        continue;
      // A formation returns part of its feedstock. Group it by its product,
      // keeping both hubs and both directions of the actual material flow.
      const products = edges.filter(
        (edge) =>
          !incoming.some(
            (input) =>
              input.itemId === edge.itemId &&
              input.source === edge.target &&
              input.fraction.gte(edge.fraction),
          ),
      );
      if (products.length !== edges.length)
        for (const edge of edges) fixed.add(edge.target);
      next.set(
        id,
        products.map((edge) => edge.target),
      );
    } else if (
      id.startsWith('i|') &&
      incoming.every((e) => e.fraction.gt(rational.zero)) &&
      incoming.reduce((sum, e) => sum.add(e.fraction), rational.zero).isOne() &&
      edges.reduce((sum, e) => sum.add(e.fraction), rational.zero).isOne()
    ) {
      next.set(
        id,
        edges.map((edge) => edge.target),
      );
    }
  }
  for (const id of fixed) next.delete(id);

  // Keep a junction when a separate producer supplies the same item. Simply
  // pulling its item node out of a group would invent an output/return loop.
  let owner: Map<string, string>;
  let split: boolean;
  do {
    owner = joinBranches(next);
    split = false;
    for (const [id, anchor] of owner) {
      if (
        id.startsWith('i|') &&
        inputs
          .get(id)
          ?.some((e) => owner.get(e.source) !== anchor && e.source !== anchor)
      ) {
        next.delete(id);
        split = true;
      }
    }
  } while (split);

  const connected = new Set<string>();
  for (const link of links) {
    if (hidden.has(link.source) || hidden.has(link.target)) continue;
    const from = owner.get(link.source) ?? link.source;
    const to = owner.get(link.target) ?? link.target;
    if (from === to) continue;
    connected.add(from);
    connected.add(to);
  }
  const groups = Map.groupBy(owner, ([, anchor]) => anchor);
  for (const [anchor, members] of groups) {
    const stages = members.filter(([id]) => nodes.get(id)?.recipe);
    // Keep standalone stages on simple chains, and never reduce a connected
    // component to an isolated node that a Sankey diagram cannot represent.
    if (
      !stages.length ||
      !connected.has(anchor) ||
      (stages.length === 1 && (inputs.get(stages[0][0])?.length ?? 0) < 2)
    )
      for (const [member] of members) owner.delete(member);
  }
  return owner;
}

function joinBranches(next: Map<string, string[]>): Map<string, string> {
  const owner = new Map<string, string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, targets] of next) {
      if (owner.has(id)) continue;
      const exits = new Set(
        targets.map((target) => owner.get(target) ?? target),
      );
      exits.delete(id);
      if (exits.size !== 1) continue;
      const [anchor] = exits;
      owner.set(id, anchor);
      for (const [member, group] of owner)
        if (group === id) owner.set(member, anchor);
      changed = true;
    }
  }
  return owner;
}

function redirect(
  links: MaterialLink[],
  node: Node,
  item: Node,
  inputs = links.filter((link) => link.target === node.id),
  consumers = links.filter((link) => link.source === item.id),
): MaterialLink[] {
  const retained = links.filter(
    (link) =>
      link.target !== node.id &&
      link.source !== node.id &&
      link.source !== item.id,
  );
  for (const input of inputs)
    for (const consumer of consumers)
      retained.push({
        source: input.source,
        target: consumer.target,
        itemId: input.itemId,
        fraction: input.fraction.mul(consumer.fraction),
      });
  return combineLinks(retained);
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
