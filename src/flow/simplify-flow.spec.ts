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

  const overview = {
    canSimplify: (): boolean => true,
    canGroup: (): boolean => true,
  };

  it('groups parallel formations without netting returned feedstock', () => {
    const input: MaterialFlow = {
      nodes: [
        node('i|ore'),
        node('r|one', true),
        node('r|two', true),
        node('i|metal'),
        node('o|metal'),
        node('s|metal'),
      ],
      links: [
        link('i|ore', 'r|one', 'ore', 1n, 3n),
        link('i|ore', 'r|two', 'ore', 2n, 3n),
        link('r|one', 'i|ore', 'ore', 1n, 5n),
        link('r|two', 'i|ore', 'ore', 2n, 15n),
        link('r|one', 'i|metal', 'metal', 1n, 5n),
        link('r|two', 'i|metal', 'metal', 4n, 5n),
        link('i|metal', 'o|metal', 'metal', 3n, 4n),
        link('i|metal', 's|metal', 'metal', 1n, 4n),
      ],
    };
    const folded = simplifyFlow(input, overview);
    expect(folded.links).toEqual([
      link('i|ore', 'i|metal', 'ore', 1n),
      link('i|metal', 'i|ore', 'ore', 1n, 3n),
      ...input.links.slice(-2),
    ]);
    expect(
      folded.nodes.find((n) => n.id === 'i|metal')?.simplifiedRecipeNames,
    ).toEqual(['r|one', 'r|two']);
    const open = simplifyFlow(input, {
      ...overview,
      isExpanded: (id) => id === 'i|metal',
    });
    expect(open.links).toEqual(input.links);
    expect(open.nodes.find((n) => n.id === 'i|metal')?.expanded).toBeTrue();
  });

  it('keeps orders and other producers outside a downstream assembly line', () => {
    const input: MaterialFlow = {
      nodes: [
        node('i|raw'),
        node('r|p', true),
        { ...node('m|p', true), recipeObjectiveId: '1' },
        node('i|x'),
        node('r|q', true),
        node('i|y'),
        node('o|y'),
      ],
      links: [
        link('i|raw', 'r|p', 'raw', 1n),
        link('r|p', 'i|x', 'x', 1n, 2n),
        link('m|p', 'i|x', 'x', 1n, 2n),
        link('i|x', 'r|q', 'x', 1n),
        link('r|q', 'i|y', 'y', 1n),
        link('i|y', 'o|y', 'y', 1n),
      ],
    };
    const result = simplifyFlow(input, {
      ...overview,
      canSimplify: () => false,
    });
    expect(result.links).toEqual(input.links);
  });

  it('keeps a planting loop accessible when its only external input is hidden', () => {
    const input: MaterialFlow = {
      nodes: [
        node('i|water'),
        node('r|grow', true),
        node('i|crop'),
        node('r|seed', true),
        node('i|seed'),
        node('o|crop'),
      ],
      links: [
        link('i|water', 'r|grow', 'water', 1n),
        link('i|seed', 'r|grow', 'seed', 1n),
        link('r|grow', 'i|crop', 'crop', 1n),
        link('i|crop', 'r|seed', 'crop', 1n, 2n),
        link('r|seed', 'i|seed', 'seed', 1n),
        link('i|crop', 'o|crop', 'crop', 1n, 2n),
      ],
    };
    expect(simplifyFlow(input, overview).links).toEqual([
      link('i|water', 'o|crop', 'water', 1n),
    ]);
    const hidden = simplifyFlow(input, {
      ...overview,
      hiddenNodeIds: new Set(['i|water']),
    });
    expect(hidden.links).toEqual(input.links);
  });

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

  it('keeps a junction when splitting its inputs would add more edges', () => {
    const input = branch();
    input.nodes.push(node('i|fuel'), node('r|c', true), node('r|d', true));
    input.links[4].fraction = input.links[5].fraction = rational(1n, 4n);
    input.links.push(
      link('i|fuel', 'r|basic', 'fuel', 1n),
      link('i|mid', 'r|c', 'mid', 1n, 4n),
      link('i|mid', 'r|d', 'mid', 1n, 4n),
    );
    expect(simplifyFlow(input, options)).toEqual(input);
  });

  it('restores a shared process once and keeps the other branch folded', () => {
    const input = branch();
    for (const id of ['a', 'b']) {
      input.nodes.find((n) => n.id === 'r|' + id)!.name = 'same name';
      input.nodes.push(node('i|' + id), node('o|' + id));
      input.links.push(
        link('r|' + id, 'i|' + id, id, 1n),
        link('i|' + id, 'o|' + id, id, 1n),
      );
    }
    const render = (...expanded: string[]): MaterialFlow =>
      simplifyFlow(input, {
        canSimplify: () => true,
        isExpanded: (id) => expanded.includes(id),
      });
    const closed = render();
    const one = render('o|a');
    expect(one.nodes.find((n) => n.id === 'o|a')?.expanded).toBeTrue();
    expect(
      one.nodes.find((n) => n.id === 'o|b')?.simplifiedRecipeNames,
    ).toEqual(['same name']);
    expect(one.links).toContain(link('i|mid', 'o|b', 'mid', 3n, 5n));
    expect(one.links).toContain(link('i|raw', 'r|a', 'raw', 1n, 4n));
    const both = render('o|a', 'o|b');
    expect(both.links).toEqual(input.links);
    expect(both.nodes.filter((n) => n.id === 'r|basic').length).toBe(1);
    expect(render('o|b').nodes.map((n) => n.id)).toContain('r|basic');
    expect(render()).toEqual(closed);
  });

  it('keeps the other groups clickable when a shared process is restored', () => {
    // Restoring S adds a third distinct input to X. Replanning from here
    // would move the remaining group from D/E onto X itself.
    const input: MaterialFlow = {
      nodes: [
        node('i|a'),
        node('i|b'),
        node('r|s', true),
        node('i|s'),
        node('r|h', true),
        node('i|h'),
        node('r|x', true),
        node('i|x'),
        node('r|c', true),
        node('r|d', true),
        node('r|e', true),
      ],
      links: [
        link('i|a', 'r|s', 'a', 1n, 2n),
        link('i|a', 'r|x', 'a', 1n, 2n),
        link('i|b', 'r|h', 'b', 1n),
        link('r|s', 'i|s', 's', 1n),
        link('i|s', 'r|c', 's', 1n, 2n),
        link('i|s', 'r|x', 's', 1n, 2n),
        link('r|h', 'i|h', 'h', 1n),
        link('i|h', 'r|x', 'h', 1n),
        link('r|x', 'i|x', 'x', 1n),
        link('i|x', 'r|d', 'x', 1n, 2n),
        link('i|x', 'r|e', 'x', 1n, 2n),
      ],
    };
    const render = (...ids: string[]): MaterialFlow =>
      simplifyFlow(input, {
        canSimplify: () => true,
        isExpanded: (id) => ids.includes(id),
      });
    const partial = render('r|c');
    expect(
      partial.nodes.find((n) => n.id === 'r|d')?.simplifiedRecipeNames,
    ).toEqual(['r|h', 'r|x']);
    expect(render('r|c', 'r|d').links).toEqual(input.links);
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
    const reversed = simplifyFlow(
      { ...input, nodes: [...input.nodes].reverse() },
      { canSimplify: () => true },
    );
    expect(reversed.links).toEqual(result.links);
    expect(reversed.nodes.length).toBe(3);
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
