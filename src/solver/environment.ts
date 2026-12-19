import { Constraint, Model, Status, Variable } from 'glpk-ts';

import { AdjustedRecipe, Recipe } from '~/data/schema/recipe';
import { Rational, rational } from '~/rational/rational';

import {
  FormationGroup,
  FormationLayout,
  formationLayout,
  formationOutputUnits,
  FormationRates,
} from './formation-layout';
import { minimumFormationForges } from './formation-packing';
import { GlpkReturnCode } from './glpk-result';
import {
  addModelRow,
  finiteNumber,
  modelDecimal,
  ModelRow,
} from './model-extension';

/** The application supplies device recipes and interprets the game's recipe metadata. */
export interface EnvironmentModelContext {
  /** The formation device available at this location, if any. */
  readonly formationRunId?: string;
  readonly runs: Readonly<Record<string, AdjustedRecipe>>;
  readonly overrides: Readonly<Record<string, Rational>>;
  readonly fieldCapacity: number;
  readonly demand: (recipe: Recipe) => EnvironmentDemand | undefined;
}

export interface EnvironmentDemand {
  readonly runId: string;
  readonly formation?: { readonly id: string; readonly projections: number };
}

/** Recover split fractions such as 1/6 + 23/6 without snapping a load just above four. */
function machineLoad(value: number, variable: Variable): Rational {
  const load = Math.max(0, value);
  const fraction = rational(load);
  // Subtraction can leave a rounding error on a fractional remainder (4 − 3.8).
  // Preserve fixed loads and the side of every integer boundary.
  const tolerance =
    variable.lb !== variable.ub && !fraction.isInteger()
      ? Number.EPSILON * Math.max(1, load)
      : 0;
  return Math.abs(fraction.toNumber() - load) <= tolerance
    ? fraction
    : modelDecimal(load);
}

/** Independently reconstruct the physical counts from solved recipe values. */
export function validateEnvironmentActivity(
  context: EnvironmentModelContext,
  sources: readonly { recipe: Recipe; variable: Variable }[],
  runs: Readonly<Record<string, Variable>>,
  valueOf: (variable: Variable) => number,
): boolean {
  const gases = new Map<string, Map<string, Rational>>();
  const formations = new Map<
    string,
    Map<string, { projections: number; amount: Rational }>
  >();
  for (const source of sources) {
    const demand = context.demand(source.recipe);
    if (!demand) continue;
    const raw = valueOf(source.variable);
    if (!Number.isFinite(raw)) return false;
    if (demand.formation && (!Number.isSafeInteger(raw) || raw < 0))
      return false;
    const value = machineLoad(raw, source.variable);
    if (demand.formation) {
      const groups =
        formations.get(demand.runId) ??
        new Map<string, { projections: number; amount: Rational }>();
      const group = groups.get(demand.formation.id) ?? {
        projections: demand.formation.projections,
        amount: rational.zero,
      };
      if (group.projections !== demand.formation.projections) return false;
      group.amount = group.amount.add(value);
      groups.set(demand.formation.id, group);
      formations.set(demand.runId, groups);
    } else {
      const groups = gases.get(demand.runId) ?? new Map<string, Rational>();
      groups.set(
        source.recipe.id,
        (groups.get(source.recipe.id) ?? rational.zero).add(value),
      );
      gases.set(demand.runId, groups);
    }
  }
  const ceiling = (value: Rational, capacity: number): number =>
    value.div(rational(capacity)).ceil().toNumber();
  const formationCount = (
    groups: Map<string, { projections: number; amount: Rational }>,
  ): number => {
    const fields = [0, 0, 0, 0];
    for (const group of groups.values()) {
      if (
        !Number.isInteger(group.projections) ||
        group.projections < 1 ||
        group.projections > 4
      )
        return NaN;
      fields[group.projections - 1] += ceiling(
        group.amount,
        context.fieldCapacity,
      );
    }
    if (!fields.every(Number.isSafeInteger)) return NaN;
    return minimumFormationForges(fields);
  };
  for (const [id, variable] of Object.entries(runs)) {
    const count = valueOf(variable);
    const override = context.overrides[id];
    const gas = gases.get(id);
    const formation = formations.get(id);
    if (gas && formation) return false;
    const usage = gas
      ? [...gas.values()].some((value) => value.nonzero())
      : formation
        ? [...formation.values()].some((group) => group.amount.nonzero())
        : false;
    let expected: number;
    if (formation && override != null) {
      const required = formationCount(formation);
      if (
        !Number.isSafeInteger(required) ||
        required > override.floor().toNumber()
      )
        return false;
    }
    if (override != null)
      expected = usage
        ? finiteNumber(override, `environment override ${id}`)
        : 0;
    else if (gas)
      expected = Math.ceil(
        [...gas.values()].reduce((sum, value) => sum + ceiling(value, 1), 0) /
          4,
      );
    else if (formation) expected = formationCount(formation);
    else expected = 0;
    if (
      !Number.isFinite(count) ||
      !Number.isFinite(expected) ||
      (override == null && !Number.isSafeInteger(expected)) ||
      (expected === 0 && count !== 0) ||
      (expected > 0 &&
        (count <= 0 ||
          Math.abs(count - expected) >
            1e-9 * Math.max(Math.abs(expected), Math.abs(count))))
    )
      return false;
  }
  return true;
}
interface Bound {
  row: Constraint | Variable;
  lb?: number;
  ub?: number;
}
export type EnvironmentChoice = Bound[][] & {
  /** Only used after the independent check rejects the relaxed solution. */
  retry?: () => Bound[];
};
export type EnvironmentOutcome = [GlpkReturnCode, Status, EnvironmentChoice?];

export function satisfiesChoice(
  choice: EnvironmentChoice,
  mip: boolean,
  relativeTolerance = 0,
): boolean {
  return choice.some((bounds) =>
    bounds.every(({ row, lb, ub }) => {
      const value = mip ? row.valueMIP : row.value;
      const tolerance = 1e-10 + relativeTolerance * Math.abs(value);
      return (
        (lb == null || value >= lb - tolerance) &&
        (ub == null || value <= ub + tolerance)
      );
    }),
  );
}
export type CostOrder = 'equal' | 'cheaper' | 'higher' | 'uncertain';
export interface EnvironmentResult<T> {
  returnCode: GlpkReturnCode;
  status: Status;
  selected?: T;
  numericalUnresolved: boolean;
  formationPreferencesComplete?: boolean;
}
/** Numeric activation threshold; GLPK's primal tolerance must be smaller. */
export const ENVIRONMENT_TOLERANCE = 1e-12;
const MANUAL_DEMAND_SCALE = 1e6;
/** Resolve the disjunctions without imposing artificial upper bounds on recipes. */
export function solveEnvironmentCases<T extends { readonly cost: number }>(
  model: Model,
  choices: EnvironmentChoice[],
  mip: boolean,
  solve: (pending?: EnvironmentChoice[]) => EnvironmentOutcome,
  capture: () => T | undefined,
  probeUnbounded?: () => [GlpkReturnCode, Status],
  layoutConflict?: () => EnvironmentChoice | undefined,
  unboundedLayouts: (() => EnvironmentChoice)[] = [],
  search?: {
    initialChoice?: EnvironmentChoice;
    /** Without a checked candidate, compare the current relaxation's lower bound. */
    compare?: (
      candidate: T | undefined,
      previous: T,
      bound?: ReadonlyMap<Variable, number>,
    ) => CostOrder;
  },
): EnvironmentResult<T> {
  const objective = model.vars.filter((variable) => variable.obj !== 0);
  const scale = Math.max(
    1,
    ...objective.map((variable) => Math.abs(variable.obj)),
  );
  const integralObjective = objective.every(
    (variable) =>
      variable.type !== 'continuous' && Number.isInteger(variable.obj),
  );
  const cutoff =
    layoutConflict && objective.length && !search?.compare
      ? model.addConstr({
          coeffs: objective.map((variable) => [variable, variable.obj / scale]),
        })
      : undefined;
  let selected: T | undefined;
  let numericalUnresolved = false;
  let failure: [GlpkReturnCode, Status] = ['ok', 'no_feasible'];
  let unresolved: [GlpkReturnCode, Status] | undefined;
  let rootBound: number | undefined;
  let rootValues: ReadonlyMap<Variable, number> | undefined;
  let first = true;
  const exactChoices: EnvironmentChoice[] = [];
  const visit = (pending: EnvironmentChoice[], exactDepth = 0): void => {
    if (selected != null && rootBound != null && selected.cost <= rootBound)
      return;
    // A validated plan at the root relaxation's cost also covers sibling
    // branches. Compare the routes before rounding the two totals.
    if (selected && rootValues && search?.compare) {
      const order = search.compare(undefined, selected, rootValues);
      if (order === 'uncertain' || order === 'higher')
        numericalUnresolved = true;
      if (order !== 'cheaper') return;
    }
    const root = first;
    first = false;
    // A bound obtained inside one alternative cannot prune its siblings.
    if (root && search?.initialChoice) {
      branch(search.initialChoice, pending, exactDepth);
      return;
    }
    // Keep the root integer bound. A child LP can choose a split, never a plan.
    const [code, status, split] = solve(root ? undefined : pending);
    if (split) {
      branch(split, pending, exactDepth);
      return;
    }
    const alternatives = pending.filter((entry) => !entry.retry);
    let choice: EnvironmentChoice | undefined;
    let nextExactDepth = exactDepth;
    if (code === 'time_limit' || code === 'stopped') {
      unresolved = [code, status];
      return;
    }
    if (code === 'ok' && status === 'optimal') {
      const cost = mip ? model.valueMIP : model.value;
      // Large fixed costs or cancelling terms can hide the route price in a floating total.
      if (root && search?.compare) {
        rootValues = new Map(
          objective.map((v) => [v, mip ? v.valueMIP : v.value]),
        );
      }
      if (!search?.compare) {
        if (root) rootBound = cost;
        if (selected != null && cost >= selected.cost) return;
      }
      choice =
        alternatives.find((entry) => !satisfiesChoice(entry, mip)) ??
        layoutConflict?.();
      // A conflict may keep adding fields without an upper bound. Stop once
      // even the relaxed layout cannot improve the checked production plan.
      if (choice && selected && search?.compare) {
        const bound = search.compare(undefined, selected);
        if (bound === 'higher' || bound === 'equal') return;
      }
      if (!choice) {
        const candidate = capture();
        if (candidate) {
          if (selected && search?.compare) {
            const order = search.compare(candidate, selected);
            if (
              order === 'uncertain' ||
              (order === 'higher' && cost < selected.cost) ||
              (order === 'cheaper' && cost >= selected.cost)
            )
              numericalUnresolved = true;
            if (order !== 'cheaper') return;
          }
          selected = candidate;
          if (cutoff) {
            const tolerance = Math.max(
              1e-7,
              Math.abs(candidate.cost) * Number.EPSILON * 16,
            );
            cutoff.ub =
              (integralObjective
                ? Math.round(candidate.cost) - 1
                : candidate.cost + tolerance) / scale;
          }
          return;
        }
        const corrections = pending.flatMap((entry) => entry.retry?.() ?? []);
        if (corrections.length) {
          // Retry once, without the callbacks. Different loads can require other
          // counts, so this restricted solve cannot certify the original optimum.
          numericalUnresolved = true;
          branch([corrections], alternatives, nextExactDepth);
          return;
        }
        choice = alternatives[0];
        if (!choice) {
          numericalUnresolved = true;
          return;
        }
      }
    } else if (
      (code === 'ok' && status === 'no_feasible') ||
      code === 'no_primal_feasible'
    ) {
      failure = [code, status];
      return;
    } else {
      choice = alternatives[0];
      if (
        !choice &&
        code === 'ok' &&
        status === 'unbounded' &&
        exactDepth < unboundedLayouts.length
      ) {
        choice = exactChoices[exactDepth] ??= unboundedLayouts[exactDepth]();
        nextExactDepth++;
      }
      if (!choice) {
        if (mip && code === 'ok' && status === 'unbounded' && probeUnbounded) {
          const feasible = probeUnbounded();
          if (feasible[0] !== 'ok' || feasible[1] !== 'optimal') {
            if (
              feasible[1] === 'no_feasible' ||
              feasible[0] === 'no_primal_feasible'
            )
              failure = feasible;
            else unresolved = feasible;
            return;
          }
        }
        unresolved = [code, status];
        return;
      }
    }
    branch(choice, pending, nextExactDepth);
  };
  const branch = (
    choice: EnvironmentChoice,
    pending: EnvironmentChoice[],
    nextExactDepth: number,
  ): void => {
    const rest = pending.filter((entry) => entry !== choice);
    for (const bounds of choice) {
      const previous = bounds.map(({ row }) => [row.lb, row.ub] as const);
      let possible = true;
      for (const { row, lb, ub } of bounds) {
        const lower = lb == null ? row.lb : Math.max(row.lb ?? -Infinity, lb);
        const upper = ub == null ? row.ub : Math.min(row.ub ?? Infinity, ub);
        if (lower != null && upper != null && lower > upper) {
          possible = false;
          break;
        }
        row.bounds = [lower, upper];
      }
      try {
        if (possible) visit(rest, nextExactDepth);
      } finally {
        bounds.forEach(({ row }, index) => {
          row.bounds = [...previous[index]];
        });
      }
      if (unresolved) return;
    }
  };
  try {
    visit(choices);
    const [returnCode, status] =
      unresolved ?? (selected ? ['ok', 'optimal'] : failure);
    return {
      returnCode,
      status,
      selected: unresolved ? undefined : selected,
      numericalUnresolved,
    };
  } finally {
    if (cutoff) cutoff.ub = undefined;
  }
}

interface FormationRun {
  groups: Map<string, FormationGroup>;
  inputs: FormationRates;
  outputs: FormationRates;
}

function installedMachines(
  variables: Variable[],
  valueOf: (variable: Variable) => number | undefined,
): number | undefined {
  let total = rational.zero;
  for (const variable of variables) {
    const value = valueOf(variable);
    if (value == null || !Number.isFinite(value)) return;
    total = total.add(machineLoad(value, variable));
  }
  const count = total.ceil().toNumber();
  return Number.isSafeInteger(count) ? count : undefined;
}

/** Add automatic layouts and manual, conditional device counts to the same material model. */
export function addEnvironmentLayout(
  model: Model,
  context: EnvironmentModelContext,
  sources: readonly { recipe: Recipe; variable: Variable }[],
  runs: Readonly<Record<string, Variable>>,
  rows: ModelRow[],
  integers: Set<Variable>,
  layouts: FormationLayout[] = [],
): EnvironmentChoice[] {
  const gas = new Map<string, Map<string, Variable[]>>();
  const formations = new Map<string, FormationRun>();
  const choices: EnvironmentChoice[] = [];
  for (const { recipe, variable } of sources) {
    const demand = context.demand(recipe);
    if (!demand) continue;
    if (!runs[demand.runId])
      throw new Error(`Missing environment run: ${demand.runId}`);
    if (demand.formation) {
      // Each array recipe counts whole occupied projection positions.
      variable.type = 'integer';
      integers.add(variable);
      const formation: FormationRun = formations.get(demand.runId) ?? {
        groups: new Map(),
        inputs: new Map(),
        outputs: new Map(),
      };
      const group = formation.groups.get(demand.formation.id) ?? {
        projections: demand.formation.projections,
        variables: [],
      };
      if (group.projections !== demand.formation.projections)
        throw new Error(`Inconsistent formation: ${demand.formation.id}`);
      group.variables.push(variable);
      formation.groups.set(demand.formation.id, group);
      const adjusted = recipe as Partial<AdjustedRecipe>;
      const netProducts: string[] = [];
      for (const [itemId, rate] of Object.entries(adjusted.output ?? {})) {
        if (rate.isZero()) continue;
        const produces = rate.gt(rational.zero);
        const side = produces ? formation.outputs : formation.inputs;
        const terms = side.get(itemId) ?? [];
        terms.push([variable, rate.abs()]);
        side.set(itemId, terms);
        if (produces) netProducts.push(itemId);
      }
      // Failed conversions return feedstock. Only a distinct net product owns these slots.
      if (netProducts.length === 1) {
        const [itemId] = netProducts;
        const products = (group.products ??= new Map<string, Variable[]>());
        const slots = products.get(itemId) ?? [];
        slots.push(variable);
        products.set(itemId, slots);
      }
      formations.set(demand.runId, formation);
    } else {
      const groups = gas.get(demand.runId) ?? new Map<string, Variable[]>();
      const group = groups.get(recipe.id) ?? [];
      group.push(variable);
      groups.set(recipe.id, group);
      gas.set(demand.runId, groups);
    }
  }
  function whenUsed(id: string, variables: Variable[], amount: Rational): void {
    if (amount.isZero()) return; // The device column is already bounded to zero.
    const demand = model.addConstr({
      name: `environment-active-${id}`,
      coeffs: variables.map((v) => [v, MANUAL_DEMAND_SCALE]),
    });
    const quantity = model.addConstr({
      name: `environment-manual-${id}`,
      coeffs: [[runs[id], 1]],
    });
    const value = finiteNumber(amount, `environment override ${id}`);
    choices.push([
      [
        { row: demand, ub: 0 },
        { row: quantity, ub: 0 },
      ],
      [
        { row: demand, lb: ENVIRONMENT_TOLERANCE * MANUAL_DEMAND_SCALE },
        { row: quantity, lb: value, ub: value },
      ],
    ]);
  }
  for (const [id, groups] of gas) {
    const override = context.overrides[id];
    if (override != null) {
      whenUsed(id, [...groups.values()].flat(), override);
      continue;
    }
    const installed: { count: Variable; variables: Variable[] }[] = [];
    for (const [recipeId, variables] of groups) {
      const count = model.addVar({
        name: `environment-installed-${recipeId}`,
        type: 'integer',
        // A fixed load gives an exact count even below GLPK's integer tolerance.
        lb: installedMachines(variables, (v) => v.lb) ?? 0,
        ub: installedMachines(variables, (v) => v.ub),
      });
      integers.add(count);
      installed.push({ count, variables });
      addModelRow(
        model,
        {
          name: `environment-installed-count-${recipeId}`,
          coeffs: [
            [count, 1],
            ...variables.map<[Variable, number]>((variable) => [variable, -1]),
          ],
          lb: 0,
          // Keep every fractional load feasible. validateEnvironmentActivity
          // checks the actual number of dispersers at the shared endpoint.
          ub: 1,
        },
        rows,
      );
    }
    addModelRow(
      model,
      {
        name: `environment-gas-${id}`,
        coeffs: [
          [runs[id], 4],
          ...installed.map<[Variable, number]>(({ count }) => [count, -1]),
        ],
        lb: 0,
        ub: 3,
      },
      rows,
    );
    if (installed.some(({ count }) => count.lb !== count.ub)) {
      const endpoint: EnvironmentChoice = [];
      endpoint.retry = (): Bound[] => {
        const bounds: Bound[] = [];
        let machines = 0;
        for (const { count: row, variables } of installed) {
          const count = installedMachines(variables, (v) => v.valueMIP);
          if (count == null) return [];
          machines += count;
          if (row.valueMIP !== count)
            bounds.push({ row, lb: count, ub: count });
        }
        return runs[id].valueMIP === Math.ceil(machines / 4) ? [] : bounds;
      };
      choices.push(endpoint);
    }
  }
  for (const [id, { groups, inputs, outputs }] of formations) {
    const override = context.overrides[id];
    const run = runs[id];
    const physical =
      override == null
        ? run
        : model.addVar({
            name: `formation-physical-${id}`,
            type: 'integer',
            lb: 0,
            ub: finiteNumber(override.floor(), `formation capacity ${id}`),
          });
    physical.type = 'integer';
    integers.add(physical);
    const auxiliaries: Variable[] = [];
    for (const [itemId, rates] of outputs) {
      if (rates.length < 2) continue;
      const units = formationOutputUnits(rates);
      if (!units) continue;
      const total = model.addVar({
        name: `formation-output-${itemId}`,
        type: 'integer',
        lb: 0,
      });
      integers.add(total);
      auxiliaries.push(total);
      addModelRow(
        model,
        {
          name: `formation-output-total-${itemId}`,
          coeffs: [...units, [total, -1]],
          lb: 0,
          ub: 0,
        },
        rows,
      );
    }
    const layout = formationLayout(
      model,
      groups,
      physical,
      rows,
      integers,
      context.fieldCapacity,
      outputs,
      auxiliaries,
      override == null,
    );
    layout.inputs = inputs;
    layouts.push(layout);
    choices.push(...layout.choices);
    if (override?.gt(rational.zero)) {
      const active = model.addVar({
        name: `formation-active-${id}`,
        type: 'binary',
        lb: 0,
        ub: 1,
      });
      integers.add(active);
      auxiliaries.push(active);
      const cap = finiteNumber(override.floor(), `formation capacity ${id}`);
      const count = finiteNumber(override, `formation override ${id}`);
      addModelRow(
        model,
        {
          name: `formation-active-min-${id}`,
          coeffs: [
            [physical, 1],
            [active, -1],
          ],
          lb: 0,
        },
        rows,
      );
      addModelRow(
        model,
        {
          name: `formation-active-cap-${id}`,
          coeffs: [
            [physical, 1],
            [active, -cap],
          ],
          ub: 0,
        },
        rows,
      );
      addModelRow(
        model,
        {
          name: `formation-active-run-${id}`,
          coeffs: [
            [run, 1],
            [active, -count],
          ],
          lb: 0,
          ub: 0,
        },
        rows,
      );
    }
  }
  return choices;
}
