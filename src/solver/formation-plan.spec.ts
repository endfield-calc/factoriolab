import { loadModule, Model, Variable } from 'glpk-ts';

import {
  AdjustedRecipe,
  finalizeRecipe,
  parseRecipe,
} from '~/data/schema/recipe';
import { rational } from '~/rational/rational';

import {
  addEnvironmentLayout,
  EnvironmentChoice,
  EnvironmentModelContext,
  solveEnvironmentCases,
} from './environment';
import { FormationLayout, formationLayout } from './formation-layout';
import { FORMATION_COST_TOLERANCE, solveFormationPlan } from './formation-plan';
import {
  addModelRow,
  ModelRow,
  validateModelSolution,
} from './model-extension';

describe('formation layout objectives', () => {
  beforeAll(async () => {
    await loadModule(
      typeof window === 'undefined'
        ? 'node_modules/glpk-wasm/dist/glpk.all.wasm'
        : 'glpk.all.wasm',
    );
  });

  function solve(
    model: Model,
    limitTime?: number,
  ): [import('./glpk-result').GlpkReturnCode, import('glpk-ts').Status] {
    const code = model.simplex({ msgLevel: 'off', limitTime });
    if (code !== 'ok' || model.status !== 'optimal')
      return [code, model.status];
    const mip = model.intopt({
      msgLevel: 'off',
      tolInt: 1e-9,
      tolObj: FORMATION_COST_TOLERANCE,
      limitTime,
    });
    return [mip, model.statusMIP];
  }

  for (const scenario of [
    'tiers',
    'bases',
    'nearest',
    'cost',
    'single',
    'rearrange',
    'budget',
  ]) {
    it(`prefers complete product rows: ${scenario}`, () => {
      const bases = scenario === 'bases';
      const near = scenario === 'nearest';
      const single = scenario === 'single';
      const retry = scenario === 'rearrange';
      const timed = scenario === 'budget';
      let elapsed = 0;
      const limits: (number | undefined)[] = [];
      if (timed) spyOn(performance, 'now').and.callFake(() => elapsed);
      const initial = near
        ? [0, 2, 8, 7, 3]
        : single
          ? [8, 2, 0, 10, 0]
          : [1, 2, 7, 6, 4];
      const expected =
        single || scenario === 'cost'
          ? initial
          : near
            ? [2, 2, 6, 6, 4]
            : [3, 2, 5, 5, 5];
      const model = new Model({ sense: 'min' });
      const noise = model.addVar({ lb: 1, ub: 2, obj: retry ? 1 : 0 });
      if (retry) {
        // Even a fixed basic column can drift when the product rows are shuffled.
        spyOnProperty(noise, 'valueMIP', 'get').and.callFake(() =>
          noise.lb === noise.ub ? 1 + 1e-15 : 1,
        );
      }
      const rows: ModelRow[] = [];
      const integers = new Set<Variable>();
      const layouts: FormationLayout[] = [];
      const choices: EnvironmentChoice[] = [];
      const sources = ['a', 'a', 'b', 'a', 'b'].map((item, index) => {
        const high = index > 2;
        const owner = bases && high ? 1 : 0;
        const recipe: AdjustedRecipe = {
          ...parseRecipe({
            // The ordinary and fixed columns share the same underlying recipe.
            id: String(index === 1 ? 0 : index),
            name: String(index),
            time: 1,
            in: { [item]: 1, returned: 2, input: 3 },
            out: { [item]: high ? 3 : 2, returned: 1 },
          }),
          effects: {} as AdjustedRecipe['effects'],
          produces: new Set(),
          output: {},
        };
        finalizeRecipe(recipe);
        const variable = model.addVar({
          name: `position-${index}`,
          lb: 0,
          ub: 30,
          obj: scenario === 'cost' && index === 0 ? 1 : 0,
        });
        if (index === 1) variable.bounds = [2, 2];
        if (single && item === 'b') variable.ub = 0;
        if (near && index === 0) variable.bounds = [0, 2];
        return { recipe, variable, owner, high };
      });
      for (const owner of new Set(sources.map((source) => source.owner))) {
        const run = model.addVar({ lb: 0 });
        const context: EnvironmentModelContext = {
          runs: {},
          overrides: {},
          fieldCapacity: 25,
          demand: (recipe) => {
            const high = sources.find(
              (source) =>
                source.recipe.id === recipe.id && source.owner === owner,
            )!.high;
            return {
              runId: 'run',
              formation: {
                id: high && !bases ? 'tier-2' : 'tier-1',
                projections: high && !bases ? 2 : 1,
              },
            };
          },
        };
        choices.push(
          ...addEnvironmentLayout(
            model,
            context,
            sources.filter((source) => source.owner === owner),
            { run },
            rows,
            integers,
            layouts,
          ),
        );
      }
      const [a, fixed, b, highA, highB] = sources.map(
        (source) => source.variable,
      );
      const eq = (
        vars: Variable[],
        amount: number,
        weights = vars.map(() => 1),
      ): void => {
        addModelRow(
          model,
          {
            name: 'test-equality',
            coeffs: vars.map((v, i) => [v, weights[i]]),
            lb: amount,
            ub: amount,
          },
          rows,
        );
      };
      eq([a, fixed, b], 10);
      eq([highA, highB], 10);
      eq([a, fixed, highA], single ? 30 : near ? 16 : 15, [1, 1, 2]);
      let calls = 0;
      let captures = 0;
      let first: number[] | undefined;
      const result = solveFormationPlan(
        model,
        layouts,
        choices,
        (limit) => {
          if (timed) {
            limits.push(limit);
            // Economic work precedes the shared budget. Two layout passes exhaust it.
            elapsed += limit == null ? 1000 : 110;
          }
          if (++calls !== 1) return solve(model, limit);
          const bounds = sources.map(
            ({ variable }) => [variable.lb, variable.ub] as const,
          );
          sources.forEach(
            ({ variable }, i) => (variable.bounds = [initial[i], initial[i]]),
          );
          try {
            return solve(model, limit);
          } finally {
            sources.forEach(
              ({ variable }, i) => (variable.bounds = [...bounds[i]]),
            );
          }
        },
        (_, fixedRoute) => {
          const checked = validateModelSolution(
            model,
            [...rows, ...layouts.flatMap((l) => l.dynamicRows)],
            integers,
            [],
            true,
            fixedRoute,
          );
          first ??= sources.map(
            ({ variable }) => checked.values.get(variable)!,
          );
          // Simulate numerical noise during the first global preference solve.
          if (retry && ++captures === 2) {
            const values = new Map(checked.values);
            values.set(noise, 1 + 1e-15);
            return { ...checked, values };
          }
          return checked;
        },
        () => ['ok', 'optimal'],
        integers,
      );
      expect(first).toEqual(initial);
      expect(result.returnCode).toBe('ok');
      expect(result.status).toBe('optimal');
      if (timed) {
        expect(limits).toEqual([undefined, 170, 60]);
        expect(result.formationPreferencesComplete).toBeFalse();
        expect(result.selected?.cost).toBe(0);
        return;
      }
      expect(result.formationPreferencesComplete).toBe(!retry);
      expect(
        sources.map(({ variable }) => result.selected?.values.get(variable)),
      ).toEqual(expected);
      expect(result.selected?.cost).toBe(retry || scenario === 'cost' ? 1 : 0);
      if (retry) {
        expect(captures).toBeGreaterThan(2);
        expect(result.selected?.values.get(noise)).toBe(1);
      }
      for (const layout of layouts) {
        expect(layout.outputs.has('returned')).toBeFalse();
        expect(layout.outputs.has('input')).toBeFalse();
      }
    });
  }

  it('keeps different base owners from sharing a furnace', () => {
    const model = new Model({ sense: 'min' });
    const rows: ModelRow[] = [];
    const integers = new Set<Variable>();
    const layouts: FormationLayout[] = [];
    const choices: EnvironmentChoice[] = [];
    const runs: Variable[] = [];
    for (const [owner, depth] of [
      ['a', 4],
      ['b', 1],
    ] as const) {
      const run = model.addVar({
        name: `run-${owner}`,
        type: 'integer',
        lb: 0,
        obj: 1,
      });
      const position = model.addVar({
        name: `position-${owner}`,
        lb: 25,
        ub: 25,
      });
      const recipe = parseRecipe({
        id: owner,
        name: owner,
        time: 1,
        in: {},
        out: {},
      });
      const context: EnvironmentModelContext = {
        runs: {},
        overrides: {},
        fieldCapacity: 25,
        demand: () => ({
          runId: 'run',
          formation: { id: owner, projections: depth },
        }),
      };
      runs.push(run);
      choices.push(
        ...addEnvironmentLayout(
          model,
          context,
          [{ recipe, variable: position }],
          { run },
          rows,
          integers,
          layouts,
        ),
      );
    }
    const result = solveFormationPlan(
      model,
      layouts,
      choices,
      (limit) => solve(model, limit),
      () =>
        validateModelSolution(
          model,
          [...rows, ...layouts.flatMap((l) => l.dynamicRows)],
          integers,
          [],
          true,
        ),
      () => ['ok', 'optimal'],
      integers,
    );
    expect(result.status).toBe('optimal');
    expect(result.selected?.values.get(runs[0])).toBe(4);
    expect(result.selected?.values.get(runs[1])).toBe(1);
    expect(result.selected?.cost).toBe(5);
  });

  for (const rejectBetter of [false, true]) {
    it(
      rejectBetter
        ? 'reports an unresolved layout search when a better candidate fails validation'
        : 'finds a better full-field arrangement across equal-cost routes',
      () => {
        const model = new Model({ sense: 'min' });
        const rows: ModelRow[] = [];
        const integers = new Set<Variable>();
        const a = model.addVar({ type: 'integer', lb: 0 });
        const b = model.addVar({ type: 'integer', lb: 0 });
        const route = model.addVar({ type: 'binary', lb: 0, ub: 1 });
        const forges = model.addVar({ type: 'integer', lb: 2, ub: 2, obj: 1 });
        [a, b, route, forges].forEach((variable) => integers.add(variable));
        model.addConstr({
          coeffs: [
            [a, 1],
            [route, -12],
          ],
          lb: 38,
          ub: 38,
        });
        model.addConstr({
          coeffs: [
            [b, 1],
            [route, 12],
          ],
          lb: 38,
          ub: 38,
        });
        const outputs = new Map([
          [
            'a',
            [[a, rational.one]] as [
              Variable,
              import('~/rational/rational').Rational,
            ][],
          ],
          [
            'b',
            [[b, rational.one]] as [
              Variable,
              import('~/rational/rational').Rational,
            ][],
          ],
        ]);
        const layout = formationLayout(
          model,
          new Map([
            ['a', { projections: 1, variables: [a] }],
            ['b', { projections: 1, variables: [b] }],
          ]),
          forges,
          rows,
          integers,
          25,
          outputs,
          [],
        );
        let calls = 0;
        let rejected = 0;
        const result = solveFormationPlan(
          model,
          [layout],
          layout.choices,
          (limit) => {
            if (++calls !== 1) return solve(model, limit);
            // Start with the 38/38 route so that the later cross-route search is exercised.
            route.ub = 0;
            try {
              return solve(model, limit);
            } finally {
              route.ub = 1;
            }
          },
          () => {
            const partialObjective = model.vars.some(
              (variable) =>
                variable !== route &&
                variable.type === 'binary' &&
                variable.obj === 1,
            );
            if (
              rejectBetter &&
              partialObjective &&
              model.valueMIP < 1.5 &&
              route.valueMIP > 0.5
            ) {
              rejected++;
              return undefined;
            }
            return validateModelSolution(
              model,
              [...rows, ...layout.dynamicRows],
              integers,
              [],
              true,
            );
          },
          () => ['ok', 'optimal'],
          integers,
        );
        expect(result.status).toBe('optimal');
        expect(result.formationPreferencesComplete).toBe(!rejectBetter);
        expect(result.selected?.values.get(a)).toBe(rejectBetter ? 38 : 50);
        expect(result.selected?.values.get(b)).toBe(rejectBetter ? 38 : 26);
        expect(result.selected?.values.get(route)).toBe(rejectBetter ? 0 : 1);
        if (rejectBetter) expect(rejected).toBeGreaterThan(0);
        expect(route.lb).toBe(0);
        expect(route.ub).toBe(1);
      },
    );
  }

  for (const scenario of ['fixed bill', 'offset fixed bill', 'surplus gas']) {
    it(`compares furnace branches with ${scenario}`, () => {
      const cancelFixedCost = scenario === 'offset fixed bill';
      const surplus = scenario === 'surplus gas';
      const model = new Model({ sense: 'min' });
      const integers = new Set<Variable>();
      const rows: ModelRow[] = [];
      const integer = (ub?: number, obj = 0): Variable => {
        const variable = model.addVar({ type: 'integer', lb: 0, ub, obj });
        integers.add(variable);
        return variable;
      };
      const slots = Array.from({ length: 8 }, (_, i) =>
        integer(i ? 0 : surplus ? undefined : 100, surplus ? 1 : 0),
      );
      const forges = surplus ? integer(undefined, 0.1) : integer(10);
      const fix = (coeffs: [Variable, number][], total: number): void => {
        model.addConstr({ coeffs, lb: total, ub: total });
      };
      if (surplus) {
        // Spending surplus gas can reward a relaxed layout for requesting more furnaces.
        const spare = model.addVar({ lb: 0, obj: 1 });
        fix(
          [
            [spare, 1],
            [forges, 1],
          ],
          100000,
        );
      } else {
        model.addVar({ lb: 1, ub: 1, obj: 1e12 });
        const arrays = integer(1, cancelFixedCost ? 0.000058 : 0.0001);
        const alternative = integer(1, cancelFixedCost ? 0.0001 : 0.000058);
        const extra = integer(1, 0.000058);
        if (cancelFixedCost) model.addVar({ lb: 1, ub: 1, obj: -1e12 });
        fix(
          [
            [arrays, 1],
            [alternative, 1],
          ],
          1,
        );
        fix(
          [
            [cancelFixedCost ? arrays : alternative, 1],
            [extra, -1],
          ],
          0,
        );
        fix(
          [
            [slots[0], 1],
            [arrays, -100],
          ],
          0,
        );
      }
      const layout = formationLayout(
        model,
        new Map(
          [1, 2, 3, 4].map((depth, i) => [
            String(depth),
            { projections: depth, variables: [slots[i], slots[i + 4]] },
          ]),
        ),
        forges,
        rows,
        integers,
        25,
        new Map(
          ['a', 'b'].map((id, i) => [
            id,
            slots.slice(4 * i, 4 * i + 4).map((v) => [v, rational.one]),
          ]),
        ),
        [],
      );
      let calls = 0;
      const result = solveFormationPlan(
        model,
        [layout],
        layout.choices,
        (limit) => {
          if (++calls > 40) throw new Error('Unbounded conflict search');
          return limit == null ? solve(model) : ['time_limit', 'undefined'];
        },
        () =>
          validateModelSolution(
            model,
            [...rows, ...layout.dynamicRows],
            integers,
            [],
            true,
          ),
        () => ['ok', 'optimal'],
        integers,
      );
      const useArrays = scenario === 'fixed bill';
      expect(result.selected?.values.get(slots[0])).toBe(useArrays ? 100 : 0);
      expect(result.selected?.values.get(forges)).toBe(useArrays ? 2 : 0);
      if (surplus) expect(result.selected?.cost).toBe(100000);
      if (cancelFixedCost)
        expect(result.selected?.cost).toBeCloseTo(0.0001, 12);
    });
  }

  it('selects the cheaper route with a tiny relative gap in the real MIP', () => {
    const model = new Model({ sense: 'min' });
    model.addVar({ lb: 1, ub: 1, obj: 1e9 });
    const expensive = model.addVar({ type: 'integer', lb: 0, obj: 1.0000005 });
    const cheap = model.addVar({ type: 'integer', lb: 0, obj: 1 });
    const forges = model.addVar({ type: 'integer', lb: 1, ub: 1 });
    const field = model.addVar({ type: 'integer', lb: 1, ub: 1 });
    model.addConstr({
      coeffs: [
        [expensive, 2],
        [cheap, 1],
      ],
      lb: 1,
    });
    const integers = new Set([expensive, cheap, forges, field]);
    const layout: FormationLayout = {
      forges,
      fields: [field],
      choices: [],
      dynamicRows: [],
      auxiliaries: [],
      sources: [expensive, cheap],
      outputs: new Map([
        [
          'item',
          [
            [expensive, rational.one],
            [cheap, rational.one],
          ],
        ],
      ]),
      conflict: () => undefined,
      unboundedChoice: () => [],
      preferences: () => [],
    };
    const result = solveFormationPlan(
      model,
      [layout],
      [],
      (limit) => solve(model, limit),
      () => validateModelSolution(model, [], integers, [], true),
      () => ['ok', 'optimal'],
      integers,
    );
    expect(result.selected?.values.get(expensive)).toBe(0);
    expect(result.selected?.values.get(cheap)).toBe(1);
    expect(result.selected?.cost).toBe(1e9 + 1);
  });

  for (const [fixed, difference] of [
    [0, 1e-8],
    [1e6, 1e-4],
    [1e9, 0.000005],
    [1e12, 0.005],
  ] as const) {
    it(`keeps the lower economic cost with fixed cost ${fixed}`, () => {
      const model = new Model({ sense: 'min' });
      model.addVar({ lb: 1, ub: 1, obj: fixed });
      const cheap = model.addVar({ type: 'integer', lb: 0, obj: 1 });
      const expensive = model.addVar({
        type: 'integer',
        lb: 0,
        obj: 1 + difference,
      });
      const forges = model.addVar({ type: 'integer', lb: 1, ub: 1 });
      const field = model.addVar({ type: 'integer', lb: 1, ub: 1 });
      model.addConstr({
        coeffs: [
          [cheap, 2],
          [expensive, 1],
        ],
        lb: 1,
      });
      const integers = new Set([cheap, expensive, forges, field]);
      const layout: FormationLayout = {
        forges,
        fields: [field],
        choices: [],
        dynamicRows: [],
        auxiliaries: [],
        sources: [cheap, expensive],
        outputs: new Map([
          [
            'product',
            [
              [cheap, rational(2)],
              [expensive, rational.one],
            ],
          ],
        ]),
        conflict: () => undefined,
        unboundedChoice: () => [],
        preferences: () => [],
      };
      const result = solveFormationPlan(
        model,
        [layout],
        [],
        (limit) => solve(model, limit),
        () => validateModelSolution(model, [], integers, [], true),
        () => ['ok', 'optimal'],
        integers,
      );
      expect(result.status).toBe('optimal');
      expect(result.selected?.cost).toBe(fixed + 1);
      expect(result.selected?.values.get(cheap)).toBe(1);
      expect(result.selected?.values.get(expensive)).toBe(0);
      expect(result.formationPreferencesComplete).toBeFalse();
    });
  }

  for (const signed of [1, -1]) {
    it(`retains the original cost when a continuous value shifts by numerical noise around ${signed}`, () => {
      const model = new Model({ sense: 'min' });
      const continuous = model.addVar({ lb: signed, ub: signed + 1, obj: 1 });
      const position = model.addVar({ type: 'integer', lb: 1, ub: 1 });
      const forges = model.addVar({ type: 'integer', lb: 1, ub: 1 });
      const field = model.addVar({ type: 'integer', lb: 1, ub: 1 });
      const integers = new Set([position, forges, field]);
      const layout: FormationLayout = {
        forges,
        fields: [field],
        choices: [],
        dynamicRows: [],
        auxiliaries: [],
        sources: [position],
        outputs: new Map([['item', [[position, rational.one]]]]),
        conflict: () => undefined,
        unboundedChoice: () => [],
        preferences: () => [],
      };
      let captures = 0;
      const result = solveFormationPlan(
        model,
        [layout],
        [],
        (limit) => solve(model, limit),
        () => {
          const checked = validateModelSolution(model, [], integers, [], true);
          if (++captures === 1) return checked;
          const values = new Map(checked.values);
          values.set(continuous, signed + 1e-15);
          return { ...checked, values };
        },
        () => ['ok', 'optimal'],
        integers,
      );
      expect(result.selected?.values.get(continuous)).toBe(signed);
      expect(result.selected?.cost).toBe(signed);
      expect(result.formationPreferencesComplete).toBeFalse();
    });
  }

  it('keeps a cheaper validated candidate and reports the economic result as unresolved', () => {
    const model = new Model({ sense: 'min' });
    model.addVar({ lb: 1, ub: 1, obj: 1e8 });
    const cheap = model.addVar({ type: 'integer', lb: 0, obj: 1 });
    const expensive = model.addVar({ type: 'integer', lb: 0, obj: 1.01 });
    const forges = model.addVar({ type: 'integer', lb: 1, ub: 1 });
    const field = model.addVar({ type: 'integer', lb: 1, ub: 1 });
    model.addConstr({
      coeffs: [
        [cheap, 1],
        [expensive, 1],
      ],
      lb: 1,
    });
    const integers = new Set([cheap, expensive, forges, field]);
    const layout: FormationLayout = {
      forges,
      fields: [field],
      choices: [],
      dynamicRows: [],
      auxiliaries: [],
      sources: [cheap, expensive],
      outputs: new Map([
        [
          'item',
          [
            [cheap, rational(4)],
            [expensive, rational.one],
          ],
        ],
      ]),
      conflict: () => undefined,
      unboundedChoice: () => [],
      preferences: () => [],
    };
    let calls = 0;
    const result = solveFormationPlan(
      model,
      [layout],
      [],
      (limit) => {
        calls++;
        const fixed = calls === 1 ? cheap : expensive;
        const upper = fixed.ub;
        fixed.ub = 0;
        try {
          return solve(model, limit);
        } finally {
          fixed.ub = upper;
        }
      },
      () => validateModelSolution(model, [], integers, [], true),
      () => ['ok', 'optimal'],
      integers,
    );
    expect(result.selected?.values.get(cheap)).toBe(1);
    expect(result.selected?.values.get(expensive)).toBe(0);
    expect(result.selected?.cost).toBe(100000001);
    expect(result.numericalUnresolved).toBeTrue();
    expect(result.formationPreferencesComplete).toBeFalse();
  });

  it('keeps a time limit with stale infeasible status unresolved', () => {
    const model = new Model();
    const variable = model.addVar({ lb: 0 });
    const branch = model.addConstr({ coeffs: [[variable, 1]] });
    let calls = 0;
    const result = solveEnvironmentCases(
      model,
      [[[{ row: branch, ub: 0 }], [{ row: branch, lb: 1 }]]],
      false,
      () => {
        calls++;
        return ['time_limit', 'no_feasible'];
      },
      () => undefined,
    );
    expect(result.returnCode).toBe('time_limit');
    expect(calls).toBe(1);
  });

  for (const outcome of ['time_limit', 'unbounded'] as const) {
    it(`does not return a finite incumbent after a ${outcome} branch`, () => {
      const model = new Model({ sense: 'min' });
      const route = model.addVar({ type: 'binary', obj: 1 });
      const branch = model.addConstr({ coeffs: [[route, 1]] });
      const integers = new Set([route]);
      let calls = 0;
      let conflict = true;
      const result = solveEnvironmentCases(
        model,
        [],
        true,
        () =>
          ++calls === 3
            ? outcome === 'unbounded'
              ? ['ok', 'unbounded']
              : ['time_limit', 'undefined']
            : solve(model),
        () => validateModelSolution(model, [], integers, [], true),
        undefined,
        () => {
          if (!conflict) return undefined;
          conflict = false;
          return [[{ row: branch, lb: 1 }], [{ row: branch, ub: 0 }]];
        },
      );
      expect(calls).toBe(3);
      if (outcome === 'unbounded') expect(result.status).toBe('unbounded');
      else expect(result.returnCode).toBe('time_limit');
      expect(result.selected).toBeUndefined();
    });
  }

  for (const timeout of [true, false]) {
    it(
      timeout
        ? 'returns a cheaper validated route when a later layout branch times out'
        : 'keeps the cheapest validated route when another route has a better layout objective',
      () => {
        const model = new Model({ sense: 'min' });
        model.addVar({ lb: 1, ub: 1, obj: 1e8 });
        const cheap = model.addVar({ type: 'integer', lb: 0, obj: 1 });
        const middle = model.addVar({ type: 'integer', lb: 0, obj: 1.005 });
        const expensive = model.addVar({ type: 'integer', lb: 0, obj: 1.01 });
        const forges = model.addVar({ type: 'integer', lb: 1 });
        const field = model.addVar({ type: 'integer', lb: 1, ub: 1 });
        model.addConstr({
          coeffs: [
            [cheap, 1],
            [middle, 1],
            [expensive, 1],
          ],
          lb: 1,
        });
        const choiceForges = model.addConstr({ coeffs: [[forges, 1]] });
        const choiceCheap = model.addConstr({ coeffs: [[cheap, 1]] });
        const choiceMiddle = model.addConstr({ coeffs: [[middle, 1]] });
        const integers = new Set([cheap, middle, expensive, forges, field]);
        let calls = 0;
        let split = true;
        const captureLimits: (number | undefined)[] = [];
        const layout: FormationLayout = {
          forges,
          fields: [field],
          choices: [],
          dynamicRows: [],
          auxiliaries: [],
          sources: [cheap, middle, expensive],
          outputs: new Map([
            [
              'item',
              [
                [cheap, rational.one],
                [middle, rational.one],
                [expensive, rational.one],
              ],
            ],
          ]),
          conflict: () => {
            if (calls < 2 || !split) return undefined;
            split = false;
            return [
              [
                { row: choiceForges, lb: 2 },
                { row: choiceCheap, lb: 1 },
              ],
              [
                { row: choiceForges, ub: 1 },
                { row: choiceCheap, ub: 0 },
                { row: choiceMiddle, lb: 1 },
              ],
            ];
          },
          unboundedChoice: () => [],
          preferences: () => [],
        };
        const result = solveFormationPlan(
          model,
          [layout],
          [],
          (limit) => {
            calls++;
            if (timeout && calls === 4) return ['time_limit', 'undefined'];
            if (calls !== 1) return solve(model, limit);
            const upper = cheap.ub;
            const middleUpper = middle.ub;
            const lower = forges.lb;
            cheap.ub = 0;
            middle.ub = 0;
            forges.lb = 3;
            try {
              return solve(model, limit);
            } finally {
              cheap.ub = upper;
              middle.ub = middleUpper;
              forges.lb = lower;
            }
          },
          (limit) => {
            captureLimits.push(limit);
            return validateModelSolution(model, [], integers, [], true);
          },
          () => ['ok', 'optimal'],
          integers,
        );
        expect(calls).toBe(4);
        expect(captureLimits[0]).toBeUndefined();
        expect(captureLimits[1]).toBeGreaterThan(0);
        expect(captureLimits[1]).toBeLessThanOrEqual(170);
        expect(result.returnCode).toBe('ok');
        expect(result.selected?.values.get(cheap)).toBe(1);
        expect(result.selected?.values.get(middle)).toBe(0);
        expect(result.selected?.values.get(expensive)).toBe(0);
        expect(result.selected?.cost).toBe(1e8 + 1);
        expect(result.numericalUnresolved).toBeTrue();
        expect(result.formationPreferencesComplete).toBeFalse();
      },
    );
  }
});
