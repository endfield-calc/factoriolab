import { Model, Variable } from 'glpk-ts';

import { EnvironmentChoice } from '~/helpers/environment-cases';
import {
  environmentDemand,
  environmentFurnace,
  environmentSplitFurnace,
} from '~/helpers/environment-runs';
import { formationLayout } from '~/helpers/formation-layout';
import { Recipe } from '~/models/data/recipe';
import { Rational } from '~/models/rational';
import { Entities } from '~/models/utils';

export const environmentTolerance = 0.000001;

export function addEnvironmentLayout(
  m: Model,
  sources: { recipe: Recipe; variable: Variable }[],
  runs: Entities<Variable>,
  overrides?: Entities<Rational>,
): { choices: EnvironmentChoice[]; integer: boolean } {
  const choices: EnvironmentChoice[] = [];
  let integer = false;
  const gasGroups = new Map<string, Map<string, Variable[]>>();
  const formationGroups = new Map<
    string,
    { projections: number; variables: Variable[] }
  >();
  for (const { recipe, variable } of sources) {
    const demand = environmentDemand(recipe);
    if (demand?.gas) {
      const group = gasGroups.get(demand.gas) ?? new Map<string, Variable[]>();
      const variables = group.get(recipe.id) ?? [];
      variables.push(variable);
      group.set(recipe.id, variables);
      gasGroups.set(demand.gas, group);
    }
    if (demand?.formation && demand.projections != null) {
      let group = formationGroups.get(demand.formation);
      if (!group) {
        group = { projections: demand.projections, variables: [] };
        formationGroups.set(demand.formation, group);
      }
      group.variables.push(variable);
    }
  }

  // Counts within the solver tolerance of a whole device are treated as that count.
  const tolerance = environmentTolerance;
  function applyWhileUsed(variables: Variable[], ids: string[]): void {
    const fixed = ids.flatMap((id) => {
      const value = overrides?.[id];
      return value?.nonzero()
        ? [
            {
              row: m.addConstr({ coeffs: [[runs[id], 1]] }),
              amount: value.toNumber(),
            },
          ]
        : [];
    });
    if (!fixed.length) return;
    const demand = m.addConstr({ coeffs: variables.map((v) => [v, 1]) });
    choices.push([
      [
        { row: demand, ub: tolerance },
        ...fixed.map(({ row }) => ({ row, ub: 0 })),
      ],
      [
        { row: demand, lb: tolerance },
        ...fixed.map(({ row, amount }) => ({ row, lb: amount, ub: amount })),
      ],
    ]);
  }
  for (const [id, recipes] of gasGroups) {
    const override = overrides?.[id];
    if (override != null) {
      applyWhileUsed([...recipes.values()].flat(), [id]);
      continue;
    }
    const installed: Variable[] = [];
    for (const [recipeId, variables] of recipes) {
      const count = m.addVar({
        lb: 0,
        type: 'integer',
        name: `environment-machines-${recipeId}`,
      });
      installed.push(count);
      integer = true;
      m.addConstr({
        coeffs: [
          [count, 1],
          ...variables.map<[Variable, number]>((variable) => [variable, -1]),
        ],
        lb: -tolerance,
        ub: 1 - tolerance,
        name: `environment-installed-${recipeId}`,
      });
    }
    // The 3×3 disperser reaches five tiles past each edge. Four 5×5 machines fit around it.
    const coeffs: [Variable, number][] = [
      [runs[id], 4],
      ...installed.map<[Variable, number]>((variable) => [variable, -1]),
    ];
    m.addConstr({
      coeffs,
      lb: -tolerance,
      ub: 4 - tolerance,
      name: `environment-gas-${id}`,
    });
  }

  const automaticSingle = overrides?.[environmentFurnace] == null;
  const automaticSplit = overrides?.[environmentSplitFurnace] == null;
  if (formationGroups.size && (automaticSingle || automaticSplit)) {
    const singles: [Variable, number][] = [[runs[environmentFurnace], 1]];
    const splits: [Variable, number][] = [[runs[environmentSplitFurnace], 1]];
    const layout = formationLayout(m, formationGroups, tolerance);
    integer = true;
    singles.push(
      ...layout.single.map<[Variable, number]>(([variable, value]) => [
        variable,
        -value,
      ]),
    );
    splits.push(
      ...layout.split.map<[Variable, number]>(([variable, value]) => [
        variable,
        -value,
      ]),
    );
    if (automaticSingle && automaticSplit) {
      m.addConstr({
        coeffs: singles,
        lb: 0,
        ub: 0,
        name: 'environment-single',
      });
      m.addConstr({
        coeffs: splits,
        lb: 0,
        ub: 0,
        name: 'environment-split',
      });
    } else {
      // A manually fixed forge can replace either one or two projections.
      const total: [Variable, number][] = [
        [runs[environmentFurnace], 1],
        [runs[environmentSplitFurnace], 2],
      ];
      const availablePairs: [Variable, number][] = [
        [runs[environmentFurnace], 1],
        [runs[environmentSplitFurnace], 1],
      ];
      for (const [variable, coefficient] of singles.slice(1)) {
        total.push([variable, coefficient]);
        availablePairs.push([variable, coefficient]);
      }
      for (const [variable, coefficient] of splits.slice(1)) {
        total.push([variable, 2 * coefficient]);
        availablePairs.push([variable, coefficient]);
      }
      m.addConstr({ coeffs: total, lb: 0, name: 'environment-total' });
      m.addConstr({
        coeffs: availablePairs,
        lb: 0,
        name: 'environment-pair-capacity',
      });
      const automatic = automaticSingle
        ? runs[environmentFurnace]
        : runs[environmentSplitFurnace];
      const zero = m.addConstr({ coeffs: [[automatic, 1]] });
      // At the minimum integer count one less device would violate a coverage bound.
      const totalFace = m.addConstr({ coeffs: total });
      const pairFace = m.addConstr({ coeffs: availablePairs });
      choices.push([
        [{ row: zero, ub: 0 }],
        [{ row: totalFace, ub: (automaticSingle ? 1 : 2) - tolerance }],
        [{ row: pairFace, ub: 1 - tolerance }],
      ]);
    }
  }
  if (formationGroups.size) {
    applyWhileUsed(
      [...formationGroups.values()].flatMap((group) => group.variables),
      [environmentFurnace, environmentSplitFurnace],
    );
  }
  return { choices, integer };
}
