import { Constraint, Model, Variable } from 'glpk-ts';

import { EnvironmentChoice } from '~/helpers/environment-cases';
import { minimumFormationForges } from '~/helpers/formation-packing';
import { Rational } from '~/models/rational';

type Terms = [Variable, number][];
interface Group {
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
      row = model.addConstr({
        coeffs: [...fieldTerms[depth], [pairs, -2]],
        lb: 0,
        ub: 1,
      });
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
  tightenPacking?(): void;
  conflict(): EnvironmentChoice | undefined;
  unboundedChoice?(): EnvironmentChoice;
  preferences(): Terms[];
  fivePreference?(values: number[]): Terms;
  arrangement?: {
    pairs?: Variable;
    groups: { variables: Variable[]; products: Variable[][] }[];
    flows: Map<string, [Variable, Rational][]>;
  };
}

export function formationLayout(
  model: Model,
  groups: Map<string, Group>,
  forges: Variable,
  flows?: Map<string, [Variable, Rational][]>,
): FormationLayout {
  const areas = Array.from(
    groups,
    ([id, { projections, variables, products }]) => {
      const field = model.addVar({
        type: 'integer',
        lb: 0,
        name: `fields-${id}`,
      });
      const empty: Terms = [
        [field, 25],
        ...variables.map<[Variable, number]>((v) => [v, -1]),
      ];
      // Only the last 5×5 area of each colour and tier can be partially occupied.
      model.addConstr({ coeffs: empty, lb: 0, ub: 24 });
      return { id, projections, field, empty, products, variables };
    },
  );
  const demand: Terms = areas.map((a) => [a.field, a.projections]);
  // In a straight row ordered by descending depth, share up to two ports at each join.
  // Only the two ends and the transition to depth one can leave ports unused (four in total).
  const balance = model.addConstr({
    coeffs: [...demand, [forges, -2]],
    lb: -4,
    ub: 0,
  });
  model.addConstr({ coeffs: [...demand, [forges, -1]], lb: 0 });

  // Removing a whole field leaves its ports facing empty space on the same layout.
  const fieldTerms: Terms[] = [1, 2, 3, 4].map((depth) =>
    areas.filter((a) => a.projections === depth).map((a) => [a.field, 1]),
  );
  // Each forge reaches at most one field of each checkerboard colour.
  // Each colour can therefore use at most floor(forges / 2) pairs of ports.
  // Without depth-two fields, the total port bound already implies this.
  let pairs: Variable | undefined;
  if (fieldTerms[1].length) {
    pairs = model.addVar({ type: 'integer', lb: 0 });
    const needed: Terms = areas
      .filter((a) => a.projections >= 2)
      .map((a) => [a.field, Math.floor(a.projections / 2)]);
    model.addConstr({ coeffs: [[pairs, -2], ...needed], ub: 0 });
    model.addConstr({ coeffs: [[forges, 1], [pairs, -2]], lb: 0 });
  }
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
  const packing = new Map<string, number>();
  let unbounded: EnvironmentChoice | undefined;
  return {
    forges,
    fields: areas.map((a) => a.field),
    arrangement: flows
      ? {
          pairs,
          groups: areas.map(({ variables, products }) => ({
            variables,
            products: [...(products?.values() ?? [])],
          })),
          flows,
        }
      : undefined,
    // A chain of four-projection fields occupies two additional furnace sites at its ends.
    choices: areas.some((a) => a.projections === 4)
      ? [[[{ row: fourthEnds, lb: 2 }], [{ row: byDepth[3], ub: 0 }]]]
      : [],
    tightenPacking(): void {
      // The corner bound applies only when even the continuous plan needs arrays.
      if ((forges.lb ?? 0) === 0) {
        const upper = forges.ub;
        try {
          forges.ub = 0;
          // Presolve can rule out zero forges before the economic search.
          const code = model.simplex({ msgLevel: 'off', presolve: true });
          if (
            code !== 'no_primal_feasible' &&
            !(code === 'ok' && model.status === 'no_feasible')
          )
            return;
        } finally {
          forges.ub = upper;
        }
      }
      // With S single-ended forges, 4(n1 + n2 + S) + n3 >= 8. Substituting
      // S = 2F - sum(depth * fields) gives the bound in docs/formation-layout.md.
      const weight = [0, 4, 11, 16];
      model.addConstr({
        coeffs: [
          [forges, 8],
          ...areas
            .filter((a) => a.projections >= 2)
            .map<[Variable, number]>((a) => [
              a.field,
              -weight[a.projections - 1],
            ]),
        ],
        lb: 8,
      });
    },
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
    unboundedChoice(): EnvironmentChoice {
      return (unbounded ??= unboundedPackingChoice(
        model,
        byDepth,
        fieldTerms,
        balance,
      ));
    },
    preferences(): Terms[] {
      const partials: Terms = [];
      const fields: Terms = [];
      const largest = model.addVar({ lb: 0 });
      const minFilled = model.addVar({ lb: 0, ub: 24 });
      const maxFilled = model.addVar({ lb: 0, ub: 24 });
      for (const { field, empty } of areas) {
        const partial = model.addVar({ type: 'binary' });
        model.addConstr({ coeffs: [...empty, [partial, -24]], ub: 0 });
        model.addConstr({ coeffs: [...empty, [partial, -1]], lb: 0 });
        model.addConstr({
          coeffs: [
            [largest, 1],
            [field, -1],
          ],
          lb: 0,
        });
        partials.push([partial, 1]);
        fields.push([field, 1]);
        // A partial field has 25 - empty positions. Full or absent fields do not enter the range.
        model.addConstr({ coeffs: [...empty, [minFilled, 1]], ub: 25 });
        model.addConstr({
          coeffs: [...empty, [maxFilled, 1], [partial, -25]],
          lb: 0,
        });
      }
      model.addConstr({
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
    fivePreference(values: number[]): Terms {
      const mixed = areas.filter((area) => (area.products?.size ?? 0) > 1);
      const count = (variables: Variable[]): number =>
        Math.round(
          variables.reduce(
            (sum, variable) => sum + (values[variable.id - 1] ?? 0),
            0,
          ),
        );
      const score = mixed.reduce((total, area) => {
        const counts = [...(area.products?.values() ?? [])].map(count);
        if (counts.filter((amount) => amount > 0).length < 2) return total;
        return (
          total +
          counts.reduce((sum, amount) => {
            const remainder = amount % 5;
            return sum + (remainder === 0 ? 0 : 1);
          }, 0)
        );
      }, 0);
      // Zero is a global lower bound, so do not add columns or solve again.
      if (score === 0) return [];

      const k = mixed.reduce(
        (total, area) => total + (area.products?.size ?? 0),
        0,
      );
      const objective: Terms = [];
      const forgesUsed = Math.round(values[forges.id - 1]);
      for (const { projections, products } of mixed) {
        const entries = [...(products?.values() ?? [])];
        // Every field uses this many ports and at most 2F ports are available.
        const maximum = 25 * Math.floor((2 * forgesUsed) / projections);
        for (let i = 0; i < entries.length; i++) {
          const solo = model.addVar({ type: 'binary' });
          const quotient = model.addVar({
            type: 'integer',
            lb: 0,
            ub: Math.ceil(maximum / 5),
          });
          const distance = model.addVar({ lb: 0, ub: 2 });
          const nonmultiple = model.addVar({ type: 'binary' });
          const positions: Terms = entries[i].map((variable) => [variable, 1]);
          const others: Terms = entries.flatMap((variables, index) =>
            index === i
              ? []
              : variables.map(
                  (variable) => [variable, 1] as [Variable, number],
                ),
          );
          model.addConstr({
            coeffs: [...others, [solo, maximum]],
            ub: maximum,
          });
          for (const sign of [-1, 1]) {
            model.addConstr({
              coeffs: [
                ...positions.map<[Variable, number]>(([variable]) => [
                  variable,
                  sign,
                ]),
                [quotient, -5 * sign],
                [distance, -1],
                [solo, -2],
              ],
              ub: 0,
            });
          }
          model.addConstr({
            coeffs: [
              [distance, 1],
              [nonmultiple, -2],
            ],
            ub: 0,
          });
          objective.push([nonmultiple, 2 * k + 1], [distance, 1]);
        }
      }
      return objective;
    },
  };
}
