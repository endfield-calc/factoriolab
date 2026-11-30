import { Constraint, MIP, Model, Simplex, Status } from 'glpk-ts';

interface EnvironmentBound {
  row: Constraint;
  lb?: number;
  ub?: number;
}

/** One of these sets of linear bounds must hold. Each choice owns its rows. */
export type EnvironmentChoice = EnvironmentBound[][];
type Outcome = [Simplex.ReturnCode | MIP.ReturnCode, Status];
interface Result {
  returnCode: Outcome[0];
  status: Status;
  cost?: number;
  values?: number[];
}

/** Resolve conditional manual targets without imposing an upper limit on production. */
export function solveEnvironmentCases(
  model: Model,
  choices: EnvironmentChoice[],
  integer: boolean,
  solve: () => Outcome,
): Result {
  let best: Result | undefined;
  let failure: Result = { returnCode: 'ok', status: 'no_feasible' };
  let unresolved: Result | undefined;

  function satisfies({ row, lb, ub }: EnvironmentBound): boolean {
    const value = integer ? row.valueMIP : row.value;
    const epsilon = 1e-8;
    return (
      (lb == null || value >= lb - epsilon) &&
      (ub == null || value <= ub + epsilon)
    );
  }

  function visit(pending: EnvironmentChoice[]): void {
    const [returnCode, status] = solve();
    let choice: EnvironmentChoice | undefined;
    if (returnCode === 'ok' && status === 'optimal') {
      const cost = integer ? model.valueMIP : model.value;
      if (best?.cost != null && cost >= best.cost) return;
      // The relaxed optimum already proves optimality if it meets every choice.
      choice = pending.find(
        (alternatives) =>
          !alternatives.some((bounds) => bounds.every(satisfies)),
      );
      if (!choice) {
        best = {
          returnCode,
          status,
          cost,
          values: model.vars.map((v) => (integer ? v.valueMIP : v.value)),
        };
        return;
      }
    } else if (
      status === 'no_feasible' ||
      returnCode === 'no_primal_feasible'
    ) {
      failure = { returnCode, status };
      return;
    } else {
      // A free choice may leave the relaxation unbounded even when its branches are bounded.
      choice = pending[0];
      if (!choice) {
        unresolved = { returnCode, status };
        return;
      }
    }
    const rest = pending.filter((entry) => entry !== choice);
    for (const bounds of choice) {
      for (const { row, lb, ub } of bounds) row.setBounds(lb, ub);
      visit(rest);
      for (const { row } of bounds) row.setBounds(undefined, undefined);
      if (unresolved) return;
    }
  }

  visit(choices);
  return unresolved ?? best ?? failure;
}
