import { loadModule, Model } from 'glpk-ts';

import { parseRecipe } from '~/data/schema/recipe';
import { Rational, rational } from '~/rational/rational';

import {
  addEnvironmentLayout,
  EnvironmentModelContext,
  solveEnvironmentCases,
  validateEnvironmentActivity,
} from './environment';
import { FormationLayout } from './formation-layout';
import { solveFormationPlan } from './formation-plan';
import { ModelRow, validateModelSolution } from './model-extension';

describe('environment device layout', () => {
  beforeAll(async () => {
    await loadModule(
      typeof window === 'undefined'
        ? 'node_modules/glpk-wasm/dist/glpk.all.wasm'
        : 'glpk.all.wasm',
    );
  });

  function solve(
    entries: { id: string; amount: number; depth?: number; group?: string }[],
    override?: Rational,
    runObjective = 1,
  ): number {
    const model = new Model({ sense: 'min' });
    const runId = 'run';
    const rows: ModelRow[] = [];
    const integers = new Set<import('glpk-ts').Variable>();
    const layouts: FormationLayout[] = [];
    const run = model.addVar({
      name: runId,
      type: override == null ? 'integer' : 'continuous',
      lb: 0,
      ub: override?.toNumber(),
      obj: runObjective,
    });
    if (override == null) integers.add(run);
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const context: EnvironmentModelContext = {
      runs: {},
      overrides: override == null ? {} : { [runId]: override },
      fieldCapacity: 25,
      demand: (recipe) => {
        const entry = byId.get(recipe.id)!;
        return entry.depth == null
          ? { runId }
          : {
              runId,
              formation: {
                id: entry.group ?? entry.id,
                projections: entry.depth,
              },
            };
      },
    };
    const sources = entries.map((entry) => ({
      recipe: parseRecipe({
        id: entry.id,
        name: entry.id,
        time: 1,
        in: {},
        out: {},
      }),
      variable: model.addVar({
        name: entry.id,
        lb: entry.amount,
        ub: entry.amount,
      }),
    }));
    const choices = addEnvironmentLayout(
      model,
      context,
      sources,
      { [runId]: run },
      rows,
      integers,
      layouts,
    );
    const mip = integers.size > 0;
    const solveModel = (): [
      import('./glpk-result').GlpkReturnCode,
      import('glpk-ts').Status,
    ] => {
      let code: import('./glpk-result').GlpkReturnCode = model.simplex({
        msgLevel: 'off',
        tolPrimal: 1e-9,
      });
      let status = model.status;
      if (code === 'ok' && status === 'optimal' && mip) {
        code = model.intopt({ msgLevel: 'off', tolInt: 1e-9 });
        status = model.statusMIP;
      }
      return [code, status];
    };
    if (layouts.length) {
      const result = solveFormationPlan(
        model,
        layouts,
        choices,
        solveModel,
        () =>
          validateModelSolution(
            model,
            [...rows, ...layouts.flatMap((l) => l.dynamicRows)],
            integers,
            [],
            mip,
          ),
        () => ['ok', 'optimal'],
        integers,
      );
      return result.selected?.values.get(run) ?? NaN;
    }
    if (choices.length) {
      const result = solveEnvironmentCases(
        model,
        choices,
        mip,
        solveModel,
        () => ({
          cost: mip ? model.valueMIP : model.value,
          value: mip ? run.valueMIP : run.value,
        }),
      );
      expect(result.status).toBe('optimal');
      return result.selected!.value;
    }
    const result = solveModel();
    expect(result).toEqual(['ok', 'optimal']);
    return mip ? run.valueMIP : run.value;
  }

  it('matches compact split forge layouts for one to four fields', () => {
    const expected = [
      [1, 1, 2, 2],
      [2, 2, 4, 4],
      [3, 4, 6, 7],
      [4, 6, 8, 10],
    ];
    expected.forEach((counts, depth) => {
      counts.forEach((count, index) => {
        expect(
          solve([{ id: 'a', amount: 25 * (index + 1), depth: depth + 1 }]),
        ).toBeCloseTo(count, 7);
      });
    });
  });

  it('combines equal formations but keeps different formations and supports cross-depth ends', () => {
    expect(
      solve([
        { id: 'a', amount: 15, depth: 3, group: 'same' },
        { id: 'b', amount: 10, depth: 3, group: 'same' },
      ]),
    ).toBe(3);
    expect(
      solve([
        { id: 'a', amount: 25, depth: 3 },
        { id: 'b', amount: 25, depth: 3 },
      ]),
    ).toBe(4);
    expect(
      solve([
        { id: 'a', amount: 25, depth: 1 },
        { id: 'b', amount: 25, depth: 2 },
      ]),
    ).toBe(2);
    expect(
      solve([
        { id: 'a', amount: 25, depth: 2 },
        { id: 'b', amount: 25, depth: 3 },
      ]),
    ).toBe(3);
    expect(solve([{ id: 'a', amount: 51, depth: 4 }])).toBe(8);
    expect(solve([{ id: 'a', amount: 26, depth: 4 }])).toBe(6);
  });

  it('rounds each gas recipe before grouping four machines per disperser', () => {
    expect(solve([{ id: 'a', amount: 4 }])).toBe(1);
    expect(solve([{ id: 'a', amount: 4.01 }])).toBe(2);
    expect(
      solve([
        { id: 'a', amount: 2.1 },
        { id: 'b', amount: 1.1 },
      ]),
    ).toBe(2);
  });

  it('does not treat a 1e-6 machine requirement as zero', () => {
    expect(solve([{ id: 'a', amount: 0.000001 }])).toBe(1);
    expect(solve([{ id: 'a', amount: 1, depth: 4 }])).toBe(4);
    expect(solve([{ id: 'a', amount: 0.000001 }], rational(3, 2))).toBeCloseTo(
      1.5,
      7,
    );
    expect(solve([{ id: 'a', amount: 1, depth: 4 }], rational(3, 2))).toBeNaN();
  });

  it('does not create a field at zero or an extra field on an exact boundary when gas consumption is rewarded', () => {
    expect(solve([{ id: 'a', amount: 0, depth: 4 }], undefined, -1)).toBe(0);
    expect(solve([{ id: 'a', amount: 25, depth: 4 }], undefined, -1)).toBe(4);
    expect(solve([{ id: 'a', amount: 26, depth: 4 }], undefined, -1)).toBe(6);
  });

  it('uses manual zero and fractional values only while a recipe is active', () => {
    expect(solve([{ id: 'a', amount: 12, depth: 4 }], rational.zero)).toBeNaN();
    expect(
      solve([{ id: 'a', amount: 12, depth: 4 }], rational(3, 2)),
    ).toBeNaN();
    expect(
      solve([{ id: 'a', amount: 12, depth: 1 }], rational(3, 2)),
    ).toBeCloseTo(1.5, 7);
    expect(solve([{ id: 'a', amount: 0, depth: 4 }], rational(3, 2))).toBe(0);
    expect(solve([{ id: 'a', amount: 0 }], rational(3, 2))).toBe(0);
  });

  it('retains a manual override for a 1e-9 requirement and stays dormant at zero even with a reward', () => {
    expect(solve([{ id: 'a', amount: 1e-9 }], rational(3, 2))).toBeCloseTo(
      1.5,
      7,
    );
    expect(solve([{ id: 'a', amount: 0 }], rational(3, 2), -1)).toBe(0);
    expect(solve([{ id: 'a', amount: 0, depth: 4 }], rational(3, 2), -1)).toBe(
      0,
    );
  });

  it('independently checks device counts from the actual formation and gas sources', () => {
    const model = new Model();
    const source = (
      id: string,
    ): {
      recipe: import('~/data/schema/recipe').Recipe;
      variable: import('glpk-ts').Variable;
    } => ({
      recipe: parseRecipe({ id, name: id, time: 1, in: {}, out: {} }),
      variable: model.addVar(),
    });
    const a = source('a');
    const b = source('b');
    const run = model.addVar();
    const context: EnvironmentModelContext = {
      runs: {},
      overrides: {},
      fieldCapacity: 25,
      demand: () => ({
        runId: 'run',
        formation: { id: 'same', projections: 3 },
      }),
    };
    const values = new Map([
      [a.variable, 15],
      [b.variable, 10],
      [run, 3],
    ]);
    const valueOf = (variable: import('glpk-ts').Variable): number =>
      values.get(variable) ?? 0;
    expect(validateEnvironmentActivity(context, [a, b], { run }, valueOf)).toBe(
      true,
    );
    values.set(run, 4);
    expect(validateEnvironmentActivity(context, [a, b], { run }, valueOf)).toBe(
      false,
    );
    values.set(a.variable, 2.1);
    values.set(b.variable, 1.1);
    values.set(run, 2);
    const gas = {
      ...context,
      demand: (): import('./environment').EnvironmentDemand => ({
        runId: 'run',
      }),
    };
    expect(validateEnvironmentActivity(gas, [a, b], { run }, valueOf)).toBe(
      true,
    );
    values.set(run, 1);
    expect(validateEnvironmentActivity(gas, [a, b], { run }, valueOf)).toBe(
      false,
    );
    values.set(a.variable, 4.0000001);
    values.set(b.variable, 0);
    expect(validateEnvironmentActivity(gas, [a, b], { run }, valueOf)).toBe(
      false,
    );
    values.set(run, 2);
    expect(validateEnvironmentActivity(gas, [a, b], { run }, valueOf)).toBe(
      true,
    );
    values.set(a.variable, 1e-13);
    values.set(run, 0);
    expect(validateEnvironmentActivity(gas, [a, b], { run }, valueOf)).toBe(
      false,
    );
    values.set(run, 1);
    expect(validateEnvironmentActivity(gas, [a, b], { run }, valueOf)).toBe(
      true,
    );
    const c = source('c');
    values.set(a.variable, 23);
    values.set(b.variable, 1);
    values.set(c.variable, 1);
    values.set(run, 3);
    expect(
      validateEnvironmentActivity(context, [a, b, c], { run }, valueOf),
    ).toBe(true);
    expect(
      validateEnvironmentActivity(context, [c, b, a], { run }, valueOf),
    ).toBe(true);
    values.set(a.variable, 25.000000001);
    values.set(b.variable, 0);
    values.set(c.variable, 0);
    expect(
      validateEnvironmentActivity(context, [a, b, c], { run }, valueOf),
    ).toBe(false);
    values.set(run, 4);
    expect(
      validateEnvironmentActivity(context, [a, b, c], { run }, valueOf),
    ).toBe(false);
    values.set(a.variable, 26);
    expect(
      validateEnvironmentActivity(context, [a, b, c], { run }, valueOf),
    ).toBe(true);
  });

  it('explores other conditional branches when a candidate fails numerical validation', () => {
    const model = new Model({ sense: 'min' });
    const variable = model.addVar({ lb: 0, ub: 1, obj: 1 });
    const row = model.addConstr({ coeffs: [[variable, 1]] });
    const result = solveEnvironmentCases(
      model,
      [[[{ row, ub: 0 }], [{ row, lb: 1 }]]],
      false,
      () => [model.simplex({ msgLevel: 'off' }), model.status],
      () =>
        variable.value < 0.5
          ? undefined
          : { cost: model.value, value: variable.value },
    );
    expect(result.status).toBe('optimal');
    expect(result.selected?.value).toBe(1);
    expect(result.numericalUnresolved).toBe(true);
  });
});
