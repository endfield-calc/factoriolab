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
    const value = modelDecimal(Math.max(0, raw));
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
  row: Constraint;
  lb?: number;
  ub?: number;
}
export type EnvironmentChoice = Bound[][];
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
/** Preserve the validated integer-boundary tolerance of the compact layout. */
export const LAYOUT_BOUNDARY_TOLERANCE = 1e-6;

/** Resolve the disjunctions without imposing artificial upper bounds on recipes. */
export function solveEnvironmentCases<T extends { readonly cost: number }>(
  model: Model,
  choices: EnvironmentChoice[],
  mip: boolean,
  solve: () => [GlpkReturnCode, Status],
  capture: () => T | undefined,
  probeUnbounded?: () => [GlpkReturnCode, Status],
  layoutConflict?: () => EnvironmentChoice | undefined,
  unboundedLayouts: (() => EnvironmentChoice)[] = [],
  search?: {
    initialChoice?: EnvironmentChoice;
    /** Without a checked candidate, compare the current relaxation's lower bound. */
    compare?: (candidate: T | undefined, previous: T) => CostOrder;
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
  let first = true;
  const exactChoices: EnvironmentChoice[] = [];
  const satisfies = (bound: Bound): boolean => {
    const value = mip ? bound.row.valueMIP : bound.row.value;
    return (
      (bound.lb == null || value >= bound.lb - 1e-10) &&
      (bound.ub == null || value <= bound.ub + 1e-10)
    );
  };
  const visit = (pending: EnvironmentChoice[], exactDepth = 0): void => {
    if (selected != null && rootBound != null && selected.cost <= rootBound)
      return;
    const root = first;
    first = false;
    // A bound obtained inside one alternative cannot prune its siblings.
    if (root && search?.initialChoice) {
      branch(search.initialChoice, pending, exactDepth);
      return;
    }
    const [code, status] = solve();
    let choice: EnvironmentChoice | undefined;
    let nextExactDepth = exactDepth;
    if (code === 'time_limit' || code === 'stopped') {
      unresolved = [code, status];
      return;
    }
    if (code === 'ok' && status === 'optimal') {
      const cost = mip ? model.valueMIP : model.value;
      // Large fixed costs or cancelling terms can hide the route price in a floating total.
      if (!search?.compare) {
        if (root) rootBound = cost;
        if (selected != null && cost >= selected.cost) return;
      }
      choice =
        pending.find(
          (alternatives) =>
            !alternatives.some((bounds) => bounds.every(satisfies)),
        ) ?? layoutConflict?.();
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
        choice = pending[0];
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
      choice = pending[0];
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
        row.setBounds(lower, upper);
      }
      if (possible) visit(rest, nextExactDepth);
      bounds.forEach(({ row }, index) => {
        row.setBounds(...previous[index]);
      });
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
    const installed: Variable[] = [];
    for (const [recipeId, variables] of groups) {
      const count = model.addVar({
        name: `environment-installed-${recipeId}`,
        type: 'integer',
        lb: 0,
      });
      integers.add(count);
      installed.push(count);
      addModelRow(
        model,
        {
          name: `environment-installed-count-${recipeId}`,
          coeffs: [
            [count, 1],
            ...variables.map<[Variable, number]>((variable) => [variable, -1]),
          ],
          lb: 0,
          ub: 1 - LAYOUT_BOUNDARY_TOLERANCE,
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
          ...installed.map<[Variable, number]>((variable) => [variable, -1]),
        ],
        lb: 0,
        ub: 3,
      },
      rows,
    );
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
