import { Model, Variable } from 'glpk-ts';

type Terms = [Variable, number][];
interface Group {
  projections: number;
  variables: Variable[];
}

/** Compact diagonal rows of up to four 5×5 fields. Each forge inlet serves both ports. */
export function formationLayout(
  model: Model,
  groups: Map<string, Group>,
  tolerance: number,
): { single: Terms; split: Terms } {
  const fieldsByDepth = new Map<number, Terms>();
  for (const [id, group] of groups) {
    const field = model.addVar({
      type: 'integer',
      lb: 0,
      name: `fields-${id}`,
    });
    // Five lanes of five effective positions. Different formations keep their own field.
    model.addConstr({
      coeffs: [
        [field, 25],
        ...group.variables.map<[Variable, number]>((v) => [v, -1]),
      ],
      lb: -tolerance,
      ub: 25 - tolerance,
    });
    const terms = fieldsByDepth.get(group.projections) ?? [];
    terms.push([field, 1]);
    fieldsByDepth.set(group.projections, terms);
  }

  const single: Terms = [];
  const split: Terms = [];
  const ends: Terms = [];
  const multiProjectionEnds: Terms = [];
  for (const [depth, fields] of fieldsByDepth) {
    // The ports select their colours independently, so equal-depth fields can share a row.
    const remainder: Terms = [];
    const count: Terms = [...fields];
    for (const length of [1, 2, 3, 4]) {
      const blocks = model.addVar({
        type: length === 4 ? 'integer' : 'binary',
        lb: 0,
      });
      count.push([blocks, -length]);
      if (length < 4) remainder.push([blocks, 1]);

      // Each diagonal neighbour shares at most two physical forge positions.
      let shared = 0;
      let previous = 0;
      for (let i = 1; i < length; i++) {
        previous = Math.min(2, depth - previous);
        shared += previous;
      }
      const singles = depth * length - 2 * shared;
      if (singles) single.push([blocks, singles]);
      if (shared) split.push([blocks, shared]);
      if (length === 1 || (length === 3 && depth <= 2)) {
        ends.push([blocks, 1]);
        if (depth >= 2) multiProjectionEnds.push([blocks, 1]);
      }
    }
    model.addConstr({ coeffs: count, lb: 0, ub: 0 });
    model.addConstr({ coeffs: remainder, ub: 1 });
  }

  // Pair the leftover solitary fields. A pair with two multi-projection ends can share twice.
  function shareEnds(terms: Terms): void {
    const pairs = model.addVar({ type: 'integer', lb: 0 });
    model.addConstr({ coeffs: [...terms, [pairs, -2]], lb: 0, ub: 1 });
    single.push([pairs, -2]);
    split.push([pairs, 1]);
  }
  if (fieldsByDepth.size > 1) shareEnds(ends);
  if ([...fieldsByDepth.keys()].filter((depth) => depth >= 2).length > 1)
    shareEnds(multiProjectionEnds);
  return { single, split };
}
