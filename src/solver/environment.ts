import { Constraint, Model, Status, Variable } from 'glpk-ts';

import { AdjustedRecipe, Recipe } from '~/data/schema/recipe';
import { Rational, rational } from '~/rational/rational';

import { GlpkReturnCode } from './glpk-result';
import {
  addModelRow,
  finiteNumber,
  modelDecimal,
  ModelRow,
} from './model-extension';

/** The application supplies device recipes and interprets the game's recipe metadata. */
export interface EnvironmentModelContext {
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
    const fields = new Map<number, number>();
    for (const group of groups.values())
      fields.set(
        group.projections,
        (fields.get(group.projections) ?? 0) +
          ceiling(group.amount, context.fieldCapacity),
      );
    let count = 0;
    let ends = 0;
    let multiEnds = 0;
    const blockCount = (depth: number, length: number): number => {
      let shared = 0;
      let previous = 0;
      for (let i = 1; i < length; i++) {
        previous = Math.min(2, depth - previous);
        shared += previous;
      }
      return depth * length - shared;
    };
    for (const [depth, total] of fields) {
      const full = Math.floor(total / 4);
      const remainder = total % 4;
      count += full * blockCount(depth, 4) + blockCount(depth, remainder);
      if (remainder === 1 || (remainder === 3 && depth <= 2)) {
        ends++;
        if (depth >= 2) multiEnds++;
      }
    }
    return count - Math.floor(ends / 2) - Math.floor(multiEnds / 2);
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
): {
  returnCode: GlpkReturnCode;
  status: Status;
  selected?: T;
  numericalUnresolved: boolean;
} {
  let selected: T | undefined;
  let numericalUnresolved = false;
  let failure: [GlpkReturnCode, Status] = ['ok', 'no_feasible'];
  let unresolved: [GlpkReturnCode, Status] | undefined;
  const satisfies = (bound: Bound): boolean => {
    const value = mip ? bound.row.valueMIP : bound.row.value;
    return (
      (bound.lb == null || value >= bound.lb - 1e-10) &&
      (bound.ub == null || value <= bound.ub + 1e-10)
    );
  };
  const visit = (pending: EnvironmentChoice[]): void => {
    const [code, status] = solve();
    let choice: EnvironmentChoice | undefined;
    if (code === 'ok' && status === 'optimal') {
      const cost = mip ? model.valueMIP : model.value;
      if (selected != null && cost >= selected.cost) return;
      choice = pending.find(
        (alternatives) =>
          !alternatives.some((bounds) => bounds.every(satisfies)),
      );
      if (!choice) {
        const candidate = capture();
        if (candidate) {
          selected = candidate;
          return;
        }
        choice = pending[0];
        if (!choice) {
          numericalUnresolved = true;
          return;
        }
      }
    } else if (status === 'no_feasible' || code === 'no_primal_feasible') {
      failure = [code, status];
      return;
    } else {
      choice = pending[0];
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
    const rest = pending.filter((entry) => entry !== choice);
    for (const bounds of choice) {
      for (const bound of bounds) bound.row.setBounds(bound.lb, bound.ub);
      visit(rest);
      for (const bound of bounds) bound.row.setBounds(undefined, undefined);
      if (unresolved) return;
    }
  };
  visit(choices);
  const [returnCode, status] =
    unresolved ?? (selected ? ['ok', 'optimal'] : failure);
  return {
    returnCode,
    status,
    selected: unresolved ? undefined : selected,
    numericalUnresolved,
  };
}

type Terms = [Variable, number][];
interface FormationGroup {
  projections: number;
  variables: Variable[];
}

/** Compact diagonal rows of at most four 5×5 fields, as in the previous calculator. */
function formationLayout(
  model: Model,
  groups: Map<string, FormationGroup>,
  rows: ModelRow[],
  integers: Set<Variable>,
  fieldCapacity: number,
): Terms {
  const fieldsByDepth = new Map<number, Terms>();
  let serial = 0;
  const integer = (name: string, binary = false): Variable => {
    const variable = model.addVar({
      name,
      type: binary ? 'binary' : 'integer',
      lb: 0,
    });
    integers.add(variable);
    return variable;
  };
  for (const [id, group] of groups) {
    const field = integer(`environment-field-${id}`);
    addModelRow(
      model,
      {
        name: `environment-field-count-${id}`,
        coeffs: [
          [field, fieldCapacity],
          ...group.variables.map<[Variable, number]>((v) => [v, -1]),
        ],
        lb: 0,
        ub: fieldCapacity - LAYOUT_BOUNDARY_TOLERANCE,
      },
      rows,
    );
    const fields = fieldsByDepth.get(group.projections) ?? [];
    fields.push([field, 1]);
    fieldsByDepth.set(group.projections, fields);
  }
  const forges: Terms = [];
  const ends: Terms = [];
  const multiEnds: Terms = [];
  for (const [depth, fields] of fieldsByDepth) {
    const count: Terms = [...fields];
    const remainder: Terms = [];
    for (const length of [1, 2, 3, 4]) {
      const block = integer(`environment-block-${depth}-${length}`, length < 4);
      count.push([block, -length]);
      if (length < 4) remainder.push([block, 1]);
      let shared = 0;
      let previous = 0;
      for (let i = 1; i < length; i++) {
        previous = Math.min(2, depth - previous);
        shared += previous;
      }
      forges.push([block, depth * length - shared]);
      if (length === 1 || (length === 3 && depth <= 2)) {
        ends.push([block, 1]);
        if (depth >= 2) multiEnds.push([block, 1]);
      }
    }
    addModelRow(
      model,
      { name: `environment-block-count-${depth}`, coeffs: count, lb: 0, ub: 0 },
      rows,
    );
    addModelRow(
      model,
      {
        name: `environment-block-remainder-${depth}`,
        coeffs: remainder,
        ub: 1,
      },
      rows,
    );
  }
  function shareEnds(terms: Terms): void {
    const pair = integer(`environment-pairs-${serial++}`);
    addModelRow(
      model,
      {
        name: `environment-pair-count-${serial}`,
        coeffs: [...terms, [pair, -2]],
        lb: 0,
        ub: 1,
      },
      rows,
    );
    forges.push([pair, -1]);
  }
  if (fieldsByDepth.size > 1) shareEnds(ends);
  if ([...fieldsByDepth.keys()].filter((depth) => depth >= 2).length > 1)
    shareEnds(multiEnds);
  return forges;
}

/** Add automatic layouts and manual, conditional device counts to the same material model. */
export function addEnvironmentLayout(
  model: Model,
  context: EnvironmentModelContext,
  sources: readonly { recipe: Recipe; variable: Variable }[],
  runs: Readonly<Record<string, Variable>>,
  rows: ModelRow[],
  integers: Set<Variable>,
): EnvironmentChoice[] {
  const gas = new Map<string, Map<string, Variable[]>>();
  const formations = new Map<string, Map<string, FormationGroup>>();
  const choices: EnvironmentChoice[] = [];
  for (const { recipe, variable } of sources) {
    const demand = context.demand(recipe);
    if (!demand) continue;
    if (!runs[demand.runId])
      throw new Error(`Missing environment run: ${demand.runId}`);
    if (demand.formation) {
      const groups =
        formations.get(demand.runId) ?? new Map<string, FormationGroup>();
      const group = groups.get(demand.formation.id) ?? {
        projections: demand.formation.projections,
        variables: [],
      };
      if (group.projections !== demand.formation.projections)
        throw new Error(`Inconsistent formation: ${demand.formation.id}`);
      group.variables.push(variable);
      groups.set(demand.formation.id, group);
      formations.set(demand.runId, groups);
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
  for (const [id, groups] of formations) {
    const override = context.overrides[id];
    if (override != null) {
      whenUsed(
        id,
        [...groups.values()].flatMap((group) => group.variables),
        override,
      );
      continue;
    }
    const layout = formationLayout(
      model,
      groups,
      rows,
      integers,
      context.fieldCapacity,
    );
    addModelRow(
      model,
      {
        name: `environment-forges-${id}`,
        coeffs: [...layout, [runs[id], -1]],
        lb: 0,
        ub: 0,
      },
      rows,
    );
  }
  return choices;
}
