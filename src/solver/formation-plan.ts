import { Constraint, type MIP, Model, Status, Variable } from 'glpk-ts';

import { rational } from '~/rational/rational';

import {
  CostOrder,
  EnvironmentChoice,
  EnvironmentOutcome,
  EnvironmentResult,
  solveEnvironmentCases,
} from './environment';
import { FormationLayout, formationOutputUnits } from './formation-layout';
import { GlpkReturnCode } from './glpk-result';
import { modelDecimal, ModelRow } from './model-extension';

type Terms = [Variable, number][];
interface Checked {
  readonly cost: number;
  readonly values: ReadonlyMap<Variable, number>;
}
type Outcome = [GlpkReturnCode, Status];

// All optional preferences share one budget after the economic search.
const LAYOUT_SEARCH_TIME = 200;
const ROW_REARRANGEMENT_TIME = 30;
// Distinguish economically different routes even when a large fixed cost dominates.
export const FORMATION_COST_TOLERANCE = 1e-18;

/** Branch on shared limits before choosing how to split a product across tiers. */
export function formationBranching(
  layouts: FormationLayout[],
  limited: ReadonlySet<Variable>,
  environment: ReadonlySet<Variable>,
  runs: Variable[],
): MIP.Options | undefined {
  if (!layouts.some((layout) => layout.initialChoice)) return;
  const machines = [...limited].filter(
    (variable) => !environment.has(variable),
  );
  if (!machines.length) return;
  const columns = [
    ...machines,
    ...layouts.flatMap((layout) => layout.auxiliaries),
    ...runs.filter((variable) => environment.has(variable)),
  ].map((variable) => variable.id);
  return {
    preprocessing: 'none',
    callback: (tree): void => {
      if (tree.reason !== 'branch') return;
      const id = columns.find((column) => tree.canBranch(column));
      if (id != null) tree.branchUpon(id, 'general');
    },
  };
}

/** On mixed 5×5 fields, prefer whole rows per product, then the nearest row boundary. */
function productRowPreference(
  model: Model,
  layouts: FormationLayout[],
  count: (variable: Variable) => number,
  integers: Set<Variable>,
  row: (terms: Terms, lower?: number, upper?: number) => Constraint,
):
  | {
      terms: Terms;
      score: number;
      scoreOf: (count: (v: Variable) => number) => number;
    }
  | undefined {
  const groups = layouts.flatMap((layout) => layout.productGroups ?? []);
  // One additional off-row product outweighs every possible distance tie-break.
  const weight =
    1 + 2 * groups.reduce((n, group) => n + group.products.length, 0);
  function scoreOf(positions: (v: Variable) => number): number {
    let score = 0;
    for (const { products } of groups) {
      const used = products
        .map((slots) => slots.reduce((n, slot) => n + positions(slot), 0))
        .filter((n) => n > 0);
      if (used.length < 2) continue;
      for (const n of used) {
        const remainder = n % 5;
        if (remainder) score += weight + Math.min(remainder, 5 - remainder);
      }
    }
    return score;
  }
  const score = scoreOf(count);
  if (!score) return;

  // Either total fields have been locked globally or each tier is fixed locally.
  const fields = layouts.reduce(
    (n, layout) =>
      n + layout.fields.reduce((sum, field) => sum + count(field), 0),
    0,
  );
  const terms: Terms = [];
  for (const { capacity, products } of groups) {
    const limit = capacity * fields;
    for (const slots of products) {
      const alone = model.addVar({ type: 'binary', lb: 0, ub: 1 });
      const offRow = model.addVar({ type: 'binary', lb: 0, ub: 1 });
      const rows = model.addVar({ type: 'integer', lb: 0 });
      const distance = model.addVar({ type: 'integer', lb: 0, ub: 2 });
      for (const variable of [alone, offRow, rows, distance])
        integers.add(variable);
      const others: Terms = products
        .filter((other) => other !== slots)
        .flatMap((other) => other.map((v): [Variable, number] => [v, 1]));
      row([...others, [alone, limit]], undefined, limit);
      // |slots - 5 × rows| is at most two for the nearest full row.
      // A product occupying this tier alone may leave its last row unfinished.
      const difference: Terms = slots.map((v) => [v, 1]);
      difference.push([rows, -5]);
      row([...difference, [distance, -1], [alone, -2]], undefined, 0);
      row([...difference, [distance, 1], [alone, 2]], 0);
      row(
        [
          [distance, 1],
          [offRow, -2],
        ],
        undefined,
        0,
      );
      terms.push([offRow, weight], [distance, 1]);
    }
  }
  return { terms, score, scoreOf };
}

/**
 * Optimize all owners together while keeping each owner's projection fields separate.
 * The capture callback remains responsible for the ordinary model's numeric checks.
 */
export function solveFormationPlan<T extends Checked>(
  model: Model,
  layouts: FormationLayout[],
  choices: EnvironmentChoice[],
  solve: (
    limitTime?: number,
    preferMachines?: boolean,
    pending?: EnvironmentChoice[],
  ) => EnvironmentOutcome,
  capture: (limitTime?: number, fixedRoute?: boolean) => T | undefined,
  probe: (limitTime?: number) => Outcome,
  integers: Set<Variable>,
): EnvironmentResult<T> {
  const originalCosts = new Map(
    model.vars.map((variable) => [variable, variable.obj]),
  );
  const dynamic: { row: Constraint; coeffs: Terms }[] = [];
  const row = (coeffs: Terms, lb?: number, ub?: number): Constraint => {
    const entry = model.addConstr({ coeffs, lb, ub });
    dynamic.push({ row: entry, coeffs });
    return entry;
  };
  const value = (
    values: ReadonlyMap<Variable, number>,
    variable: Variable,
  ): number => {
    const number = values.get(variable);
    if (number == null || !Number.isFinite(number))
      throw new Error('Missing formation solution value');
    return number;
  };
  const validRows = (values: ReadonlyMap<Variable, number>): boolean => {
    const rows = [
      ...dynamic,
      ...layouts.flatMap((layout) =>
        layout.dynamicRows.map((entry: ModelRow) => ({
          row: undefined,
          coeffs: entry.coeffs as Terms,
          lower: entry.lower,
          upper: entry.upper,
        })),
      ),
    ];
    for (const entry of rows) {
      let amount = 0;
      let magnitude = 0;
      let exact = true;
      for (const [variable, weight] of entry.coeffs) {
        const current = value(values, variable);
        amount += current * weight;
        magnitude += Math.abs(current * weight);
        exact &&=
          integers.has(variable) &&
          Number.isInteger(weight) &&
          Number.isSafeInteger(current);
      }
      const lower =
        entry.row?.lb ?? ('lower' in entry ? entry.lower : undefined);
      const upper =
        entry.row?.ub ?? ('upper' in entry ? entry.upper : undefined);
      const tolerance = exact ? 0 : 1e-8 * (1 + magnitude);
      if (
        (lower != null && amount < lower - tolerance) ||
        (upper != null && amount > upper + tolerance)
      )
        return false;
    }
    return true;
  };
  const find = (
    deadline = Infinity,
    observe?: (candidate: T) => void,
    phase?: 'forges' | 'rows',
  ): EnvironmentResult<T> => {
    return solveEnvironmentCases(
      model,
      choices,
      true,
      (pending) => {
        const remaining = deadline - performance.now();
        return remaining <= 0
          ? ['time_limit', 'undefined']
          : solve(
              Number.isFinite(remaining)
                ? Math.max(1, Math.ceil(remaining))
                : undefined,
              phase === 'forges',
              pending,
            );
      },
      () => {
        const remaining = deadline - performance.now();
        if (remaining <= 0) return undefined;
        const candidate = capture(
          Number.isFinite(remaining)
            ? Math.max(1, Math.ceil(remaining))
            : undefined,
          phase === 'rows',
        );
        if (!candidate || !validRows(candidate.values)) return undefined;
        observe?.(candidate);
        return candidate;
      },
      () => {
        const remaining = deadline - performance.now();
        return remaining <= 0
          ? ['time_limit', 'undefined']
          : probe(
              Number.isFinite(remaining)
                ? Math.max(1, Math.ceil(remaining))
                : undefined,
            );
      },
      () =>
        layouts
          .map((layout) => layout.conflict())
          .find((conflict) => conflict != null),
      layouts.map((layout) => () => layout.unboundedChoice(integers)),
      {
        initialChoice:
          layouts.length === 1 ? layouts[0].initialChoice : undefined,
        compare:
          deadline === Infinity &&
          layouts.some((layout) => layout.initialChoice)
            ? (a, b, bound): CostOrder =>
                compareCost(
                  a?.values ??
                    bound ??
                    new Map(cost.map(([v]) => [v, v.valueMIP])),
                  b.values,
                )
            : undefined,
      },
    );
  };

  const cost: Terms = [...originalCosts].filter(
    ([, coefficient]) => coefficient !== 0,
  );
  const costOf = (values: ReadonlyMap<Variable, number>): number => {
    // Neumaier summation keeps small route charges when large bills cancel.
    let sum = 0;
    let correction = 0;
    for (const [variable, weight] of cost) {
      const term = value(values, variable) * weight;
      const next = sum + term;
      correction +=
        Math.abs(sum) >= Math.abs(term) ? sum - next + term : term - next + sum;
      sum = next;
    }
    return sum + correction;
  };
  const exactCost = cost.map(([variable, weight]) => ({
    variable,
    weight,
    coefficient: modelDecimal(weight),
  }));
  let economicUnresolved = false;
  const compareCost = (
    values: ReadonlyMap<Variable, number>,
    reference: ReadonlyMap<Variable, number>,
  ): CostOrder => {
    let difference = rational.zero;
    let uncertainty = 0;
    for (const term of exactCost) {
      const current = value(values, term.variable);
      const initialValue = value(reference, term.variable);
      if (current === initialValue) continue;
      difference = difference.add(
        term.coefficient.mul(
          modelDecimal(current).sub(modelDecimal(initialValue)),
        ),
      );
      if (!integers.has(term.variable))
        uncertainty +=
          Math.abs(term.weight) *
          Number.EPSILON *
          (Math.abs(current) + Math.abs(initialValue)) *
          8;
    }
    if (difference.isZero()) return 'equal';
    if (difference.abs().lte(modelDecimal(uncertainty))) return 'uncertain';
    return difference.lt(rational.zero) ? 'cheaper' : 'higher';
  };

  let result = find();
  if (
    result.returnCode !== 'ok' ||
    result.status !== 'optimal' ||
    !result.selected
  )
    return result;
  const initial = result.selected;
  const selectedResult = (): T => {
    if (!result.selected) throw new Error('Missing checked formation solution');
    return result.selected;
  };
  const originalNumericalUnresolved = result.numericalUnresolved;
  const originalCost = costOf(initial.values);
  if (
    !layouts.some((layout) =>
      layout.fields.some((field) => value(initial.values, field) > 0.5),
    )
  )
    return { ...result, selected: { ...initial, cost: originalCost } };

  const layoutDeadline = performance.now() + LAYOUT_SEARCH_TIME;
  const globalDeadline = layoutDeadline - ROW_REARRANGEMENT_TIME;
  let cheaper: T | undefined;
  const observe = (candidate: T): void => {
    if (
      compareCost(candidate.values, cheaper?.values ?? initial.values) ===
      'cheaper'
    ) {
      cheaper = candidate;
      economicUnresolved = true;
    }
  };
  const costScale = Math.max(1, ...cost.map(([, weight]) => Math.abs(weight)));
  row(
    cost.map(([variable, weight]) => [variable, weight / costScale]),
    undefined,
    originalCost / costScale,
  );

  const forges: Terms = layouts.map((layout) => [layout.forges, 1]);
  const rates = layouts.flatMap((layout) =>
    [...layout.outputs.values()].flat(),
  );
  const units = formationOutputUnits(rates);
  const production: Terms =
    units ?? rates.map(([variable, rate]) => [variable, rate.toNumber()]);
  const setObjective = (terms: Terms): void => {
    for (const variable of model.vars) variable.obj = 0;
    for (const [variable, weight] of terms) variable.obj += weight;
  };
  const minimize = (terms: Terms, integer: boolean): boolean => {
    if (!terms.length) return true;
    if (performance.now() >= globalDeadline) return false;
    setObjective(terms);
    const next = find(
      globalDeadline,
      observe,
      terms === forges ? 'forges' : undefined,
    );
    if (economicUnresolved) return false;
    if (next.returnCode !== 'ok' || next.status !== 'optimal' || !next.selected)
      return false;
    const comparison = compareCost(next.selected.values, initial.values);
    if (next.numericalUnresolved) return false;
    if (comparison !== 'equal') return false;
    const selected = next.selected;
    result = next;
    const optimum = terms.reduce(
      (sum, [variable, weight]) =>
        sum + value(selected.values, variable) * weight,
      0,
    );
    row(terms, undefined, integer ? Math.round(optimum) : optimum + 1e-9);
    return true;
  };
  const arrangeWithinLayout = (selected: T): T => {
    if (performance.now() >= layoutDeadline) return selected;
    const groups = layouts.flatMap((layout) => layout.productGroups ?? []);
    const slots = new Set(groups.flatMap((group) => group.products.flat()));
    const count = (v: Variable): number => value(selected.values, v);
    const rates: Terms[] = [];
    for (const layout of layouts) {
      for (const flow of [
        ...layout.outputs.values(),
        ...(layout.inputs?.values() ?? []),
      ]) {
        if (!flow.some(([v]) => slots.has(v))) continue;
        const units = formationOutputUnits(flow);
        if (!units) return selected;
        rates.push(units);
      }
    }
    const preference = productRowPreference(
      model,
      layouts,
      count,
      integers,
      row,
    );
    if (!preference) return selected;

    // A global tie-break may stop on numerical uncertainty. Rearranging the
    // same slots is still safe with the factory, per-tier counts and outputs fixed.
    const fixed = [...originalCosts.keys()].filter((v) => !slots.has(v));
    if (
      fixed.some(
        (v) => count(v) < (v.lb ?? -Infinity) || count(v) > (v.ub ?? Infinity),
      )
    )
      return selected;
    const bounds = fixed.map((v) =>
      v.type === 'binary'
        ? ([v.lb ?? 0, v.ub ?? 1] as const)
        : ([v.lb, v.ub] as const),
    );
    for (const group of groups)
      rates.push(group.products.flat().map((v) => [v, 1]));
    for (const terms of rates) {
      const total = terms.reduce((sum, [v, w]) => sum + count(v) * w, 0);
      if (!Number.isSafeInteger(total)) return selected;
      row(terms, total, total);
    }
    row(preference.terms, undefined, preference.score - 1);
    setObjective(preference.terms);
    try {
      fixed.forEach((v) => {
        v.bounds = [count(v), count(v)];
      });
      const candidate = find(layoutDeadline, undefined, 'rows').selected;
      if (
        candidate &&
        fixed.every((v) => value(candidate.values, v) === count(v)) &&
        preference.scoreOf((v) => value(candidate.values, v)) <
          preference.score &&
        compareCost(candidate.values, selected.values) === 'equal'
      )
        return candidate;
      return selected;
    } finally {
      fixed.forEach((v, i) => {
        v.bounds = [...bounds[i]];
      });
    }
  };
  const finish = (complete: boolean): EnvironmentResult<T> => {
    const reference = cheaper ?? selectedResult();
    const selected = complete ? reference : arrangeWithinLayout(reference);
    return {
      ...result,
      selected: { ...selected, cost: costOf(selected.values) },
      numericalUnresolved:
        result.numericalUnresolved ||
        originalNumericalUnresolved ||
        economicUnresolved,
      formationPreferencesComplete:
        complete && !originalNumericalUnresolved && !economicUnresolved,
    };
  };

  try {
    // The checked economic plan bounds the total without fixing any owner's share.
    const count = forges.reduce((n, [v]) => n + value(initial.values, v), 0);
    if (
      !originalNumericalUnresolved &&
      layouts.some((layout) => layout.initialChoice) &&
      Number.isSafeInteger(count)
    )
      row(forges, undefined, count);
    if (!minimize(forges, true) || !minimize(production, units != null))
      return finish(false);

    const arrays = new Set(
      layouts.flatMap((layout) => [
        ...layout.sources,
        ...layout.fields,
        ...layout.auxiliaries,
        layout.forges,
      ]),
    );
    const routes = [...integers].filter(
      (variable) => !arrays.has(variable) && originalCosts.has(variable),
    );
    const originalBounds = routes.map((variable) =>
      variable.type === 'binary'
        ? ([0, 1] as const)
        : ([variable.lb, variable.ub] as const),
    );
    const itemLocks: { row: Constraint; coeffs: Terms }[] = [];
    for (const layout of layouts) {
      for (const rates of layout.outputs.values()) {
        const coeffs = formationOutputUnits(rates);
        if (coeffs?.length) itemLocks.push({ row: row(coeffs), coeffs });
      }
    }
    const lockRoute = (): void => {
      const selected = selectedResult().values;
      routes.forEach((variable) => {
        const fixed = Math.round(value(selected, variable));
        variable.bounds = [fixed, fixed];
      });
      for (const lock of itemLocks) {
        const fixed = Math.round(
          lock.coeffs.reduce(
            (sum, [variable, weight]) =>
              sum + value(selected, variable) * weight,
            0,
          ),
        );
        lock.row.setBounds(fixed, fixed);
      }
    };
    const unlockRoute = (): void => {
      routes.forEach((variable, index) => {
        variable.bounds = [...originalBounds[index]];
      });
      itemLocks.forEach((lock) => {
        lock.row.setBounds(undefined, undefined);
      });
    };

    function* preferences(): Generator<Terms> {
      const geometry = layouts.map((layout) => layout.preferences(integers));
      const stages = Math.max(0, ...geometry.map((entry) => entry.length));
      for (let index = 0; index < stages; index++)
        yield geometry.flatMap((entry) => entry[index] ?? []);
      const selected = selectedResult().values;
      yield productRowPreference(
        model,
        layouts,
        (v) => Math.round(value(selected, v)),
        integers,
        row,
      )?.terms ?? [];
    }
    for (const objective of preferences()) {
      if (!objective.length) continue;
      lockRoute();
      let restricted: boolean;
      try {
        restricted = minimize(objective, true);
      } finally {
        unlockRoute();
      }
      if (!restricted) return finish(false);
      const selected = selectedResult();
      const current = Math.round(
        objective.reduce(
          (sum, [variable, weight]) =>
            sum + value(selected.values, variable) * weight,
          0,
        ),
      );
      if (current <= 0) continue;

      const better = row(objective, undefined, current - 1);
      setObjective(objective);
      const candidate = find(globalDeadline, observe);
      better.setBounds(undefined, undefined);
      if (economicUnresolved) return finish(false);
      if (candidate.numericalUnresolved) return finish(false);
      if (
        candidate.returnCode === 'ok' &&
        candidate.status === 'optimal' &&
        candidate.selected
      ) {
        const comparison = compareCost(
          candidate.selected.values,
          initial.values,
        );
        if (comparison !== 'equal') return finish(false);
        const selected = candidate.selected;
        result = candidate;
        const optimum = Math.round(
          objective.reduce(
            (sum, [variable, weight]) =>
              sum + value(selected.values, variable) * weight,
            0,
          ),
        );
        row(objective, undefined, optimum);
      } else if (
        !(
          candidate.returnCode === 'ok' && candidate.status === 'no_feasible'
        ) &&
        candidate.returnCode !== 'no_primal_feasible'
      )
        return finish(false);
    }
    return finish(true);
  } finally {
    for (const variable of model.vars)
      variable.obj = originalCosts.get(variable) ?? 0;
  }
}
