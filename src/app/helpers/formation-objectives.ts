import { Constraint, Model, Variable } from 'glpk-ts';

import {
  EnvironmentChoice,
  EnvironmentResult,
  solveEnvironmentCases,
} from '~/helpers/environment-cases';
import { FormationLayout } from '~/helpers/formation-layout';
import { gcd, Rational } from '~/models/rational';
import { Entities } from '~/models/utils';

type Terms = [Variable, number][];
// Budget each packing tie-break separately after the economic optimum is available.
const layoutSearchTimeMs = 800;

/** Express rates in their common output unit so GLPK can branch on whole amounts. */
export function formationOutputUnits(
  sources: [Variable, Rational][],
): Terms | undefined {
  if (!sources.length) return [];
  const unit = sources
    .map(([, rate]) => rate)
    .reduce((a, b) => new Rational(gcd(a.p, b.p), (a.q / gcd(a.q, b.q)) * b.q));
  const terms: Terms = [];
  for (const [variable, rate] of sources) {
    const factor = rate.div(unit).p;
    // Large factors for custom rates make the relaxation poorly conditioned.
    if (factor > 1000n) return;
    terms.push([variable, Number(factor)]);
  }
  return terms;
}

interface FormationOptimization {
  model: Model;
  layout: FormationLayout;
  choices: EnvironmentChoice[];
  solve: (
    limitTime?: number,
  ) => [EnvironmentResult['returnCode'], EnvironmentResult['status']];
  outputs: Entities<[Variable, Rational][]>;
  routes: Variable[];
}

/**
 * Preserve the least-cost solution while choosing the physical arrangement
 * with a sequence of smaller, ordered objectives.
 */
export function optimizeFormation({
  model,
  layout,
  choices,
  solve,
  outputs,
  routes,
}: FormationOptimization): EnvironmentResult {
  const originalCosts = model.vars.map((variable) => variable.obj);
  const find = (limitTime?: number): EnvironmentResult => {
    const deadline =
      limitTime == null ? Infinity : performance.now() + limitTime;
    return solveEnvironmentCases(
      model,
      choices,
      true,
      () => {
        const remaining = deadline - performance.now();
        return remaining <= 0
          ? ['time_limit', 'undefined']
          : solve(
              Number.isFinite(remaining)
                ? Math.max(1, Math.ceil(remaining))
                : undefined,
            );
      },
      () => layout.conflict(),
      layout.unboundedChoice,
    );
  };
  let result = find();
  if (
    result.status !== 'optimal' ||
    result.returnCode !== 'ok' ||
    !result.values
  )
    return result;

  const initial = result.values;
  const initialValue = (variable: Variable): number =>
    initial[variable.id - 1] ?? 0;
  if (!layout.fields.some((field) => initialValue(field) > 0.5)) return result;

  const cost: Terms = model.vars.flatMap((variable, i) =>
    originalCosts[i]
      ? [[variable, originalCosts[i]] as [Variable, number]]
      : [],
  );
  const costOf = (values: number[]): number => {
    let sum = 0;
    let correction = 0;
    for (const [variable, weight] of cost) {
      const term = values[variable.id - 1] * weight - correction;
      const next = sum + term;
      correction = next - sum - term;
      sum = next;
    }
    return sum;
  };
  const originalCost = costOf(initial);
  const costMagnitude = cost.reduce(
    (total, [variable, weight]) =>
      total + Math.abs(initialValue(variable) * weight),
    0,
  );
  const costTolerance = Math.max(1, costMagnitude) * Number.EPSILON * 32;
  const costScale = Math.max(1, ...cost.map(([, weight]) => Math.abs(weight)));
  model.addConstr({
    coeffs: cost.map(([variable, weight]) => [variable, weight / costScale]),
    ub: originalCost / costScale,
  });
  const rates = Object.values(outputs).flat();
  const units = formationOutputUnits(rates);
  const production: Terms =
    units ?? rates.map(([variable, rate]) => [variable, rate.toNumber()]);

  const setObjective = (terms: Terms): void => {
    for (const variable of model.vars) variable.obj = 0;
    for (const [variable, weight] of terms) variable.obj += weight;
  };
  const minimize = (
    terms: Terms,
    integer: boolean,
    limitTime?: number,
  ): boolean => {
    if (!terms.length) return true;
    setObjective(terms);
    const next = find(limitTime);
    if (next.returnCode !== 'ok' || next.status !== 'optimal' || !next.values)
      return false;
    // GLPK permits a tolerance on rows even when the cost bound is much tighter.
    if (costOf(next.values) > originalCost + costTolerance) return false;
    result = next;
    const optimum = terms.reduce(
      (total, [variable, weight]) =>
        total + result.values![variable.id - 1] * weight,
      0,
    );
    const limit = integer ? Math.round(optimum) : optimum + 1e-9;
    model.addConstr({ coeffs: terms, ub: limit });
    return true;
  };

  const finish = (complete: boolean): EnvironmentResult => ({
    ...result,
    cost: costOf(result.values!),
    formationPreferencesComplete: complete,
  });
  if (
    !minimize([[layout.forges, 1]], true) ||
    !minimize(production, units != null)
  )
    return finish(false);
  // First find a layout on the chosen route. Then search all routes for a better one.
  const originalBounds = routes.map((variable) =>
    variable.type === 'binary'
      ? ([0, 1] as const)
      : ([variable.lb, variable.ub] as const),
  );
  const itemLocks: { row: Constraint; coeffs: Terms }[] = [];
  for (const itemRates of Object.values(outputs)) {
    const coeffs = formationOutputUnits(itemRates);
    if (coeffs?.length)
      itemLocks.push({ row: model.addConstr({ coeffs }), coeffs });
  }
  const lockRoute = (): void => {
    const selected = result.values!;
    for (const variable of routes) {
      const value = Math.round(selected[variable.id - 1]);
      variable.bounds = [value, value];
    }
    for (const { row, coeffs } of itemLocks) {
      const amount = Math.round(
        coeffs.reduce(
          (total, [variable, weight]) =>
            total + selected[variable.id - 1] * weight,
          0,
        ),
      );
      row.setBounds(amount, amount);
    }
  };
  const unlockRoute = (): void => {
    routes.forEach((variable, index) => {
      variable.bounds = [...originalBounds[index]];
    });
    itemLocks.forEach(({ row }) => row.setBounds(undefined, undefined));
  };
  for (const objective of layout.preferences()) {
    if (!objective.length) continue;
    lockRoute();
    const restricted = minimize(objective, true, layoutSearchTimeMs);
    unlockRoute();
    if (!restricted) return finish(false);
    const current = Math.round(
      objective.reduce(
        (total, [variable, weight]) =>
          total + result.values![variable.id - 1] * weight,
        0,
      ),
    );
    if (current <= 0) continue;

    const better = model.addConstr({ coeffs: objective, ub: current - 1 });
    setObjective(objective);
    const candidate = find(layoutSearchTimeMs);
    better.setBounds(undefined, undefined);
    if (
      candidate.returnCode === 'ok' &&
      candidate.status === 'optimal' &&
      candidate.values
    ) {
      if (costOf(candidate.values) > originalCost + costTolerance)
        return finish(false);
      result = candidate;
      const optimum = Math.round(
        objective.reduce(
          (total, [variable, weight]) =>
            total + candidate.values![variable.id - 1] * weight,
          0,
        ),
      );
      model.addConstr({ coeffs: objective, ub: optimum });
    } else if (
      !(candidate.returnCode === 'ok' && candidate.status === 'no_feasible') &&
      candidate.returnCode !== 'no_primal_feasible'
    ) {
      return finish(false);
    }
  }

  return finish(true);
}
