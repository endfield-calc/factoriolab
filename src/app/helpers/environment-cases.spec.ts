import { Model } from 'glpk-ts';

import { solveEnvironmentCases } from './environment-cases';

describe('conditional environment targets', () => {
  for (const otherCost of [1, 2]) {
    it(`checks a sibling costing ${String(otherCost)} after an unverified point costing 1`, () => {
      const model = new Model({ sense: 'min' });
      const x = model.addVar({ type: 'integer', lb: -2, ub: 1 });
      const cost = model.addVar({ lb: 0, obj: 1 });
      const row = model.addConstr({ coeffs: [[x, 1]] });
      for (const sign of [-1, 1]) {
        model.addConstr({
          coeffs: [
            [cost, 1],
            [x, sign],
          ],
          lb: 0,
        });
      }
      const result = solveEnvironmentCases(
        model,
        [[[{ row, lb: 1 }], [{ row, ub: -otherCost }]]],
        true,
        () => [
          model.intopt({ msgLevel: 'off', presolve: true }),
          model.statusMIP,
        ],
        () => undefined,
        undefined,
        (values) => (values[x.id - 1] === 1 ? undefined : values),
      );
      if (otherCost === 1) {
        expect(result.status).toBe('optimal');
        expect(result.values?.[x.id - 1]).toBe(-1);
      } else {
        expect(result.returnCode).toBe('failure');
        expect(result.values).toBeUndefined();
      }
    });
  }

  it('keeps the cheapest feasible branch even when a later branch is more expensive', () => {
    const model = new Model({ sense: 'min' });
    const gas = model.addVar({ lb: 0, obj: 1 });
    const row = model.addConstr({ coeffs: [[gas, 1]] });
    const result = solveEnvironmentCases(
      model,
      [[[{ row, lb: 4 }], [{ row, lb: 2 }], [{ row, lb: 5 }]]],
      false,
      () => [model.simplex({ msgLevel: 'off' }), model.status],
    );
    expect(result.status).toBe('optimal');
    expect(result.values?.[gas.id - 1]).toBe(2);
    expect(result.cost).toBe(2);
  });

  it('resolves bounds even if the unconstrained production objective is unbounded', () => {
    const model = new Model({ sense: 'min' });
    const gas = model.addVar({ lb: 0, obj: -1 });
    const row = model.addConstr({ coeffs: [[gas, 1]] });
    const result = solveEnvironmentCases(
      model,
      [[[{ row, ub: 2 }], [{ row, ub: 4 }]]],
      false,
      () => [model.simplex({ msgLevel: 'off' }), model.status],
    );
    expect(result.status).toBe('optimal');
    expect(result.values?.[gas.id - 1]).toBe(4);
  });
});
