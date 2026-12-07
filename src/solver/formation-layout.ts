import { Constraint, Model, Variable } from 'glpk-ts';

import { gcd, Rational } from '~/rational/rational';

import type { EnvironmentChoice } from './environment';
import { minimumFormationForges } from './formation-packing';
import { addModelRow, ModelRow, ModelRowProperties } from './model-extension';

type Terms = [Variable, number][];
export type FormationRates = Map<string, [Variable, Rational][]>;

/** Express positive rates as integer multiples of their common unit. */
export function formationOutputUnits(
  sources: readonly [Variable, Rational][],
): Terms | undefined {
  if (!sources.length) return [];
  const unit = sources
    .map(([, rate]) => rate)
    .reduce((a, b) => new Rational(gcd(a.p, b.p), (a.q / gcd(a.q, b.q)) * b.q));
  const terms: Terms = [];
  for (const [variable, rate] of sources) {
    const factor = rate.div(unit).p;
    if (factor > 1000n) return;
    terms.push([variable, Number(factor)]);
  }
  return terms;
}
export interface FormationGroup {
  projections: number;
  variables: Variable[];
  products?: Map<string, Variable[]>;
}

interface PackingBranch {
  lb: number;
  ub?: number;
  parity?: number;
  child: PackingTree;
}
type PackingTree =
  | { id: number; extra: number }
  | { id: number; branches: PackingBranch[] };

/** Build the finite packing disjunction only when the relaxation is unbounded. */
function unboundedPackingChoice(
  model: Model,
  byDepth: Constraint[],
  fieldTerms: Terms[],
  balance: Constraint,
  integers: Set<Variable>,
  dynamicRows: ModelRow[],
): EnvironmentChoice {
  // The even/odd tails preserve the packing excess by the reduction and
  // constructive witness in docs/formation-layout.md.
  const caps = [4, 4, 14, 12];
  const trees = new Map<string, PackingTree>();
  const leaf = (extra: number): PackingTree => {
    const key = `extra:${String(extra)}`;
    let tree = trees.get(key);
    if (!tree) {
      tree = { id: trees.size, extra };
      trees.set(key, tree);
    }
    return tree;
  };
  function build(depth: number, counts: number[]): PackingTree {
    if (depth === caps.length) {
      const demand = counts.reduce((sum, count, i) => sum + (i + 1) * count, 0);
      return leaf(minimumFormationForges(counts) - Math.ceil(demand / 2));
    }
    const cap = caps[depth];
    const children = Array.from({ length: cap + 2 }, (_, count) =>
      build(depth + 1, [...counts, count]),
    );
    const key = `${String(depth)}:${children.map((child) => child.id).join(',')}`;
    const known = trees.get(key);
    if (known) return known;

    // Identical subtrees can share an interval or an even/odd tail.
    const used = Array<boolean>(cap).fill(false);
    const branches: PackingBranch[] = [];
    if (children[cap] === children[cap + 1]) {
      let lb = cap;
      while (lb > 0 && children[lb - 1] === children[cap]) used[--lb] = true;
      branches.push({ lb, child: children[cap] });
    } else {
      for (const parity of [0, 1]) {
        const child = children[cap + parity];
        let lb = cap + parity;
        while (lb >= 2 && children[lb - 2] === child) {
          lb -= 2;
          used[lb] = true;
        }
        branches.push({ lb, parity, child });
      }
    }
    for (let lb = 0; lb < cap; lb++) {
      if (used[lb]) continue;
      let ub = lb;
      while (ub + 1 < cap && !used[ub + 1] && children[ub + 1] === children[lb])
        ub++;
      branches.push({ lb, ub, child: children[lb] });
      lb = ub;
    }
    const tree = { id: trees.size, branches };
    trees.set(key, tree);
    return tree;
  }

  const root = build(0, []);
  const parityRows: (Constraint | undefined)[] = [];
  const parityRow = (depth: number): Constraint => {
    let row = parityRows[depth];
    if (!row) {
      const pairs = model.addVar({ type: 'integer', lb: 0 });
      integers.add(pairs);
      row = addModelRow(
        model,
        {
          name: `formation-parity-${depth}`,
          coeffs: [...fieldTerms[depth], [pairs, -2]],
          lb: 0,
          ub: 1,
        },
        dynamicRows,
      );
      parityRows[depth] = row;
    }
    return row;
  };
  const choice: EnvironmentChoice = [];
  function expand(
    tree: PackingTree,
    depth: number,
    bounds: EnvironmentChoice[number],
  ): void {
    if ('extra' in tree) {
      // D - 2F is -2e for even D and -2e-1 for odd D.
      choice.push([
        ...bounds,
        { row: balance, lb: -2 * tree.extra - 1, ub: -2 * tree.extra },
      ]);
      return;
    }
    for (const branch of tree.branches) {
      const more: EnvironmentChoice[number] = [];
      if (branch.lb !== 0 || branch.ub != null)
        more.push({ row: byDepth[depth], lb: branch.lb, ub: branch.ub });
      if (branch.parity != null)
        more.push({
          row: parityRow(depth),
          lb: branch.parity,
          ub: branch.parity,
        });
      expand(branch.child, depth + 1, [...bounds, ...more]);
    }
  }
  expand(root, 0, []);
  return choice;
}

export interface FormationLayout {
  forges: Variable;
  fields: Variable[];
  choices: EnvironmentChoice[];
  /** Split large equal-price searches before solving the relaxed layout. */
  initialChoice?: EnvironmentChoice;
  dynamicRows: ModelRow[];
  outputs: FormationRates;
  inputs?: FormationRates;
  sources: Variable[];
  /** Each group belongs to one owner and one formation type and tier. */
  productGroups?: { capacity: number; products: Variable[][] }[];
  auxiliaries: Variable[];
  conflict(): EnvironmentChoice | undefined;
  unboundedChoice(integers: Set<Variable>): EnvironmentChoice;
  preferences(integers: Set<Variable>): Terms[];
}

export function formationLayout(
  model: Model,
  groups: Map<string, FormationGroup>,
  forges: Variable,
  rows: ModelRow[],
  integers: Set<Variable>,
  capacity: number,
  outputs: FormationRates,
  auxiliaries: Variable[],
  automatic = true,
): FormationLayout {
  const dynamicRows: ModelRow[] = [];
  const areas = Array.from(groups, ([id, { projections, variables }]) => {
    const field = model.addVar({
      type: 'integer',
      lb: 0,
      name: `fields-${id}`,
    });
    integers.add(field);
    const empty: Terms = [
      [field, capacity],
      ...variables.map<[Variable, number]>((v) => [v, -1]),
    ];
    // Only the last 5×5 area of each colour and tier can be partially occupied.
    addModelRow(
      model,
      {
        name: `formation-field-count-${id}`,
        coeffs: empty,
        lb: 0,
        ub: capacity - 1,
      },
      rows,
    );
    return { id, projections, field, empty };
  });
  const demand: Terms = areas.map((a) => [a.field, a.projections]);
  // In a straight row ordered by descending depth, share up to two ports at each join.
  // Only the two ends and the transition to depth one can leave ports unused (four in total).
  const balance = addModelRow(
    model,
    {
      name: 'formation-projection-balance',
      coeffs: [...demand, [forges, -2]],
      lb: -4,
      ub: 0,
    },
    rows,
  );
  addModelRow(
    model,
    {
      name: 'formation-minimum-demand',
      coeffs: [...demand, [forges, -1]],
      lb: 0,
    },
    rows,
  );

  // Removing a whole field leaves its ports facing empty space on the same layout.
  const fieldTerms: Terms[] = [1, 2, 3, 4].map((depth) =>
    areas.filter((a) => a.projections === depth).map((a) => [a.field, 1]),
  );
  const byDepth = fieldTerms.map((coeffs) => model.addConstr({ coeffs }));
  const count = model.addConstr({ coeffs: [[forges, 1]] });
  const fourthEnds = model.addConstr({
    coeffs: [
      [forges, 1],
      ...areas
        .filter((a) => a.projections === 4)
        .map<[Variable, number]>((a) => [a.field, -2]),
    ],
  });
  let initialChoice: EnvironmentChoice | undefined;
  const rates = [...outputs.values()];
  if (
    automatic &&
    fieldTerms[3].length &&
    rates.filter((terms) => terms.length > 2).length > 1 &&
    new Set(rates.flat().map(([v]) => v.obj)).size === 1
  ) {
    // Each checkerboard colour receives at most F ports. Fields of depth
    // 2, 3 and 4 need 1, 1 and 2 pairs, so together they use at most 2 floor(F/2).
    if (fieldTerms[1].length) {
      const pairs = model.addVar({ type: 'integer', lb: 0 });
      integers.add(pairs);
      auxiliaries.push(pairs);
      addModelRow(
        model,
        {
          name: 'formation-port-pairs',
          coeffs: [
            [pairs, -2],
            ...fieldTerms[1],
            ...fieldTerms[2],
            ...fieldTerms[3].map(([v]): [Variable, number] => [v, 2]),
          ],
          ub: 0,
        },
        rows,
      );
      addModelRow(
        model,
        {
          name: 'formation-pair-capacity',
          coeffs: [
            [forges, 1],
            [pairs, -2],
          ],
          lb: 0,
          ub: 1,
        },
        rows,
      );
    }
    // Four exterior corners require eight gaps. The small branch also keeps
    // routes that bypass arrays completely, where the corner bound is invalid.
    const corners = model.addConstr({
      coeffs: [
        [forges, 8],
        ...areas.map(({ field, projections }): [Variable, number] => [
          field,
          [0, 0, -4, -11, -16][projections],
        ]),
      ],
    });
    initialChoice = [
      // A cheap route without arrays bounds the search over larger layouts.
      [{ row: count, ub: 1 }],
      [
        { row: fourthEnds, lb: 2 },
        { row: corners, lb: 8 },
      ],
    ];
  }
  const packing = new Map<string, number>();
  let unbounded: EnvironmentChoice | undefined;
  return {
    forges,
    fields: areas.map((a) => a.field),
    dynamicRows,
    outputs,
    sources: [...groups.values()].flatMap((group) => group.variables),
    productGroups: [...groups.values()].flatMap(({ products }) =>
      products && products.size > 1
        ? [{ capacity, products: [...products.values()] }]
        : [],
    ),
    auxiliaries,
    // A chain of four-projection fields occupies two additional furnace sites at its ends.
    initialChoice,
    choices: initialChoice
      ? [initialChoice]
      : areas.some((a) => a.projections === 4)
        ? [[[{ row: fourthEnds, lb: 2 }], [{ row: byDepth[3], ub: 0 }]]]
        : [],
    conflict(): EnvironmentChoice | undefined {
      const counts = byDepth.map((row) => Math.round(row.valueMIP));
      const key = counts.join(',');
      let exact = packing.get(key);
      if (exact == null) {
        exact = minimumFormationForges(counts);
        packing.set(key, exact);
      }
      const candidate = Math.round(forges.valueMIP);
      if (candidate === exact) return;
      if (candidate < exact) {
        // Every layout containing these fields needs at least this many forges.
        return [
          [{ row: count, lb: exact }],
          ...byDepth.flatMap((row, i) =>
            counts[i] ? [[{ row, ub: counts[i] - 1 }]] : [],
          ),
        ];
      }
      return [
        [{ row: count, ub: exact }],
        ...byDepth.map((row, i) => [{ row, lb: counts[i] + 1 }]),
      ];
    },
    unboundedChoice(currentIntegers: Set<Variable>): EnvironmentChoice {
      return (unbounded ??= unboundedPackingChoice(
        model,
        byDepth,
        fieldTerms,
        balance,
        currentIntegers,
        dynamicRows,
      ));
    },
    preferences(currentIntegers: Set<Variable>): Terms[] {
      const partials: Terms = [];
      const fields: Terms = [];
      const largest = model.addVar({ lb: 0 });
      const minFilled = model.addVar({ lb: 0, ub: capacity - 1 });
      const maxFilled = model.addVar({ lb: 0, ub: capacity - 1 });
      const add = (properties: ModelRowProperties): void => {
        addModelRow(model, properties, dynamicRows);
      };
      for (const { field, empty } of areas) {
        const partial = model.addVar({ type: 'binary', lb: 0, ub: 1 });
        currentIntegers.add(partial);
        add({
          name: 'formation-partial-upper',
          coeffs: [...empty, [partial, 1 - capacity]],
          ub: 0,
        });
        add({
          name: 'formation-partial-lower',
          coeffs: [...empty, [partial, -1]],
          lb: 0,
        });
        add({
          name: 'formation-largest-field',
          coeffs: [
            [largest, 1],
            [field, -1],
          ],
          lb: 0,
        });
        partials.push([partial, 1]);
        fields.push([field, 1]);
        // A partial field has 25 - empty positions. Full or absent fields do not enter the range.
        add({
          name: 'formation-min-filled',
          coeffs: [...empty, [minFilled, 1]],
          ub: capacity,
        });
        add({
          name: 'formation-max-filled',
          coeffs: [...empty, [maxFilled, 1], [partial, -capacity]],
          lb: 0,
        });
      }
      add({
        name: 'formation-filled-range',
        coeffs: [
          [maxFilled, 1],
          [minFilled, -1],
        ],
        lb: 0,
      });
      return [
        partials,
        fields,
        [[largest, 1]],
        [
          [maxFilled, 1],
          [minFilled, -1],
        ],
      ];
    },
  };
}
