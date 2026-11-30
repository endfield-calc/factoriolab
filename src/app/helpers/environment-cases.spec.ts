import { Model } from 'glpk-ts';

import { solveEnvironmentCases } from './environment-cases';

describe('conditional environment targets', () => {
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
