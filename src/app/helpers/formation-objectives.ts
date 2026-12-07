import { Constraint, Model, Variable } from 'glpk-ts';

import {
  EnvironmentChoice,
  EnvironmentResult,
  solveEnvironmentCases,
} from '~/helpers/environment-cases';
import { FormationLayout } from '~/helpers/formation-layout';
import { gcd, Rational, rational } from '~/models/rational';
import { Entities } from '~/models/utils';

type Terms = [Variable, number][];
// Reserve time for the cheaper within-layout rearrangement after global search.
const layoutSearchTimeMs = 200;
const rearrangeTimeMs = 30;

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
    presolve?: boolean,
  ) => [EnvironmentResult['returnCode'], EnvironmentResult['status']];
  outputs: Entities<[Variable, Rational][]>;
  routes: Variable[];
}

/** Recompute continuous flows at the chosen integer point, keeping the current
 * branch active. A binding zero can otherwise come back a few ulps negative. */
function refineFormationFlows(
  model: Model,
  values: number[],
  cost: number,
): number[] | undefined {
  if (!values.every(Number.isFinite)) return;
  const integers = model.vars.filter((v) => v.type !== 'continuous');
  const bounds = integers.map((v) =>
    v.type === 'binary' ? ([0, 1] as const) : ([v.lb, v.ub] as const),
  );
  for (const [i, variable] of integers.entries()) {
    const value = values[variable.id - 1];
    const [lb, ub] = bounds[i];
    if (
      !Number.isSafeInteger(value) ||
      value < (lb ?? -Infinity) ||
      value > (ub ?? Infinity)
    )
      return;
  }
  try {
    for (const variable of integers) {
      const value = values[variable.id - 1];
      variable.bounds = [value, value];
    }
    // Check the original floating-point coefficients before GLPK rationalizes them.
    if (
      model.simplex({ msgLevel: 'off', presolve: true }) !== 'ok' ||
      model.status !== 'optimal' ||
      model.exact({ msgLevel: 'off', limitTime: 100 }) !== 'ok' ||
      model.status !== 'optimal' ||
      !Number.isFinite(model.value)
    )
      return;

    const refined = model.vars.map((v) => v.value);
    // Only accept roundoff-scale movement on the original route. Bound the
    // absolute cost movement too, so large opposing costs cannot cancel.
    const roundoff = 64 * Number.EPSILON;
    let costChange = 0;
    for (const [i, variable] of model.vars.entries()) {
      const change = Math.abs(refined[i] - values[i]);
      if (
        !Number.isFinite(change) ||
        change > roundoff * Math.max(1, Math.abs(values[i]))
      )
        return;
      costChange += change * Math.abs(variable.obj);
    }
    if (
      !integers.every((v) => refined[v.id - 1] === values[v.id - 1]) ||
      costChange > 1e-9 ||
      Math.abs(model.value - cost) > roundoff * Math.max(1, Math.abs(cost))
    )
      return;
    return refined;
  } finally {
    integers.forEach((v, i) => {
      v.bounds = [...bounds[i]];
    });
  }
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
  const originalVariables = [...model.vars];
  const originalCosts = model.vars.map((variable) => variable.obj);
  const find = (limitTime?: number, presolve = false): EnvironmentResult => {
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
              presolve,
            );
      },
      () => layout.conflict(),
      layout.unboundedChoice
        ? (): EnvironmentChoice => layout.unboundedChoice?.() ?? []
        : undefined,
      limitTime == null ? refineEconomicFlows : undefined,
    );
  };
  const respectsBounds = (values: number[]): boolean =>
    originalVariables.every((variable) => {
      const value = values[variable.id - 1];
      const lower =
        variable.type === 'binary' ? (variable.lb ?? 0) : variable.lb;
      const upper =
        variable.type === 'binary' ? (variable.ub ?? 1) : variable.ub;
      return (
        Number.isFinite(value) &&
        (lower == null || value >= lower) &&
        (upper == null || value <= upper)
      );
    });
  const refineEconomicFlows = (
    values: number[],
    cost: number,
  ): number[] | undefined => {
    if (
      respectsBounds(values) ||
      !layout.fields.some((field) => values[field.id - 1] > 0.5)
    )
      return values;
    const refined = refineFormationFlows(model, values, cost);
    return refined && respectsBounds(refined) ? refined : undefined;
  };
  let result = find();
  if (result.returnCode === 'failure') {
    const validated = find(undefined, true);
    if (
      validated.returnCode !== 'ok' &&
      validated.returnCode !== 'no_primal_feasible'
    )
      return { returnCode: validated.returnCode, status: validated.status };
    if (
      validated.returnCode !== 'ok' ||
      validated.status !== 'optimal' ||
      !validated.values ||
      !respectsBounds(validated.values)
    )
      return { returnCode: 'failure', status: 'undefined' };
    result = validated;
  }

  const initial = result.values;
  if (result.status !== 'optimal' || result.returnCode !== 'ok' || !initial)
    return result;
  const currentValues = (): number[] => {
    if (!result.values) throw new Error('Missing validated formation solution');
    return result.values;
  };
  const initialValue = (variable: Variable): number =>
    initial[variable.id - 1] ?? 0;
  if (!layout.fields.some((field) => initialValue(field) > 0.5)) return result;
  const layoutDeadline = performance.now() + layoutSearchTimeMs;
  const remainingTime = (): number =>
    Math.ceil(layoutDeadline - performance.now() - rearrangeTimeMs);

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
  const decimal = (value: number): Rational => {
    if (value === 0) return rational.zero;
    const [mantissa, exponent = '0'] = value.toString().split('e');
    const [whole, fraction = ''] = mantissa.split('.');
    const digits = BigInt(whole + fraction);
    const scale = fraction.length - Number(exponent);
    return scale >= 0
      ? new Rational(digits, 10n ** BigInt(scale))
      : new Rational(digits * 10n ** BigInt(-scale));
  };
  const decimalCosts = new Map(
    cost.map(([variable, weight]) => [variable, decimal(weight)]),
  );
  const costDifference = (
    values: number[],
    reference: number[],
  ): { delta: Rational; uncertainty: number } | undefined => {
    let delta = rational.zero;
    let uncertainty = 0;
    for (const [variable, weight] of cost) {
      const before = reference[variable.id - 1];
      const after = values[variable.id - 1];
      if (!Number.isFinite(before) || !Number.isFinite(after)) return;
      if (after === before) continue;
      const coefficient = decimalCosts.get(variable) ?? decimal(weight);
      if (variable.type !== 'continuous') {
        const change = Math.round(after) - Math.round(before);
        if (change !== 0)
          delta = delta.add(coefficient.mul(rational(BigInt(change))));
        continue;
      }
      delta = delta.add(coefficient.mul(decimal(after).sub(decimal(before))));
      uncertainty +=
        (Math.abs(after) + Math.abs(before)) *
        Math.abs(weight) *
        Number.EPSILON *
        16;
    }
    // Fixed and cancelling columns cannot mask a positive decimal cost change.
    return { delta, uncertainty };
  };
  const preservesCost = (values: number[]): boolean => {
    const difference = costDifference(values, initial);
    if (!difference || difference.delta.gt(rational.zero)) return false;
    if (difference.delta.isZero()) return true;
    return (
      difference.uncertainty === 0 ||
      difference.delta.toNumber() < -difference.uncertainty
    );
  };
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
  const rearrange = (
    selected: number[],
    extra: Terms[],
    limitTime: number,
    fixGeometry: boolean,
  ): EnvironmentResult | undefined => {
    const arrangement = layout.arrangement;
    if (!arrangement) return;
    const slots = new Set(
      arrangement.groups.flatMap((group) => group.products.flat()),
    );
    if (!slots.size) return;
    if (!fixGeometry) {
      layout.fields.forEach((field) => slots.add(field));
      slots.add(layout.forges);
      if (arrangement.pairs) slots.add(arrangement.pairs);
    }
    const fixed = originalVariables.filter((variable) => !slots.has(variable));
    const bounds = fixed.map((variable) =>
      variable.type === 'binary'
        ? ([variable.lb ?? 0, variable.ub ?? 1] as const)
        : ([variable.lb, variable.ub] as const),
    );
    const locks = [...extra];
    for (const flow of arrangement.flows.values()) {
      if (!flow.some(([variable]) => slots.has(variable))) continue;
      const terms = formationOutputUnits(flow);
      if (!terms) return;
      locks.push(terms);
    }
    const amounts = locks.map((terms) =>
      terms.reduce(
        (sum, [variable, weight]) => sum + selected[variable.id - 1] * weight,
        0,
      ),
    );
    if (!amounts.every(Number.isSafeInteger)) return;
    if (
      fixed.some((variable) => {
        const value = selected[variable.id - 1];
        return (
          (variable.lb != null && value < variable.lb) ||
          (variable.ub != null && value > variable.ub)
        );
      })
    )
      return;
    const rows = locks.map((terms, index) => {
      const amount = amounts[index];
      return {
        row: model.addConstr({ coeffs: terms, lb: amount, ub: amount }),
        terms,
        amount,
      };
    });
    try {
      fixed.forEach((variable) => {
        const value = selected[variable.id - 1];
        variable.bounds = [value, value];
      });
      const candidate = find(limitTime, true);
      if (
        candidate.returnCode !== 'ok' ||
        candidate.status !== 'optimal' ||
        !candidate.values
      )
        return;
      const values = candidate.values;
      if (!respectsBounds(values)) return;
      if (
        !fixed.every(
          (variable) => values[variable.id - 1] === selected[variable.id - 1],
        )
      )
        return;
      if (
        !rows.every(
          ({ terms, amount }) =>
            terms.reduce(
              (sum, [variable, weight]) =>
                sum + values[variable.id - 1] * weight,
              0,
            ) === amount,
        )
      )
        return;
      const difference = costDifference(values, selected);
      if (
        !difference ||
        !difference.delta.isZero() ||
        difference.uncertainty !== 0 ||
        !preservesCost(values)
      )
        return;
      return candidate;
    } finally {
      fixed.forEach((variable, index) => {
        variable.bounds = [...bounds[index]];
      });
      rows.forEach(({ row }) => {
        row.setBounds(undefined, undefined);
      });
    }
  };
  const findChecked = (
    terms: Terms,
    integer: boolean,
  ): EnvironmentResult | undefined => {
    const limitTime = remainingTime();
    if (limitTime <= 0) return;
    let candidate = find(limitTime);
    if (
      candidate.returnCode !== 'ok' ||
      candidate.status !== 'optimal' ||
      !candidate.values
    )
      return candidate;
    if (!respectsBounds(candidate.values)) {
      const remaining = remainingTime();
      if (remaining <= 0) return;
      candidate = find(remaining, true);
      if (
        candidate.returnCode !== 'ok' ||
        candidate.status !== 'optimal' ||
        !candidate.values ||
        !respectsBounds(candidate.values)
      )
        return;
    }
    if (preservesCost(candidate.values)) return candidate;
    const remaining = remainingTime();
    if (remaining <= 0) return;
    const retry = rearrange(currentValues(), [], remaining, false);
    if (!retry?.values) return;
    const objective = (values: number[]): number =>
      terms.reduce(
        (sum, [variable, weight]) => sum + values[variable.id - 1] * weight,
        0,
      );
    const relaxed = objective(candidate.values);
    const restricted = objective(retry.values);
    if (
      integer
        ? Math.round(restricted) > Math.round(relaxed)
        : restricted >
          relaxed + Math.max(1, Math.abs(relaxed)) * Number.EPSILON * 32
    )
      return;
    return retry;
  };
  const minimize = (terms: Terms, integer: boolean): boolean => {
    if (!terms.length) return true;
    setObjective(terms);
    const next = findChecked(terms, integer);
    if (
      !next ||
      next.returnCode !== 'ok' ||
      next.status !== 'optimal' ||
      !next.values
    )
      return false;
    const values = next.values;
    result = next;
    const optimum = terms.reduce(
      (total, [variable, weight]) => total + values[variable.id - 1] * weight,
      0,
    );
    const limit = integer ? Math.round(optimum) : optimum + 1e-9;
    model.addConstr({ coeffs: terms, ub: limit });
    return true;
  };

  let fiveTerms: Terms | undefined;
  const arrangeWithinLayout = (): void => {
    const arrangement = layout.arrangement;
    const selected = currentValues();
    if (!arrangement || performance.now() >= layoutDeadline) return;
    const groups = arrangement.groups.filter(
      (group) => group.products.length > 1,
    );
    const k = groups.reduce((sum, group) => sum + group.products.length, 0);
    const score = (values: number[]): number =>
      groups.reduce((total, group) => {
        const counts = group.products.map((variables) =>
          Math.round(
            variables.reduce(
              (sum, variable) => sum + values[variable.id - 1],
              0,
            ),
          ),
        );
        if (counts.filter((value) => value > 0).length < 2) return total;
        return (
          total +
          counts.reduce((sum, count) => {
            const remainder = count % 5;
            return (
              sum +
              (remainder ? 2 * k + 1 + Math.min(remainder, 5 - remainder) : 0)
            );
          }, 0)
        );
      }, 0);
    const previousScore = score(selected);
    if (previousScore === 0) return;
    const locks: Terms[] = arrangement.groups.map((group) =>
      group.variables.map((variable) => [variable, 1]),
    );
    fiveTerms ??= layout.fivePreference?.(selected) ?? [];
    if (!fiveTerms.length) return;
    model.addConstr({ coeffs: fiveTerms, ub: previousScore - 1 });
    setObjective(fiveTerms);
    const candidate = rearrange(
      selected,
      locks,
      Math.ceil(layoutDeadline - performance.now()),
      true,
    );
    if (!candidate?.values || score(candidate.values) >= previousScore) return;
    result = candidate;
  };
  const finish = (complete: boolean): EnvironmentResult => {
    if (!complete) arrangeWithinLayout();
    return {
      ...result,
      cost: costOf(currentValues()),
      formationPreferencesComplete: complete,
    };
  };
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
    const selected = currentValues();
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
    itemLocks.forEach(({ row }) => {
      row.setBounds(undefined, undefined);
    });
  };
  const optimizePreference = (objective: Terms): boolean => {
    if (!objective.length) return true;
    lockRoute();
    const restricted = minimize(objective, true);
    unlockRoute();
    if (!restricted) return false;
    const selected = currentValues();
    const current = Math.round(
      objective.reduce(
        (total, [variable, weight]) =>
          total + selected[variable.id - 1] * weight,
        0,
      ),
    );
    if (current <= 0) return true;

    const better = model.addConstr({ coeffs: objective, ub: current - 1 });
    setObjective(objective);
    const candidate = findChecked(objective, true);
    better.setBounds(undefined, undefined);
    if (!candidate) return false;
    if (
      candidate.returnCode === 'ok' &&
      candidate.status === 'optimal' &&
      candidate.values
    ) {
      const values = candidate.values;
      result = candidate;
      const optimum = Math.round(
        objective.reduce(
          (total, [variable, weight]) =>
            total + values[variable.id - 1] * weight,
          0,
        ),
      );
      model.addConstr({ coeffs: objective, ub: optimum });
    } else if (
      !(candidate.returnCode === 'ok' && candidate.status === 'no_feasible') &&
      candidate.returnCode !== 'no_primal_feasible'
    ) {
      return false;
    }
    return true;
  };
  for (const objective of layout.preferences()) {
    if (!optimizePreference(objective)) return finish(false);
  }

  // Evaluate the verified layout first; build the last MIP only when needed.
  fiveTerms = layout.fivePreference?.(currentValues()) ?? [];
  if (!optimizePreference(fiveTerms)) return finish(false);

  return finish(true);
}
