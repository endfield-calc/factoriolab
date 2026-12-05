import { Constraint, MIP, Model, Simplex, Status } from 'glpk-ts';

interface EnvironmentBound {
  row: Constraint;
  lb?: number;
  ub?: number;
}

/** At least one of these sets of linear bounds must hold. */
export type EnvironmentChoice = EnvironmentBound[][];
type Outcome = [Simplex.ReturnCode | MIP.ReturnCode, Status];
export interface EnvironmentResult {
  returnCode: Outcome[0];
  status: Status;
  cost?: number;
  values?: number[];
  formationPreferencesComplete?: boolean;
}

/** Resolve conditional manual targets without imposing an upper limit on production. */
export function solveEnvironmentCases(
  model: Model,
  choices: EnvironmentChoice[],
  integer: boolean,
  solve: () => Outcome,
  layoutConflict?: () => EnvironmentChoice | undefined,
  unboundedLayout?: () => EnvironmentChoice,
): EnvironmentResult {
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
    layoutConflict && objective.length
      ? model.addConstr({
          coeffs: objective.map((variable) => [variable, variable.obj / scale]),
        })
      : undefined;
  let best: EnvironmentResult | undefined;
  let failure: EnvironmentResult = { returnCode: 'ok', status: 'no_feasible' };
  let unresolved: EnvironmentResult | undefined;
  let rootBound: number | undefined;
  let first = true;
  let exactLayouts: EnvironmentChoice | undefined;

  function satisfies({ row, lb, ub }: EnvironmentBound): boolean {
    const value = integer ? row.valueMIP : row.value;
    const epsilon = 1e-8;
    return (
      (lb == null || value >= lb - epsilon) &&
      (ub == null || value <= ub + epsilon)
    );
  }

  function visit(pending: EnvironmentChoice[], exactLayout = false): void {
    if (best?.cost != null && rootBound != null && best.cost <= rootBound)
      return;
    const root = first;
    first = false;
    const [returnCode, status] = solve();
    let choice: EnvironmentChoice | undefined;
    if (returnCode === 'ok' && status === 'optimal') {
      const cost = integer ? model.valueMIP : model.value;
      if (root) rootBound = cost;
      if (best?.cost != null && cost >= best.cost) return;
      // The relaxed optimum already proves optimality if it meets every choice.
      choice =
        pending.find(
          (alternatives) =>
            !alternatives.some((bounds) => bounds.every(satisfies)),
        ) ?? layoutConflict?.();
      if (!choice) {
        if (cutoff) {
          const tolerance = Math.max(
            1e-7,
            Math.abs(cost) * Number.EPSILON * 16,
          );
          cutoff.ub =
            (integralObjective ? Math.round(cost) - 1 : cost + tolerance) /
            scale;
        }
        best = {
          returnCode,
          status,
          cost,
          values: model.vars.map((v) => (integer ? v.valueMIP : v.value)),
        };
        return;
      }
    } else if (
      (returnCode === 'ok' && status === 'no_feasible') ||
      returnCode === 'no_primal_feasible'
    ) {
      failure = { returnCode, status };
      return;
    } else {
      // Check the physical regions on an unbounded ray, which has no finite layout to inspect.
      choice = pending[0];
      if (
        !choice &&
        !exactLayout &&
        returnCode === 'ok' &&
        status === 'unbounded' &&
        unboundedLayout
      )
        choice = exactLayouts ??= unboundedLayout();
      if (!choice) {
        unresolved = { returnCode, status };
        return;
      }
    }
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
      if (possible) visit(rest, exactLayout || choice === exactLayouts);
      bounds.forEach(({ row }, i) => row.setBounds(...previous[i]));
      if (unresolved) return;
    }
  }

  try {
    visit(choices);
    return unresolved ?? best ?? failure;
  } finally {
    if (cutoff) cutoff.ub = undefined;
  }
}
