import { Model, Variable } from 'glpk-ts';

import { EnvironmentChoice } from '~/helpers/environment-cases';
import {
  environmentDemand,
  environmentSplitFurnace,
} from '~/helpers/environment-runs';
import { FormationLayout, formationLayout } from '~/helpers/formation-layout';
import { Recipe } from '~/models/data/recipe';
import { Rational, rational } from '~/models/rational';
import { Entities } from '~/models/utils';

export const environmentTolerance = 0.000001;

export function addEnvironmentLayout(
  m: Model,
  sources: { recipe: Recipe; variable: Variable }[],
  runs: Entities<Variable>,
  overrides?: Entities<Rational>,
): {
  choices: EnvironmentChoice[];
  integer: boolean;
  formation?: FormationLayout;
} {
  const choices: EnvironmentChoice[] = [];
  let integer = false;
  const gasGroups = new Map<string, Map<string, Variable[]>>();
  const formationGroups = new Map<
    string,
    {
      projections: number;
      variables: Variable[];
      products: Map<string, Variable[]>;
    }
  >();
  const formationFlows = new Map<string, [Variable, Rational][]>();
  for (const { recipe, variable } of sources) {
    const demand = environmentDemand(recipe);
    if (!demand) continue;
    if (demand.formation) {
      const { id, projections } = demand.formation;
      const group = formationGroups.get(id) ?? {
        projections,
        variables: [],
        products: new Map<string, Variable[]>(),
      };
      group.variables.push(variable);
      // Returned inputs are not products; a recipe is attributable only when
      // it has a single net positive output.
      const products = Object.entries(recipe.out).filter(([item, amount]) =>
        amount.gt(recipe.in[item] ?? rational.zero),
      );
      if (products.length === 1) {
        const item = products[0][0];
        const variables = group.products.get(item) ?? [];
        variables.push(variable);
        group.products.set(item, variables);
      }
      for (const item of new Set([
        ...Object.keys(recipe.in),
        ...Object.keys(recipe.out),
      ])) {
        const net = (recipe.out[item] ?? rational.zero)
          .sub(recipe.in[item] ?? rational.zero)
          .div(recipe.time);
        if (net.isZero()) continue;
        const positive = net.gt(rational.zero);
        const key = `${positive ? 'out' : 'in'}:${item}`;
        const flow = formationFlows.get(key) ?? [];
        flow.push([variable, positive ? net : net.inverse()]);
        formationFlows.set(key, flow);
      }
      formationGroups.set(id, group);
    } else {
      const group =
        gasGroups.get(demand.runId) ?? new Map<string, Variable[]>();
      const variables = group.get(recipe.id) ?? [];
      variables.push(variable);
      group.set(recipe.id, variables);
      gasGroups.set(demand.runId, group);
    }
  }

  // Counts within the solver tolerance of a whole device are treated as that count.
  const tolerance = environmentTolerance;
  function applyWhileUsed(
    variables: Variable[],
    run: Variable,
    amount: Rational,
  ): void {
    if (amount.isZero()) return; // The run variable is already bounded to zero.
    const demand = m.addConstr({ coeffs: variables.map((v) => [v, 1]) });
    const quantity = m.addConstr({ coeffs: [[run, 1]] });
    choices.push([
      [
        { row: demand, ub: tolerance },
        { row: quantity, ub: 0 },
      ],
      [
        { row: demand, lb: tolerance },
        { row: quantity, lb: amount.toNumber(), ub: amount.toNumber() },
      ],
    ]);
  }
  for (const [id, recipes] of gasGroups) {
    const override = overrides?.[id];
    if (override != null) {
      applyWhileUsed([...recipes.values()].flat(), runs[id], override);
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

  let formation: FormationLayout | undefined;
  if (formationGroups.size) {
    const forge = runs[environmentSplitFurnace];
    const override = overrides?.[environmentSplitFurnace];
    const installed =
      override == null
        ? forge
        : m.addVar({
            type: 'integer',
            lb: 0,
            ub: override.floor().toNumber(),
            name: 'formation-forges',
          });
    formation = formationLayout(m, formationGroups, installed, formationFlows);
    choices.push(...formation.choices);
    integer = true;
    if (override?.gt(rational.zero)) {
      // The manual count limits physical capacity and sets the gas bill while in use.
      const active = m.addVar({ type: 'binary' });
      m.addConstr({
        coeffs: [
          [installed, 1],
          [active, -1],
        ],
        lb: 0,
      });
      m.addConstr({
        coeffs: [
          [installed, 1],
          [active, -override.floor().toNumber()],
        ],
        ub: 0,
      });
      m.addConstr({
        coeffs: [
          [forge, 1],
          [active, -override.toNumber()],
        ],
        lb: 0,
        ub: 0,
      });
    }
  }
  return { choices, integer, formation };
}
