import { rational } from '~/rational/rational';

import { Node } from './node';
import { MaterialFlow, MaterialLink, simplifyFlow } from './simplify-flow';

function node(id: string, recipe = false): Node {
  return {
    id,
    name: id,
    text: '',
    color: '',
    stepId: id,
    icon: {} as any,
    recipe: recipe ? ({} as any) : undefined,
  };
}

function link(
  source: string,
  target: string,
  itemId: string,
  numerator: bigint,
  denominator = 1n,
): MaterialLink {
  return { source, target, itemId, fraction: rational(numerator, denominator) };
}

function branch(): MaterialFlow {
  return {
    nodes: [
      node('i|raw'),
      node('i|water'),
      node('r|basic', true),
      node('i|mid'),
      node('r|a', true),
      node('r|b', true),
    ],
    links: [
      link('i|raw', 'r|basic', 'raw', 3n, 4n),
      link('i|raw', 'r|a', 'raw', 1n, 4n),
      link('i|water', 'r|basic', 'water', 1n),
      link('r|basic', 'i|mid', 'mid', 1n),
      link('i|mid', 'r|a', 'mid', 2n, 5n),
      link('i|mid', 'r|b', 'mid', 3n, 5n),
    ],
  };
}

describe('simplifyFlow', () => {
  const options = { canSimplify: (n: Node): boolean => n.id === 'r|basic' };

  it('allocates shared input exactly and adds direct uses without mutation', () => {
    const input = branch();
    const originalLinks = input.links.map((edge) => ({ ...edge }));
    const result = simplifyFlow(input, options);

    expect(result.nodes.map((entry) => entry.id)).not.toContain('r|basic');
    expect(result.nodes.map((entry) => entry.id)).not.toContain('i|mid');
    expect(result.links).toEqual([
      link('i|raw', 'r|a', 'raw', 11n, 20n),
      link('i|raw', 'r|b', 'raw', 9n, 20n),
      link('i|water', 'r|a', 'water', 2n, 5n),
      link('i|water', 'r|b', 'water', 3n, 5n),
    ]);
    expect(
      result.nodes.find((entry) => entry.id === 'r|a')?.simplifiedRecipeNames,
    ).toEqual(['r|basic']);
    expect(input.links).toEqual(originalLinks);
    expect(
      input.nodes.find((entry) => entry.id === 'r|a')?.simplifiedRecipeNames,
    ).toBeUndefined();
  });

  it('retains multi-output processes and unbalanced material allocations', () => {
    for (const extra of [
      link('r|basic', 'i|water', 'water', 1n),
      link('i|mid', 's|mid', 'mid', 1n, 5n),
      link('i|mid', 'o|mid', 'mid', 1n, 5n),
    ]) {
      const input = branch();
      if (extra.target.startsWith('s|') || extra.target.startsWith('o|'))
        input.nodes.push(node(extra.target));
      input.links.push(extra);
      expect(
        simplifyFlow(input, options).nodes.map((entry) => entry.id),
      ).toContain('r|basic');
    }
  });

  it('folds a non-manufacturing chain into a final product and keeps every input', () => {
    const input: MaterialFlow = {
      nodes: [
        node('i|ore'),
        node('i|water'),
        node('r|first', true),
        node('i|mid'),
        node('r|last', true),
        node('i|product'),
        { ...node('o|product'), text: '12/m' },
      ],
      links: [
        link('i|ore', 'r|first', 'ore', 1n),
        link('r|first', 'i|mid', 'mid', 1n),
        link('i|mid', 'r|last', 'mid', 1n),
        link('i|water', 'r|last', 'water', 1n),
        link('r|last', 'i|product', 'product', 1n),
        link('i|product', 'o|product', 'product', 1n),
      ],
    };
    const result = simplifyFlow(input, { canSimplify: () => true });
    expect(result.nodes.map((entry) => entry.id)).toEqual([
      'i|ore',
      'i|water',
      'o|product',
    ]);
    expect(result.nodes[2].text).toBe('12/m');
    expect(result.links).toEqual([
      link('i|water', 'o|product', 'water', 1n),
      link('i|ore', 'o|product', 'ore', 1n),
    ]);
    expect(result.nodes[2].simplifiedRecipeNames).toEqual([
      'r|first',
      'r|last',
    ]);
  });

  it('allocates shared flow between a final product and another consumer', () => {
    const input = branch();
    input.nodes.push(node('o|mid'));
    input.links[4].target = 'o|mid';
    const result = simplifyFlow(input, options);
    expect(result.nodes.map((entry) => entry.id)).toContain('o|mid');
    expect(result.links).toContain(link('i|raw', 'o|mid', 'raw', 3n, 10n));
    expect(result.links).toContain(link('i|water', 'o|mid', 'water', 2n, 5n));
    expect(result.links).toContain(link('i|raw', 'r|b', 'raw', 9n, 20n));
  });

  it('continues folding through a chain while keeping its input once', () => {
    const input: MaterialFlow = {
      nodes: [
        node('i|raw'),
        node('r|first', true),
        node('i|mid'),
        node('r|second', true),
        node('i|next'),
        node('r|manufacturer', true),
      ],
      links: [
        link('i|raw', 'r|first', 'raw', 1n),
        link('r|first', 'i|mid', 'mid', 1n),
        link('i|mid', 'r|second', 'mid', 1n),
        link('r|second', 'i|next', 'next', 1n),
        link('i|next', 'r|manufacturer', 'next', 1n),
      ],
    };
    const result = simplifyFlow(input, {
      canSimplify: (entry) => entry.id !== 'r|manufacturer',
    });
    expect(result.nodes.map((entry) => entry.id)).toEqual([
      'i|raw',
      'r|manufacturer',
    ]);
    expect(result.links).toEqual([link('i|raw', 'r|manufacturer', 'raw', 1n)]);
    expect(result.nodes[1].simplifiedRecipeNames).toEqual([
      'r|first',
      'r|second',
    ]);
  });

  it('retains cycles and unknown or incomplete material allocations', () => {
    const cycle = branch();
    cycle.links.push(link('r|a', 'i|raw', 'raw', 1n));
    expect(
      simplifyFlow(cycle, options).nodes.map((entry) => entry.id),
    ).toContain('r|basic');

    const partialOutput = branch();
    partialOutput.links[3].fraction = rational(3n, 4n);
    expect(
      simplifyFlow(partialOutput, options).nodes.map((entry) => entry.id),
    ).toContain('r|basic');

    const partialUse = branch();
    partialUse.links[5].fraction = rational(2n, 5n);
    expect(
      simplifyFlow(partialUse, options).nodes.map((entry) => entry.id),
    ).toContain('r|basic');

    expect(
      simplifyFlow(branch(), { canSimplify: () => false }).nodes.length,
    ).toBe(6);
  });

  it('retains resource, objective and explicitly protected nodes', () => {
    const noInputs = branch();
    noInputs.links = noInputs.links.filter((edge) => edge.target !== 'r|basic');
    expect(
      simplifyFlow(noInputs, options).nodes.map((entry) => entry.id),
    ).toContain('r|basic');

    const objective = branch();
    objective.nodes.find((entry) => entry.id === 'r|basic')!.recipeObjectiveId =
      'goal';
    expect(
      simplifyFlow(objective, options).nodes.map((entry) => entry.id),
    ).toContain('r|basic');

    for (const id of ['r|basic', 'i|mid', 'r|a']) {
      const result = simplifyFlow(branch(), {
        ...options,
        boundaryNodeIds: new Set([id]),
      });
      expect(result.nodes.map((entry) => entry.id)).toContain('r|basic');
    }
  });

  it('does not simplify graphs with ambiguous or missing nodes', () => {
    const duplicate = branch();
    duplicate.nodes.push(node('i|mid'));
    expect(simplifyFlow(duplicate, options).nodes.length).toBe(7);

    const missing = branch();
    missing.nodes = missing.nodes.filter((entry) => entry.id !== 'r|a');
    expect(
      simplifyFlow(missing, options).nodes.map((entry) => entry.id),
    ).toContain('r|basic');
  });
});
