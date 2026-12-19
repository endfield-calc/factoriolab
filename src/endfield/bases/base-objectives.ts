import { Model, Variable } from 'glpk-ts';

import { Rational, rational } from '~/rational/rational';
import { addModelRow, finiteNumber, ModelRow } from '~/solver/model-extension';
import { ObjectiveState } from '~/state/objectives/objective';
import { ObjectiveType } from '~/state/objectives/objective-type';
import { ObjectiveUnit } from '~/state/objectives/objective-unit';
import { MaximizeType } from '~/state/settings/maximize-type';

import { isBaseRecipeAvailable } from './base-availability';
import type { BasePlanBase, BasePlanRegion } from './base-solver';

export interface BaseOrders {
  machines: ObjectiveState[];
  itemLimits: Map<string, Rational>;
  machineLimits: Map<string, Rational>;
  maximize: Map<string, Rational>;
}

/** Item outputs are already combined in targets. Machine rows keep their IDs for the result. */
export function baseOrders(
  base: BasePlanBase,
  region: BasePlanRegion,
): BaseOrders | undefined {
  const machines: ObjectiveState[] = [];
  const itemLimits = new Map<string, Rational>();
  const machineLimits = new Map<string, Rational>();
  const maximize = new Map<string, Rational>();
  for (const row of base.objectives ?? []) {
    const { unit, type, targetId: id, value } = row;
    const machine = unit === ObjectiveUnit.Machines;
    if (
      value.lt(rational.zero) ||
      type === ObjectiveType.Input ||
      (machine
        ? !isBaseRecipeAvailable(region, id)
        : unit !== ObjectiveUnit.Items || !region.data.itemRecord[id])
    )
      return;
    if (type === ObjectiveType.Limit) {
      const limits = machine ? machineLimits : itemLimits;
      const previous = limits.get(id);
      if (!previous || previous.gt(value)) limits.set(id, value);
    } else if (value.nonzero()) {
      if (machine) machines.push(row);
      else if (type === ObjectiveType.Maximize)
        maximize.set(id, (maximize.get(id) ?? rational.zero).add(value));
    }
  }
  return { machines, itemLimits, machineLimits, maximize };
}

/** Match draft weighting across all bases: normalize item weights together, keep machine weights. */
export function baseMaximization(
  model: Model,
  rows: ModelRow[],
  orders: BaseOrders[],
  settings: BasePlanRegion['settings'],
): {
  add: (variable: Variable, weight: Rational, machine: boolean) => void;
  readonly active: boolean;
  readonly preciseRatio: boolean;
} {
  let itemWeight = rational.zero;
  for (const order of orders)
    for (const weight of order.maximize.values())
      itemWeight = itemWeight.add(weight);

  let ratio: Variable | undefined;
  const reward = settings.costs.maximize;
  const add = (variable: Variable, value: Rational, machine: boolean): void => {
    state.active = true;
    const weight = machine ? value : value.div(itemWeight);
    if (settings.maximizeType === MaximizeType.Weight) {
      const cost = finiteNumber(weight.mul(reward), 'maximize weight');
      if (!machine) {
        variable.obj = cost;
        return;
      }
      const score = model.addVar({ lb: 0, obj: cost });
      addModelRow(
        model,
        {
          name: 'weight:' + variable.name,
          coeffs: [
            [variable, 1],
            [score, -1],
          ],
          lb: 0,
        },
        rows,
      );
      return;
    }
    // Very uneven ratios can stall floating simplex or lose an entire objective.
    const coefficient = finiteNumber(weight, 'ratio weight');
    if (coefficient < 1e-7 || coefficient > 1e7) state.preciseRatio = true;
    ratio ??= model.addVar({ name: 'joint-ratio', lb: 0 });
    ratio.obj += finiteNumber(weight.mul(reward), 'maximize ratio');
    // Integer devices may need to round up. Retain the output of every actual machine.
    addModelRow(
      model,
      {
        name: 'ratio:' + variable.name,
        coeffs: [
          [variable, 1],
          [ratio, -coefficient],
        ],
        lb: 0,
        ...(machine ? {} : { ub: 0 }),
      },
      rows,
    );
  };
  const state = { add, active: false, preciseRatio: false };
  return state;
}
