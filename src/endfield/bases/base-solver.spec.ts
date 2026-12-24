import { TestBed } from '@angular/core/testing';
import { loadModule, Model } from 'glpk-ts';

import rawData from '/public/data/aef/data.json';
import rawHash from '/public/data/aef/hash.json';
import rawTransfer from '/public/data/aef/transfer.json';
import { ModData } from '~/data/schema/mod-data';
import {
  AdjustedRecipe,
  finalizeRecipe,
  parseRecipe,
} from '~/data/schema/recipe';
import { endfieldAdjustmentProvider } from '~/endfield/adapters/calculation-extension';
import { createEndfieldEnvironment } from '~/endfield/domain/environment';
import {
  createEndfieldState,
  ovenId,
  ResourceId,
} from '~/endfield/domain/model';
import { EndfieldTransferData } from '~/endfield/domain/transfer';
import { Rational, rational } from '~/rational/rational';
import { EnvironmentModelContext } from '~/solver/environment';
import { SIMPLEX_CONFIG } from '~/solver/simplex-config';
import { Solver } from '~/solver/solver';
import {
  ObjectiveSettings,
  ObjectiveState,
} from '~/state/objectives/objective';
import { ObjectiveType } from '~/state/objectives/objective-type';
import { ObjectiveUnit } from '~/state/objectives/objective-unit';
import { AdjustedDataset } from '~/state/settings/dataset';
import { MaximizeType } from '~/state/settings/maximize-type';
import { Settings } from '~/state/settings/settings';
import { initialSettingsState } from '~/state/settings/settings-state';
import { SettingsStore } from '~/state/settings/settings-store';
import { TestModule } from '~/tests/test-module';

import { BaseCalculation } from './base-calculation';
import { BasePlanStore } from './base-plan';
import {
  BasePlanBase,
  BasePlanInput,
  BasePlanRegion,
  BasePlanResult,
  solveBasePlan,
} from './base-solver';

function recipe(
  id: string,
  inputs: Record<string, number>,
  outputs: Record<string, number>,
): AdjustedRecipe {
  const result: AdjustedRecipe = {
    ...parseRecipe({ id, name: id, time: 1, in: inputs, out: outputs }),
    cost: rational.one,
    output: {},
    produces: new Set(),
    effects: {} as AdjustedRecipe['effects'],
  };
  finalizeRecipe(result);
  return result;
}

function realRecipe(id: string): AdjustedRecipe {
  const source = (rawData as unknown as ModData).recipes.find(
    (entry) => entry.id === id,
  );
  if (!source) throw new Error(`Missing game recipe: ${id}`);
  const parsed = parseRecipe(source);
  const result: AdjustedRecipe = {
    ...parsed,
    cost: parsed.cost ?? rational.one,
    output: {},
    produces: new Set(),
    effects: {} as AdjustedRecipe['effects'],
  };
  finalizeRecipe(result);
  return result;
}

function region(
  recipes: AdjustedRecipe[],
  extraItems: string[] = [],
): BasePlanRegion {
  const items = new Set([
    ...extraItems,
    ...recipes.flatMap((r) => [...Object.keys(r.in), ...Object.keys(r.out)]),
  ]);
  const itemRecord = Object.fromEntries(
    [...items].map((id) => [id, { id, stack: rational.one }]),
  );
  const adjustedRecipe = Object.fromEntries(recipes.map((r) => [r.id, r]));
  const io = Object.fromEntries(
    [...items].map((id) => [
      id,
      recipes
        .filter((r) => r.in[id] != null || r.out[id] != null)
        .map((r) => r.id),
    ]),
  );
  const output = Object.fromEntries(
    [...items].map((id) => [
      id,
      recipes.filter((r) => r.produces.has(id)).map((r) => r.id),
    ]),
  );
  return {
    data: {
      itemRecord,
      itemIds: [...items],
      noRecipeItemIds: new Set([...items].filter((id) => !output[id].length)),
      machineRecord: {},
      adjustedRecipe,
      itemRecipeIds: Object.fromEntries(
        [...items].map((id) => [
          id,
          recipes.filter((r) => r.out[id] != null).map((r) => r.id),
        ]),
      ),
      itemAvailableIoRecipeIds: io,
      itemAvailableRecipeIds: output,
      flags: new Set(),
    } as unknown as AdjustedDataset,
    settings: {
      ...initialSettingsState,
      availableRecipeIds: new Set(recipes.map((r) => r.id)),
      availableItemIds: new Set(),
      locationIds: new Set(),
    } as unknown as Settings,
    recipeSettings: {},
    fixed: [],
    mineIds: new Set(),
    resourceRates: createEndfieldState().resourceLimits.rates,
  };
}

function base(id: string, targets: Record<string, number>): BasePlanBase {
  return {
    id,
    targets: Object.fromEntries(
      Object.entries(targets).map(([key, value]) => [key, rational(value)]),
    ),
    environmentOverrides: {},
  };
}

function objectives(
  ...rows: [ObjectiveUnit, ObjectiveType, string, number][]
): ObjectiveState[] {
  return rows.map(([unit, type, targetId, value], i) => ({
    id: String(i + 1),
    unit,
    type,
    targetId,
    value: rational(value),
  }));
}

function resource(
  region: BasePlanRegion,
  id: ResourceId,
  recipe: AdjustedRecipe,
  rate = 1,
): BasePlanRegion {
  const objective: ObjectiveSettings = {
    id: `ef:resource:${id}`,
    targetId: recipe.id,
    value: rational.one,
    unit: ObjectiveUnit.Machines,
    type: ObjectiveType.Output,
    recipe,
  };
  return {
    ...region,
    fixed: [objective],
    mineIds: new Set([id]),
    resourceRates: { ...region.resourceRates, [id]: rational(rate) },
  };
}

function close(actual: Rational | undefined, expected: number): void {
  expect(actual?.toNumber() ?? 0).toBeCloseTo(expected, 7);
}

function formationRecipe(
  id: string,
  inputs: Record<string, number>,
  outputs: Record<string, number>,
): AdjustedRecipe {
  const result = recipe(id, inputs, outputs);
  result.flags.add('formation');
  return result;
}

function formationRegion(initial: BasePlanRegion): BasePlanRegion {
  const forge = recipe('forge', { fuel: 1 }, {});
  return {
    ...initial,
    environment: {
      runs: { forge },
      overrides: {},
      fieldCapacity: 25,
      formationRunId: 'forge',
      demand: (entry) =>
        entry.flags.has('formation')
          ? { runId: 'forge', formation: { id: 'tier-1', projections: 1 } }
          : undefined,
    },
  };
}

describe('joint base solver', () => {
  const { Machines, Items } = ObjectiveUnit;
  const { Output, Limit, Maximize } = ObjectiveType;
  let solver: Solver;
  beforeAll(async () => {
    await loadModule('glpk.all.wasm');
  });
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        Solver,
        { provide: SIMPLEX_CONFIG, useValue: { msgLevel: 'off' } },
      ],
    });
    solver = TestBed.inject(Solver);
  });
  const solve = (
    overrides: Partial<BasePlanInput> & Pick<BasePlanInput, 'region'>,
  ): BasePlanResult =>
    solveBasePlan({
      solver,
      bases: [],
      regionId: 'r',
      state: createEndfieldState(),
      glpkAlgorithm: 'simplex',
      ...overrides,
    });

  it('deposits each local target once and shares it with another base', () => {
    const r = region([
      recipe('make-x', { feed: 1 }, { x: 1 }),
      recipe('make-y', { x: 1 }, { y: 1 }),
    ]);
    const result = solve({
      bases: [base('A', { x: 60 }), base('B', { y: 40 })],
      region: r,
    });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].warehouse.output['x'], 60);
    close(result.bases['B'].warehouse.input['x'], 40);
    close(result.bases['B'].warehouse.output['y'], 40);
    close(result.regions['r'].inventory['x'], 20);
    close(result.regions['r'].inventory['y'], 40);
    close(result.regions['r'].external['feed'], 60);
    expect(
      result.bases['A'].steps.some((s) => s.recipeId === 'make-x'),
    ).toBeTrue();
  });

  it('does not silently increase one base target to supply another base', () => {
    const x = recipe('make-x', { feed: 1 }, { x: 1 });
    const y = recipe('make-y', { x: 10 }, { y: 1 });
    const r = region([x, y]);
    const result = solve({
      bases: [base('A', { x: 1 }), base('B', { y: 1 })],
      region: r,
    });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].warehouse.output['x'], 1);
    close(result.bases['B'].warehouse.input['x'], 1);
    const local = result.bases['B'].steps.find(
      (step) => step.recipeId === 'make-x',
    );
    close(local?.machines, 9);
  });

  it('does not satisfy a local target by withdrawing external material', () => {
    const result = solve({
      bases: [base('A', { x: 1 })],
      region: region([], ['x']),
    });
    expect(result.resultType).toBe('failed');
  });

  it('adds reserved net machine output to local deliveries and lets another base withdraw it', () => {
    const mine = recipe('iron_ore', {}, { iron_ore: 1 });
    const grow = recipe('grow', { iron_ore: 1, x: 1 }, { x: 2 });
    grow.cost = rational(3);
    const finish = recipe('finish', { x: 1 }, { part: 1 });
    const r = resource(region([mine, grow, finish]), 'iron_ore', mine, 5);
    const a = {
      ...base('A', { x: 1, part: 2 }),
      objectives: objectives([Machines, Output, 'grow', 2]),
    };
    for (const reserve of [false, true]) {
      const result = solve({
        bases: [
          reserve ? { ...a, requireMachinesOutput: true } : a,
          base('B', { part: 1 }),
        ],
        region: r,
      });
      expect(result.resultType).toBe('solved');
      const { steps, warehouse } = result.bases['A'];
      const growers = steps.filter((step) => step.recipeId === 'grow');
      close(
        growers.find((step) => step.recipeObjectiveId === '1')?.machines,
        2,
      );
      close(
        growers.find((step) => !step.recipeObjectiveId)?.machines,
        reserve ? 3 : 1,
      );
      close(warehouse.input['iron_ore'], reserve ? 5 : 3);
      close(warehouse.output['x'], reserve ? 3 : 1);
      close(result.bases['B'].warehouse.input['x'], 1);
      close(result.regions['r'].inventory['x'], reserve ? 2 : 0);
      // Three growers, three finishers and two spare ore. Extraction is fixed.
      if (!reserve) close(result.cost, 3 * 3 + 3 + 2);
    }
  });

  it('limits gross local inputs and only automatic machines, taking the tighter duplicate', () => {
    // Net display has cancelled one returned feed per cycle.
    const cycle = recipe('cycle', { feed: 1 }, { part: 1 });
    cycle.grossInput = { feed: rational(2) };
    const r = region([cycle]);
    const plan = (feed: number, machines: number): BasePlanResult =>
      solve({
        bases: [
          {
            ...base('A', { part: 3 }),
            objectives: objectives(
              [Machines, Output, 'cycle', 1],
              [Items, Limit, 'feed', feed],
              [Items, Limit, 'feed', 7],
              [Machines, Limit, 'cycle', 3],
              [Machines, Limit, 'cycle', machines],
            ),
          },
          base('B', { part: 4 }),
        ],
        region: r,
      });
    const exact = plan(6, 2);
    expect(exact.resultType).toBe('solved');
    close(exact.bases['A'].warehouse.input['feed'], 3);
    close(exact.regions['r'].external['feed'], 7);
    expect(plan(5, 2).simplexStatus).toBe('no_feasible');
    expect(plan(6, 1).simplexStatus).toBe('no_feasible');
  });

  it('rejects local mining machine objectives even when the regional mine is active', () => {
    const mine = recipe('copper_ore-liquid_water', {}, { copper_ore: 1 });
    const r = resource(region([mine]), 'copper_ore', mine);
    for (const type of [Output, Limit, Maximize]) {
      const a = {
        ...base('A', {}),
        objectives: objectives([Machines, type, mine.id, 1]),
      };
      expect(solve({ bases: [a], region: r }).resultType).toBe('failed');
    }
  });

  it('shares a ratio or weight across bases and reserves every maximized machine coproduct', () => {
    const mine = recipe('iron_ore', {}, { iron_ore: 1 });
    const make = recipe('make', { iron_ore: 1 }, { x: 1 });
    const split = recipe('split', { iron_ore: 1 }, { y: 1, z: 2 });
    const finish = recipe('finish', { z: 2 }, { part: 1 });
    const r = resource(
      region([mine, make, split, finish]),
      'iron_ore',
      mine,
      11,
    );
    const a = {
      ...base('A', { x: 2 }),
      objectives: objectives([Items, Maximize, 'x', 1]),
    };
    const b = {
      ...base('B', { x: 2 }),
      objectives: objectives(
        [Machines, Maximize, 'split', 2],
        [Machines, Limit, 'split', 0],
      ),
    };
    // C cannot consume B's reserved z. Four ordinary x and one automatic
    // split for C leave six ore for both goals.
    for (const maximizeType of [MaximizeType.Ratio, MaximizeType.Weight]) {
      const result = solve({
        bases: [a, b, base('C', { part: 1 })],
        region: { ...r, settings: { ...r.settings, maximizeType } },
      });
      expect(result.resultType).toBe('solved');
      const machines = maximizeType === MaximizeType.Ratio ? 4 : 6;
      const { steps } = result.bases['B'];
      close(
        steps.find((step) => step.recipeObjectiveId === '1')?.machines,
        machines,
      );
      close(result.bases['A'].warehouse.output['x'], 2 + (6 - machines));
      close(result.bases['B'].warehouse.output['x'], 2);
      close(result.regions['r'].inventory['y'], machines + 1);
      close(result.regions['r'].inventory['z'], 2 * machines);
    }
  });

  it('cannot score reciprocal withdrawals but reports truly unlimited production', () => {
    const a = {
      ...base('A', {}),
      objectives: objectives([Items, Maximize, 'x', 1]),
    };
    const b = {
      ...base('B', {}),
      objectives: objectives([Machines, Maximize, 'make-y', 1]),
    };
    const r = region([
      recipe('make-x', { y: 1 }, { x: 1 }),
      recipe('make-y', { x: 1 }, { y: 1 }),
    ]);
    const cycle = solve({ bases: [a, b], region: r });
    expect(cycle.resultType).toBe('solved');
    expect(cycle.regions['r'].inventory).toEqual({});
    expect(cycle.bases['A'].steps).toEqual([]);
    expect(cycle.bases['B'].steps).toEqual([]);
    const unlimited = solve({
      bases: [a],
      region: region([recipe('source', {}, { x: 1 })]),
    });
    expect(unlimited.resultType).toBe('failed');
    expect(unlimited.simplexStatus).toBe('unbounded');
  });

  it('reserves only the local share of a fixed mine and allows zero-score withdrawals', () => {
    const mine = recipe('iron_ore', {}, { iron_ore: 1 });
    const make = recipe('make', { iron_ore: 1 }, { x: 1 });
    const finish = recipe('finish', { x: 1 }, { y: 1 });
    const r = resource(region([mine, make, finish]), 'iron_ore', mine, 5);
    const a = {
      ...base('A', {}),
      objectives: objectives([Items, Maximize, 'iron_ore', 1]),
    };
    const b = base('B', { x: 1 });
    const c = {
      ...base('C', { y: 1 }),
      objectives: objectives(
        [Items, Maximize, 'x', 1],
        [Machines, Limit, 'make', 0],
      ),
    };
    const result = solve({
      bases: [a, b, c],
      region: {
        ...r,
        settings: { ...r.settings, maximizeType: MaximizeType.Weight },
      },
    });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].warehouse.output['iron_ore'], 4);
    close(result.regions['r'].inventory['iron_ore'], 4);
    close(result.bases['C'].warehouse.input['x'], 1);
  });

  it('lets fixed machines exceed an order without starting automatic production for another base', () => {
    const make = recipe('make', {}, { x: 1 });
    const finish = recipe('finish', { x: 1 }, { y: 1 });
    const result = solve({
      bases: [
        {
          ...base('A', { x: 1 }),
          objectives: objectives([Machines, Output, 'make', 2]),
        },
        base('B', { y: 3 }),
      ],
      region: region([make, finish]),
    });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].warehouse.output['x'], 2);
    close(result.bases['B'].warehouse.input['x'], 2);
    close(
      result.bases['B'].steps.find((s) => s.recipeId === 'make')?.machines,
      1,
    );
  });

  it('does not run an extra integer batch for another owner at the ratio boundary', () => {
    const other = recipe('other', {}, { y: 1 });
    const direct = recipe('direct', {}, { v: 1 });
    other.cost = direct.cost = rational(10);
    const r = region([
      recipe('bake', {}, { x: 1 }),
      recipe('bake-w', {}, { w: 1 }),
      other,
      direct,
      recipe('make-z', {}, { z: 1 }),
      recipe('finish', { x: 1 }, { y: 1 }),
      recipe('finish-v', { w: 1 }, { v: 1 }),
    ]);
    r.data.machineRecord[ovenId] = {};
    r.settings.availableItemIds.add(ovenId);
    const result = solve({
      bases: [
        {
          ...base('A', {}),
          objectives: objectives(
            [Items, Maximize, 'x', 1],
            [Items, Maximize, 'w', 1],
            [Items, Maximize, 'z', 1],
            [Machines, Limit, 'make-z', 1],
            [Machines, Limit, 'bake', 2],
            [Machines, Limit, 'bake-w', 2],
          ),
        },
        {
          ...base('B', { y: 1, v: 1 }),
          objectives: objectives(
            [Machines, Limit, 'bake', 0],
            [Machines, Limit, 'bake-w', 0],
          ),
        },
      ],
      region: {
        ...r,
        recipeSettings: {
          bake: { machineId: ovenId },
          'bake-w': { machineId: ovenId },
        },
      },
      state: {
        ...createEndfieldState(),
        machineLimits: { enabled: true, limits: { [ovenId]: rational(4) } },
      },
    });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].warehouse.output['x'], 1);
    close(result.bases['A'].warehouse.output['w'], 1);
    close(result.bases['A'].warehouse.output['z'], 1);
    close(
      result.bases['B'].steps.find((step) => step.recipeId === 'other')
        ?.machines,
      1,
    );
  });

  it('never rewards a tiny withdrawal as net local production', () => {
    const tiny = rational(1n, 100000000000n);
    const [x, y, z, cap, blocked, supply] = objectives(
      [Items, Maximize, 'x', 1],
      [Machines, Output, 'make-y', 1],
      [Items, Maximize, 'z', 1],
      [Machines, Limit, 'make-z', 1],
      [Machines, Limit, 'make-x', 0],
      [Machines, Output, 'make-x', 1],
    );
    x.value = y.value = tiny;
    supply.value = tiny.mul(rational(2));
    const r = region([
      recipe('make-x', {}, { x: 1 }),
      recipe('make-y', { x: 1 }, { y: 1 }),
      recipe('make-z', {}, { z: 1 }),
    ]);
    const result = solve({
      bases: [
        { ...base('A', {}), objectives: [blocked, y, x, z, cap] },
        { ...base('B', {}), objectives: [supply] },
      ],
      region: r,
    });
    expect(result.resultType).toBe('solved');
    expect(result.regions['r'].inventory['z']).toBeUndefined();
    close(result.bases['A'].warehouse.input['x']?.div(tiny), 1);

    // A's own production cancels its consumption, leaving no net output to score.
    const own = { ...supply, id: '7', value: rational.one };
    const cancelled = solve({
      bases: [
        {
          ...base('A', {}),
          objectives: [blocked, { ...y, value: rational.one }, own, x, z, cap],
        },
        { ...base('B', {}), objectives: [supply] },
      ],
      region: r,
    });
    expect(cancelled.resultType).toBe('solved');
    expect(cancelled.regions['r'].inventory['z']).toBeUndefined();
  });

  it('keeps the ordinary order when a tiny share rules out extra output', () => {
    for (const weight of [1e8, 1e9]) {
      const result = solve({
        bases: [
          {
            ...base('A', { x: 1 }),
            objectives: objectives(
              [Items, Maximize, 'x', 1],
              [Items, Maximize, 'z', weight],
              [Machines, Limit, 'make-x', 1],
              [Machines, Limit, 'make-z', 1],
            ),
          },
        ],
        region: region([
          recipe('make-x', {}, { x: 1 }),
          recipe('make-z', {}, { z: 1 }),
        ]),
        simplexConfig: { limitTime: 200 },
      });
      expect(result.resultType).toBe('solved');
      close(result.regions['r'].inventory['x'], 1);
      expect(result.regions['r'].inventory['z']).toBeUndefined();
    }
  });

  it('preserves a small positive user target in warehouse and native steps', () => {
    const r = region([recipe('make-x', {}, { x: 1 })]);
    const tiny = rational(1n, 1000000000n);
    const target = { ...base('A', {}), targets: { x: tiny } };
    const result = solve({ bases: [target], region: r });
    expect(result.resultType).toBe('solved');
    expect(result.bases['A'].warehouse.output['x']?.eq(tiny)).toBeTrue();
    expect(
      result.bases['A'].steps
        .find((step) => step.itemId === 'x')
        ?.items?.eq(tiny),
    ).toBeTrue();
    expect(result.regions['r'].inventory['x']?.eq(tiny)).toBeTrue();
  });

  it('retains a genuinely supplied tiny coproduct flow between bases', () => {
    const tiny = rational(1n, 1000000n);
    const split = recipe('split', {}, { a: 1, x: 1 });
    split.out['x'] = tiny;
    split.output = {};
    split.produces = new Set();
    finalizeRecipe(split);
    const finish = recipe('finish', { x: 1 }, { b: 1 });
    const r = region([split, finish]);
    const b = { ...base('B', {}), targets: { b: tiny } };
    const result = solve({
      bases: [base('A', { a: 1 }), b],
      region: r,
    });
    expect(result.resultType).toBe('solved');
    expect(result.bases['A'].warehouse.output['x']?.eq(tiny)).toBeTrue();
    expect(result.bases['B'].warehouse.input['x']?.eq(tiny)).toBeTrue();
  });

  it('does not claim infeasibility when the tiny coproduct case is numerically unresolved', () => {
    const tiny = rational(1n, 1000000000n);
    const split = recipe('split', {}, { a: 1, x: 1 });
    split.out['x'] = tiny;
    split.output = {};
    split.produces = new Set();
    finalizeRecipe(split);
    const finish = recipe('finish', { x: 1 }, { b: 1 });
    const r = region([split, finish]);
    const b = { ...base('B', {}), targets: { b: tiny } };
    const result = solve({
      bases: [base('A', { a: 1 }), b],
      region: r,
    });
    if (result.resultType === 'solved') {
      expect(result.bases['A'].warehouse.output['x']?.eq(tiny)).toBeTrue();
      expect(result.bases['B'].warehouse.input['x']?.eq(tiny)).toBeTrue();
    } else {
      expect(result.resultType).toBe('failed');
      expect(result.numericalFailure).toBeTrue();
    }
  });

  it('rejects tiny material withdrawals with no regional source', () => {
    const product = recipe('product', { iron_ore: 0.01 }, { product: 1 });
    const r = region([product], ['gas']);
    const tiny = rational(1n, 1000000000n);
    const a = { ...base('A', {}), targets: { product: tiny } };
    const noSource = solve({ bases: [a], region: r });
    expect(noSource.resultType).toBe('failed');
    expect(noSource.numericalFailure).toBeTrue();
    const gasRun = recipe('gas-run', { gas: 1 }, {});
    const environment: EnvironmentModelContext = {
      runs: { 'gas-run': gasRun },
      overrides: {},
      fieldCapacity: 25,
      demand: (entry) =>
        entry.id === 'product' ? { runId: 'gas-run' } : undefined,
    };
    const manual = { ...a, environmentOverrides: { 'gas-run': rational.zero } };
    expect(
      solve({ bases: [manual], region: { ...r, environment } }).resultType,
    ).toBe('failed');
  });

  it('rejects a tiny extra ore requirement when a large target exhausts the quota', () => {
    const ore = recipe('iron_ore', {}, { iron_ore: 1 });
    const aRecipe = recipe('a', { iron_ore: 1 }, { a: 1 });
    const bRecipe = recipe('b', { iron_ore: 0.01 }, { b: 1 });
    const tiny = rational(1n, 1000000000n);
    for (const quota of [1, 1000]) {
      const r = resource(
        region([ore, aRecipe, bRecipe]),
        'iron_ore',
        ore,
        quota,
      );
      const a = { ...base('A', {}), targets: { a: rational(quota) } };
      const b = { ...base('B', {}), targets: { b: tiny } };
      const result = solve({ bases: [a, b], region: r });
      expect(result.resultType).toBe('failed');
    }
  });

  it('never displays a material deficit for a tiny target at the quota boundary', () => {
    const ore = recipe('iron_ore', {}, { iron_ore: 1 });
    const aRecipe = recipe('a', { iron_ore: 1 }, { a: 1 });
    const bRecipe = recipe('b', { iron_ore: 0.01 }, { b: 1 });
    const tiny = rational(1n, 1000000000n);
    const needed = rational(1n, 100000000000n);
    for (const quota of [1, 1000]) {
      const r = resource(
        region([ore, aRecipe, bRecipe]),
        'iron_ore',
        ore,
        quota,
      );
      const a = {
        ...base('A', {}),
        targets: { a: rational(quota).sub(needed) },
      };
      const b = { ...base('B', {}), targets: { b: tiny } };
      const result = solve({ bases: [a, b], region: r });
      if (result.resultType !== 'solved') {
        expect(result.numericalFailure).toBeTrue();
        continue;
      }
      const input = (
        result.bases['A'].warehouse.input['iron_ore'] ?? rational.zero
      ).add(result.bases['B'].warehouse.input['iron_ore'] ?? rational.zero);
      expect(input.lte(rational(quota))).toBeTrue();
    }
  });

  it('returns a failure for a saved target that is currently unavailable', () => {
    expect(
      solve({
        bases: [base('A', { unavailable: 1 })],
        region: region([]),
      }).resultType,
    ).toBe('failed');
    expect(
      solve({
        bases: [base('A', { unavailable: 0 })],
        region: region([]),
      }).resultType,
    ).toBe('skipped');
  });

  it('uses coproducts and does not create materials from a closed cycle', () => {
    const r = region([
      recipe('split', { feed: 1 }, { x: 1, y: 1 }),
      recipe('finish', { y: 1 }, { z: 1 }),
    ]);
    const result = solve({
      bases: [base('A', { x: 2 }), base('B', { z: 2 })],
      region: r,
    });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].warehouse.output['y'], 2);
    close(result.bases['B'].warehouse.input['y'], 2);
    close(result.regions['r'].external['feed'], 2);
    close(result.regions['r'].inventory['y'], 0);
    const cycle = region([
      recipe('x-y', { x: 1 }, { y: 1 }),
      recipe('y-x', { y: 1 }, { x: 1 }),
    ]);
    const balanced = solve({
      bases: [base('A', { x: 1 }), base('B', { y: 1 })],
      region: cycle,
    });
    expect(balanced.resultType).toBe('solved');
    close(balanced.regions['r'].inventory['x'], 0);
    close(balanced.regions['r'].inventory['y'], 0);
    const lossy = region([
      recipe('x-y', { x: 2 }, { y: 1 }),
      recipe('y-x', { y: 2 }, { x: 1 }),
    ]);
    expect(
      solve({
        bases: [base('A', { x: 1 }), base('B', { y: 1 })],
        region: lossy,
      }).resultType,
    ).toBe('failed');
  });

  it('keeps the unused target when another base processes only part of it', () => {
    const mine = recipe('iron_ore', {}, { iron_ore: 1 });
    const smelt = recipe('smelt-ore', { iron_ore: 1 }, { iron: 1 });
    smelt.cost = rational(100);
    const smeltPowder = recipe('smelt-powder', { powder: 1 }, { iron: 1 });
    const grind = recipe('grind', { iron: 1 }, { powder: 1 });
    const part = recipe('part', { iron: 1 }, { part: 1 });
    const r = resource(
      region([mine, smelt, smeltPowder, grind, part]),
      'iron_ore',
      mine,
      60,
    );
    const result = solve({
      bases: [base('A', { iron: 60 }), base('B', { part: 40 })],
      region: r,
    });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].warehouse.output['iron'], 60);
    close(result.bases['B'].warehouse.input['iron'], 40);
    close(result.regions['r'].inventory['iron'], 20);
  });

  it('keeps 20/minute with the published Ferrium production and recycling recipes', () => {
    const ids = [
      'iron_ore',
      'iron_nugget-iron_ore',
      'iron_nugget-iron_powder',
      'iron_powder',
      'iron_cmpt',
    ];
    const recipes = ids.map(realRecipe);
    const r = resource(region(recipes), 'iron_ore', recipes[0]);
    const first = {
      ...base('A', {}),
      targets: { iron_nugget: rational.one },
    };
    const second = {
      ...base('B', {}),
      targets: { iron_cmpt: rational(2, 3) },
    };
    const result = solve({ bases: [first, second], region: r });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].warehouse.output['iron_nugget'], 1);
    close(result.bases['B'].warehouse.input['iron_nugget'], 2 / 3);
    close(result.regions['r'].inventory['iron_nugget'], 1 / 3);
    close(result.bases['B'].warehouse.output['iron_powder'], 0);
  });

  it('does not import a material for free just because it is made in a different region', () => {
    const product = recipe('finish', { x: 1 }, { product: 1 });
    const r = region([product]);
    r.data.noRecipeItemIds.delete('x');
    const result = solve({
      bases: [base('B', { product: 1 })],
      region: r,
    });
    expect(result.resultType).toBe('failed');
  });

  it('splits one full resource quota between local ownership and shared supply', () => {
    const ore = recipe('originium_ore', {}, { originium_ore: 1 });
    const r = resource(region([ore]), 'originium_ore', ore, 10);
    const initial = createEndfieldState();
    const state = {
      ...initial,
      resourceLimits: {
        enabled: true,
        rates: { ...initial.resourceLimits.rates, originium_ore: rational(10) },
      },
    };
    const result = solve({
      bases: [base('A', { originium_ore: 6 }), base('empty', {})],
      region: r,
      state,
    });
    expect(result.resultType).toBe('solved');
    expect(
      result.bases['A'].warehouse.output['originium_ore'].gte(rational(6)),
    ).toBeTrue();
    close(
      (
        result.bases['A'].warehouse.output['originium_ore'] ?? rational.zero
      ).add(
        result.regions['r'].supplyWarehouse.output['originium_ore'] ??
          rational.zero,
      ),
      10,
    );
    close(result.regions['r'].inventory['originium_ore'], 10);
    expect(result.bases['empty'].steps).toEqual([]);
  });

  it('preserves a small regional resource quota without an active base', () => {
    const ore = recipe('originium_ore', {}, { originium_ore: 1 });
    const initial = resource(region([ore]), 'originium_ore', ore);
    const tiny = rational(1n, 1000000000n);
    const r = {
      ...initial,
      resourceRates: { ...initial.resourceRates, originium_ore: tiny },
    };
    const result = solve({ region: r });
    expect(result.resultType).toBe('solved');
    expect(
      result.regions['r'].supplyWarehouse.output['originium_ore']?.eq(tiny),
    ).toBeTrue();
    expect(result.regions['r'].inventory['originium_ore']?.eq(tiny)).toBeTrue();
  });

  describe('regional transfers', () => {
    const transfer: EndfieldTransferData = {
      schemaVersion: 1,
      sources: [{ domainId: 'a', locationId: 'tundra', capacity: 5400 }],
      items: [
        { itemId: 'x', value: 2, sourceDomainIds: ['a'] },
        { itemId: 'originium_ore', value: 2, sourceDomainIds: ['a'] },
        { itemId: 'other', value: 2, sourceDomainIds: ['b'] },
      ],
    };
    const state = {
      ...createEndfieldState(),
      transferEnabled: true,
      transferSource: 'tundra',
    };

    it('charges one full batch without a source warehouse and keeps the surplus locally', () => {
      const r = region([recipe('finish', { x: 1 }, { product: 1 })]);
      r.data.noRecipeItemIds.delete('x');
      const result = solve({
        regionId: 'jinlong',
        region: {
          ...r,
          settings: {
            ...r.settings,
            locationIds: new Set(['jinlong']),
            costs: {
              ...r.settings.costs,
              machine: rational(7),
              surplus: rational(2),
            },
          },
        },
        bases: [base('A', { product: 0.25 }), base('B', { product: 0.25 })],
        state,
        transfer,
      });
      expect(result.resultType).toBe('solved');
      expect(Object.keys(result.regions)).toEqual(['jinlong']);
      expect(result.transfers).toEqual([
        {
          from: 'tundra',
          to: 'jinlong',
          itemId: 'x',
          rate: rational(3, 4),
        },
      ]);
      close(result.bases['A'].warehouse.input['x'], 0.25);
      close(result.bases['B'].warehouse.input['x'], 0.25);
      close(result.regions['jinlong'].inventory['x'], 0.25);
      expect(result.regions['jinlong'].external).toEqual({});
      // Two quarter-rate finishers, one transfer and a quarter of a unit left.
      close(result.cost, 0.5 + 7 + 0.25 * 2);
    });

    it('runs a full transfer even for a very small local requirement', () => {
      const r = region([realRecipe('copper_powder')]);
      r.data.noRecipeItemIds.delete('copper_nugget');
      const demand = rational(1, 100000000);
      const result = solve({
        regionId: 'tundra',
        region: r,
        bases: [{ ...base('A', {}), targets: { copper_powder: demand } }],
        state: { ...state, transferSource: 'jinlong' },
        transfer: rawTransfer as EndfieldTransferData,
      });
      expect(result.resultType).toBe('solved');
      expect(result.transfers[0]?.rate).toEqual(rational(5, 24));
      close(result.bases['A'].warehouse.input['copper_nugget']?.div(demand), 1);
    });

    it('distinguishes local decimal demand from a shortfall needing a full batch', () => {
      const ore = realRecipe('iron_ore');
      const r = resource(
        region([ore, realRecipe('iron_nugget-iron_ore')]),
        'iron_ore',
        ore,
        18,
      );
      for (const glpkAlgorithm of ['simplex', 'exact'] as const) {
        const order = (
          demand: Rational,
          transferEnabled: boolean,
        ): BasePlanResult =>
          solve({
            glpkAlgorithm,
            regionId: 'tundra',
            region: r,
            bases: [{ ...base('A', {}), targets: { iron_nugget: demand } }],
            state: { ...state, transferSource: 'jinlong', transferEnabled },
            transfer: rawTransfer as EndfieldTransferData,
          });
        const decimal = rational(123457, 1000000);
        for (const enabled of [false, true]) {
          const local = order(decimal, enabled);
          expect(local.resultType).toBe('solved');
          expect(local.transfers).toEqual([]);
          close(
            local.bases['A'].warehouse.output['iron_nugget'],
            decimal.toNumber(),
          );
        }
        const aboveQuota = rational(18).add(rational(1, 1000000000));
        const plan = order(aboveQuota, true);
        expect(plan.resultType).toBe('solved');
        expect(plan.transfers[0]?.rate).toEqual(rational(5, 12));
        expect(plan.bases['A'].warehouse.output['iron_nugget']).toEqual(
          aboveQuota,
        );
      }
    });

    it('adds a single batch to the local resource quota', () => {
      const ore = recipe('originium_ore', {}, { originium_ore: 1 });
      const finish = recipe('finish', { originium_ore: 1 }, { product: 1 });
      const r = resource(region([ore, finish]), 'originium_ore', ore, 3);
      r.settings.locationIds.add('jinlong');
      const input = { regionId: 'jinlong', region: r, state, transfer };
      const result = solve({ ...input, bases: [base('A', { product: 3.75 })] });
      expect(result.resultType).toBe('solved');
      close(
        result.regions['jinlong'].supplyWarehouse.output['originium_ore'],
        3,
      );
      close(result.transfers[0].rate, 0.75);
      close(result.bases['A'].warehouse.input['originium_ore'], 3.75);
      expect(
        solve({ ...input, bases: [base('A', { product: 4 })] }).simplexStatus,
      ).toBe('no_feasible');
    });

    it('cannot split a batch across two items or count an import as a local target', () => {
      const r = region([
        recipe('finish', { x: 1 }, { product: 1 }),
        recipe('smelt', { originium_ore: 1 }, { part: 1 }),
      ]);
      r.data.noRecipeItemIds.delete('x');
      r.settings.locationIds.add('jinlong');
      const input = { regionId: 'jinlong', region: r, state, transfer };
      const both = solve({
        ...input,
        bases: [base('A', { product: 0.25 }), base('B', { part: 0.25 })],
      });
      expect(both.simplexStatus).toBe('no_feasible');
      expect(
        solve({ ...input, bases: [base('A', { x: 0.25 })] }).resultType,
      ).toBe('failed');
    });

    it('requires an enabled, distinct source that offers the requested item', () => {
      for (const [regionId, itemId, enabled] of [
        ['jinlong', 'x', false],
        ['tundra', 'x', true],
        ['jinlong', 'other', true],
      ] as const) {
        const r = region([recipe('finish', { [itemId]: 1 }, { product: 1 })]);
        r.data.noRecipeItemIds.delete(itemId);
        r.settings.locationIds.add(regionId);
        const result = solve({
          regionId,
          region: r,
          bases: [base('B', { product: 0.5 })],
          state: { ...state, transferEnabled: enabled },
          transfer,
        });
        expect(result.resultType)
          .withContext(`${regionId}/${itemId}`)
          .toBe('failed');
        expect(result.transfers).toEqual([]);
      }
    });
  });

  it('does not bypass a resource quota through an excluded external input', () => {
    const product = recipe('finish', { originium_ore: 1 }, { product: 1 });
    const r = region([product], ['originium_ore']);
    const excluded = {
      ...r,
      settings: { ...r.settings, excludedItemIds: new Set(['originium_ore']) },
    };
    const initial = createEndfieldState();
    const state = {
      ...initial,
      resourceLimits: { ...initial.resourceLimits, enabled: true },
    };
    expect(
      solve({
        bases: [base('A', { product: 1 })],
        region: excluded,
        state,
      }).resultType,
    ).toBe('failed');
  });

  it('produces inputs for a shared source without assigning work to an unrelated base', () => {
    const copper = recipe(
      'copper_ore-liquid_water',
      { water: 1 },
      { copper_ore: 1 },
    );
    const water = recipe('sewage-treat', { feed: 1 }, { water: 1 });
    const product = recipe('finish', { copper_ore: 1 }, { product: 1 });
    const r = resource(region([copper, water, product]), 'copper_ore', copper);
    const result = solve({
      bases: [base('idle', {}), base('B', { product: 1 })],
      region: r,
    });
    expect(result.resultType).toBe('solved');
    expect(result.bases['idle'].steps).toEqual([]);
    expect(
      result.regions['r'].supplySteps.some(
        (step) => step.recipeId === 'sewage-treat',
      ),
    ).toBeTrue();
    close(result.regions['r'].supplyWarehouse.input['feed'], 1);
    close(result.regions['r'].supplyWarehouse.output['copper_ore'], 1);
    close(result.regions['r'].external['feed'], 1);
    close(result.bases['B'].warehouse.input['copper_ore'], 1);
  });

  it('applies the shared water budget once across bases', () => {
    const r = region([
      recipe('sewage-treat', {}, { a: 1 }),
      recipe('sewage-treat-export', {}, { b: 1 }),
    ]);
    expect(
      solve({
        bases: [base('A', { a: 2 }), base('B', { b: 1 })],
        region: r,
      }).resultType,
    ).toBe('failed');
    expect(solve({ bases: [base('A', { a: 3 })], region: r }).resultType).toBe(
      'solved',
    );
  });

  it('lets another base consume excess from an integer-limited machine', () => {
    const bake = recipe('bake', { feed: 1 }, { intermediate: 3 });
    const first = recipe('first', { intermediate: 2 }, { a: 1 });
    const second = recipe('second', { intermediate: 1 }, { b: 1 });
    const initialRegion = region([bake, first, second]);
    const r: BasePlanRegion = {
      ...initialRegion,
      data: {
        ...initialRegion.data,
        machineRecord: { [ovenId]: {} },
      },
      settings: {
        ...initialRegion.settings,
        availableItemIds: new Set([ovenId]),
      },
      recipeSettings: { bake: { machineId: ovenId } },
    };
    const initial = createEndfieldState();
    const state = {
      ...initial,
      machineLimits: { enabled: true, limits: { [ovenId]: rational.one } },
    };
    const result = solve({
      bases: [base('A', { a: 1 }), base('B', { b: 1 })],
      region: r,
      state,
    });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].warehouse.output['intermediate'], 1);
    close(result.bases['B'].warehouse.input['intermediate'], 1);

    for (const count of [0.5, 1, 2]) {
      const plan = solve({
        bases: [
          {
            ...base('A', {}),
            objectives: objectives([Machines, Output, 'bake', count]),
          },
        ],
        region: r,
        state,
      });
      if (count === 1) {
        expect(plan.resultType).toBe('solved');
        close(plan.bases['A'].warehouse.output['intermediate'], 3);
      } else expect(plan.simplexStatus).toBe('no_feasible');
    }
  });

  it('accounts for an independent gas device and its fuel in each base', () => {
    const product = recipe('product', {}, { product: 1 });
    const gasRun = recipe('gas-run', { gas: 1 }, {});
    const r = region([product], ['gas']);
    const environment: EnvironmentModelContext = {
      runs: { 'gas-run': gasRun },
      overrides: {},
      fieldCapacity: 25,
      demand: (entry) =>
        entry.id === 'product' ? { runId: 'gas-run' } : undefined,
    };
    const withEnvironment: BasePlanRegion = {
      ...r,
      environment,
    };
    const result = solve({
      bases: [base('A', { product: 1 }), base('B', { product: 1 })],
      region: withEnvironment,
    });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].environmentRuns['gas-run'], 1);
    close(result.bases['B'].environmentRuns['gas-run'], 1);
    close(result.bases['A'].warehouse.input['gas'], 1);
    close(result.bases['B'].warehouse.input['gas'], 1);
    close(result.regions['r'].external['gas'], 2);
    const fixed = solve({
      bases: [
        {
          ...base('A', {}),
          objectives: objectives([Machines, Output, 'product', 5]),
        },
      ],
      region: withEnvironment,
    });
    expect(fixed.resultType).toBe('solved');
    close(fixed.bases['A'].environmentRuns['gas-run'], 2);
    close(fixed.regions['r'].external['gas'], 2);
    close(fixed.regions['r'].inventory['product'], 5);
    for (const [amount, count] of [
      [4, 1],
      [4.0000005, 2],
      [4.000001, 2],
    ]) {
      const plan = solve({
        bases: [base('A', { product: amount })],
        region: withEnvironment,
      });
      expect(plan.resultType).withContext(String(amount)).toBe('solved');
      close(plan.bases['A'].environmentRuns['gas-run'], count);
    }
  });

  it('rounds formation positions and counts forges independently in each base', () => {
    const array = formationRecipe('array', {}, { product: 1 });
    const r = formationRegion(region([array], ['fuel']));
    const result = solve({
      bases: [base('A', { product: 0.25 }), base('B', { product: 0.25 })],
      region: r,
    });
    expect(result.resultType).toBe('solved');
    expect(typeof result.formationPreferencesComplete).toBe('boolean');
    for (const id of ['A', 'B']) {
      close(
        result.bases[id].steps.find((step) => step.recipeId === 'array')
          ?.machines,
        1,
      );
      close(result.bases[id].environmentRuns['forge'], 1);
      close(result.bases[id].warehouse.output['product'], 1);
      close(result.bases[id].warehouse.input['fuel'], 1);
    }
    close(result.regions['r'].external['fuel'], 2);
    close(result.regions['r'].inventory['product'], 2);
  });

  it('keeps the cheaper integer route when a large fixed cost makes the gap small', () => {
    const expensive = formationRecipe('expensive', {}, { product: 1 });
    expensive.cost = rational(101, 100);
    const cheap = formationRecipe('cheap', {}, { product: 4 });
    const initial = formationRegion(region([expensive, cheap], ['fuel']));
    const r: BasePlanRegion = {
      ...initial,
      settings: {
        ...initial.settings,
        costs: { ...initial.settings.costs, surplus: rational.zero },
      },
    };
    const result = solve({
      bases: [base('A', { product: 1 })],
      region: r,
    });
    expect(result.resultType).toBe('solved');
    expect(result.simplexStatus).toBe('feasible');
    expect(result.formationPreferencesComplete).toBeFalse();
    expect(
      result.bases['A'].steps.some((step) => step.recipeId === 'expensive'),
    ).toBeFalse();
    close(
      result.bases['A'].steps.find((step) => step.recipeId === 'cheap')
        ?.machines,
      1,
    );
    close(result.cost, 100000002);
  });

  it('shares an integer formation surplus and can reset an unused override', () => {
    const array = formationRecipe('array', {}, { x: 3 });
    const finish = recipe('finish', { x: 2 }, { y: 1 });
    const r = formationRegion(region([array, finish], ['fuel']));
    const second = {
      ...base('B', { y: 1 }),
      environmentOverrides: { forge: rational(5) },
    };
    const result = solve({
      bases: [base('A', { x: 1 }), second],
      region: r,
    });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].warehouse.output['x'], 3);
    close(result.bases['A'].environmentRuns['forge'], 1);
    close(result.bases['B'].warehouse.input['x'], 2);
    close(result.bases['B'].environmentRuns['forge'], 0);
    expect(Object.keys(result.bases['B'].environmentRuns)).toContain('forge');
    close(result.regions['r'].inventory['x'], 1);

    const reset = solve({
      bases: [{ ...second, environmentOverrides: {} }],
      region: r,
    });
    expect(reset.resultType).toBe('solved');
    close(reset.bases['B'].environmentRuns['forge'], 1);
    close(
      reset.bases['B'].steps.find((step) => step.recipeId === 'array')
        ?.machines,
      1,
    );
  });

  it('keeps the shared resource supply and each base in separate formation layouts', () => {
    const arrayA = formationRecipe('array-a', {}, { a: 1 });
    const arrayB = formationRecipe('array-b', {}, { b: 1 });
    const mine = recipe('copper_ore-liquid_water', { b: 1 }, { copper_ore: 1 });
    const r = formationRegion(
      resource(region([arrayA, arrayB, mine], ['fuel']), 'copper_ore', mine),
    );
    const result = solve({
      bases: [base('A', { a: 1 })],
      region: r,
    });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].environmentRuns['forge'], 1);
    close(
      result.regions['r'].supplySteps.find((step) => step.recipeId === 'forge')
        ?.machines,
      1,
    );
    close(result.regions['r'].external['fuel'], 2);
    close(result.regions['r'].supplyWarehouse.output['copper_ore'], 1);
    close(result.regions['r'].inventory['copper_ore'], 1);
  });

  it('honors a zero manual forge count by selecting an available alternative', () => {
    const array = formationRecipe('array', {}, { product: 1 });
    const alternative = recipe('alternative', {}, { product: 1 });
    alternative.cost = rational(5);
    const r = formationRegion(region([array, alternative], ['fuel']));
    const manual = {
      ...base('A', { product: 0.25 }),
      environmentOverrides: { forge: rational.zero },
    };
    const result = solve({ bases: [manual], region: r });
    expect(result.resultType).toBe('solved');
    expect(
      result.bases['A'].steps.some((step) => step.recipeId === 'array'),
    ).toBeFalse();
    close(
      result.bases['A'].steps.find((step) => step.recipeId === 'alternative')
        ?.machines,
      0.25,
    );
    close(result.bases['A'].environmentRuns['forge'], 0);
    close(result.bases['A'].warehouse.output['product'], 0.25);
    close(result.regions['r'].external['fuel'], 0);

    const withoutAlternative = formationRegion(region([array], ['fuel']));
    expect(
      solve({ bases: [manual], region: withoutAlternative }).resultType,
    ).toBe('failed');
  });

  it('uses a manual forge count as an independent layout capacity', () => {
    const array = formationRecipe('array', {}, { product: 1 });
    const r = formationRegion(region([array], ['fuel']));
    const manual = {
      ...base('A', { product: 51 }),
      environmentOverrides: { forge: rational.one },
    };
    expect(solve({ bases: [manual], region: r }).resultType).toBe('failed');
    const sufficient = {
      ...manual,
      environmentOverrides: { forge: rational(2) },
    };
    const result = solve({ bases: [sufficient], region: r });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].environmentRuns['forge'], 2);
    close(result.bases['A'].warehouse.output['product'], 51);
  });

  it('keeps real formation availability and forge use isolated by region', () => {
    const metadata = (rawData as unknown as ModData).endfield!.environment!;
    const array = realRecipe('formation_magic_ming_item_copper_ming_1');
    const copper = recipe('smelt', {}, { copper_nugget: 1 });
    const ordinary = recipe('ordinary', {}, { widget: 1 });
    const gas = recipe('gas_xiranite', {}, { gas_xiranite: 1 });
    const initial = region([array, copper, ordinary, gas]);
    const runs = Object.fromEntries(
      metadata.runs.map((run) => [
        run.id,
        recipe(run.id, { [run.gasItemId]: run.consumptionPerMinute / 60 }, {}),
      ]),
    );
    const data = {
      ...initial.data,
      adjustedRecipe: { ...initial.data.adjustedRecipe, ...runs },
    };
    const jinlongIds = new Set([array.id, copper.id, ordinary.id, gas.id]);
    const tundraIds = new Set([ordinary.id]);
    const jinlong: BasePlanRegion = resource(
      {
        ...initial,
        data,
        settings: {
          ...initial.settings,
          availableRecipeIds: jinlongIds,
          locationIds: new Set(['jinlong']),
        },
        environment: createEndfieldEnvironment(data, metadata, {}, jinlongIds),
      },
      'gas_xiranite',
      gas,
      0.1,
    );
    const tundra: BasePlanRegion = {
      ...initial,
      data,
      settings: {
        ...initial.settings,
        availableRecipeIds: tundraIds,
        locationIds: new Set(['tundra']),
      },
      environment: createEndfieldEnvironment(data, metadata, {}, tundraIds),
    };
    expect(tundra.environment?.demand(array)).toBeUndefined();
    const result = solve({
      regionId: 'jinlong',
      region: jinlong,
      bases: [base('A', { copper_ming: 0.021 })],
    });
    expect(result.resultType).toBe('solved');
    close(
      result.bases['A'].steps.find((step) => step.recipeId === array.id)
        ?.machines,
      2,
    );
    close(
      result.bases['A'].environmentRuns['environment_run_magic_spawner_2'],
      1,
    );
    close(result.bases['A'].warehouse.output['copper_ming'], 0.04);
    close(
      result.bases['A'].steps.find((step) => step.recipeId === copper.id)
        ?.machines,
      0.04,
    );
    const other = solve({
      regionId: 'tundra',
      region: tundra,
      bases: [base('B', { widget: 1 })],
    });
    expect(other.resultType).toBe('solved');
    expect(other.bases['B'].environmentRuns).toEqual({});
  });

  it('only shares unavoidable excess from split and integer routes', () => {
    const finish = recipe('finish', { x: 1 }, { y: 1 });
    for (const producer of [
      recipe('split', {}, { x: 1, byproduct: 1 }),
      formationRecipe('array', {}, { x: 1 }),
    ]) {
      const result = solve({
        bases: [
          base('A', { x: 0.5 }),
          {
            ...base('B', { y: 2 }),
            objectives: objectives([Machines, Limit, producer.id, 0]),
          },
        ],
        region: formationRegion(region([producer, finish], ['fuel'])),
      });
      expect(result.simplexStatus).withContext(producer.id).toBe('no_feasible');
    }

    // Both owners must need their share of the coproduct to supply B.
    const split = recipe('split', {}, { x: 1, part: 1 });
    for (const demand of [1, 0.5]) {
      const plan = solve({
        bases: [
          base('A', { part: 1 }),
          base('C', { part: demand }),
          {
            ...base('B', { y: 2 }),
            objectives: objectives([Machines, Limit, 'split', 0]),
          },
        ],
        region: region([split, finish]),
      });
      if (demand === 1) {
        expect(plan.resultType).toBe('solved');
        close(plan.bases['B'].warehouse.input['x'], 2);
      } else expect(plan.simplexStatus).toBe('no_feasible');
    }
  });

  it('keeps the cheaper coproduct branch for large targets and small price differences', () => {
    // An integer finishing step exercises the mixed-integer price branches.
    const finish = formationRecipe('finish', { x: 1 }, { y: 1 });
    const checkCost = (
      producers: AdjustedRecipe[],
      part: number,
      cost: number,
    ): void => {
      const plan = solve({
        bases: [
          base('A', { part }),
          base('C', { part }),
          {
            ...base('B', { y: 2 }),
            objectives: objectives(
              [Machines, Limit, 'split', 0],
              [Machines, Limit, 'alternate', 0],
            ),
          },
        ],
        region: region([...producers, finish]),
      });
      expect(plan.resultType).toBe('solved');
      expect(plan.cost?.toNumber()).toBeCloseTo(cost, 7);
    };
    const producer = (
      id: string,
      x: number,
      cost = rational(10),
    ): AdjustedRecipe => ({
      ...recipe(id, {}, { x, part: 1 }),
      cost,
    });
    // A large local target magnifies both balance errors and unit price differences.
    const split = producer('split', 0.5);
    checkCost([producer('alternate', 4), split], 250000, 5250000);
    checkCost(
      [producer('alternate', 5), producer('split', 0.75)],
      250000,
      5375000,
    );
    const nearTie = producer(
      'alternate',
      1.25,
      rational(925000001n, 100000000n),
    );
    checkCost([split, nearTie], 500, 10500);
  });

  it('does not share a full extra batch hidden by floating point subtraction', () => {
    const r = formationRegion(
      region(
        [
          formationRecipe('array', {}, { x: 0.1 }),
          recipe('local', { x: 1 }, { part: 1 }),
          recipe('finish', { x: 1 }, { y: 1 }),
        ],
        ['fuel'],
      ),
    );
    const plan = solve({
      bases: [
        base('A', { part: 0.4 }),
        {
          ...base('B', { y: 0.1 }),
          objectives: objectives([Machines, Limit, 'array', 0]),
        },
      ],
      region: r,
    });
    expect(plan.resultType).toBe('failed');
  });

  const copperMine = recipe('copper_ore-liquid_water', {}, { copper_ore: 1 });
  it('treats only locally generated wastewater and retains the shared node limit', () => {
    const smelt = realRecipe('copper_nugget');
    const treatment = realRecipe('sewage-treat');
    const r = resource(
      region([copperMine, smelt, treatment]),
      'copper_ore',
      copperMine,
      8,
    );
    const plan = solve({
      bases: [base('A', { copper_nugget: 0.5 })],
      region: r,
    });
    expect(plan.resultType).toBe('solved');
    close(
      plan.bases['A'].steps.find((s) => s.recipeId === 'sewage-treat')
        ?.machines,
      0.25,
    );
    close(plan.regions['r'].inventory['liquid_sewage'], 0);
    const both = solve({
      bases: [base('A', { copper_nugget: 4 }), base('B', { copper_nugget: 4 })],
      region: r,
    });
    expect(both.resultType).toBe('solved');
    close(both.regions['r'].inventory['liquid_sewage'], 2);
  });

  it('can recover all local waste even when part of the output is requested', () => {
    const r = resource(
      region([
        copperMine,
        realRecipe('copper_nugget'),
        realRecipe('sewage-treat-export'),
      ]),
      'copper_ore',
      copperMine,
    );
    const plan = solve({
      bases: [base('A', { copper_nugget: 0.5, liquid_xiranite_poly: 0.01 })],
      region: r,
    });
    expect(plan.resultType).toBe('solved');
    close(plan.regions['r'].inventory['liquid_sewage'], 0);
    close(plan.bases['A'].warehouse.output['liquid_xiranite_poly'], 1 / 60);
    const product = solve({
      bases: [base('A', { liquid_xiranite_poly: 0.01 })],
      region: r,
    });
    expect(product.resultType).toBe('solved');
    close(product.bases['A'].warehouse.output['copper_nugget'], 0.3);
  });

  it('does not use a water recycling loop to smelt extra copper for another base', () => {
    const r = resource(
      region([
        copperMine,
        ...[
          'copper_nugget',
          'liquid_water',
          'liquid_xiranite_poly',
          'liquid_xiranite_poly-purifier',
          'sewage-treat-export',
        ].map(realRecipe),
        recipe('finish', { copper_nugget: 1 }, { part: 1 }),
      ]),
      'copper_ore',
      copperMine,
    );
    const consumer = {
      ...base('B', { part: 1 }),
      objectives: objectives([Machines, Limit, 'copper_nugget', 0]),
    };
    for (const order of [
      base('A', { liquid_water: 0.01 }),
      base('A', { copper_nugget: 0.02, liquid_xiranite_poly: 0.01 }),
    ]) {
      const plan = solve({ bases: [order, consumer], region: r });
      expect(plan.simplexStatus).toBe('no_feasible');
    }
  });

  it('checks joint integer feasibility before reporting an unbounded formation model', () => {
    // Unlimited extra slots are no longer legal. A negative-cost closed
    // loop can still make the objective unbounded without extra deliveries.
    const first = formationRecipe('first-array', { feed: 1 }, { x: 1 });
    const recycle = recipe('recycle', { feed: 1 }, { loop: 1 });
    const recover = recipe('recover', { loop: 1 }, { feed: 1 });
    const source = recipe('source', {}, { feed: 1 });
    recycle.cost = rational(-10);
    const second = formationRecipe('second-array', { iron_ore: 1 }, { y: 1 });
    const mine = recipe('iron_ore', {}, { iron_ore: 1 });
    const initial = formationRegion(
      resource(
        region([first, second, mine, recycle, recover, source], ['fuel']),
        'iron_ore',
        mine,
        0.5,
      ),
    );
    const r: BasePlanRegion = {
      ...initial,
      settings: {
        ...initial.settings,
        costs: {
          ...initial.settings.costs,
          surplus: rational.zero,
          unproduceable: rational.zero,
        },
      },
    };
    const bases = [base('A', { x: 1 }), base('B', { y: 0.5 })];
    const impossible = solve({ bases, region: r });
    expect(impossible.resultType).toBe('failed');
    expect(
      impossible.simplexStatus === 'no_feasible' ||
        impossible.returnCode === 'no_primal_feasible',
    ).toBeTrue();
    expect(impossible.numericalFailure).toBeUndefined();

    const enough = {
      ...r,
      resourceRates: { ...r.resourceRates, iron_ore: rational.one },
    };
    const unbounded = solve({ bases, region: enough });
    expect(unbounded.resultType).toBe('failed');
    expect(unbounded.simplexStatus).toBe('unbounded');
  });

  it('reports a checked warehouse plan as feasible only if one was found before timeout', () => {
    const mine = recipe('iron_ore', {}, { iron_ore: 1 });
    const fast = recipe('fast', { iron_ore: 1 }, { part: 2 });
    const slow = recipe('slow', { iron_ore: 1 }, { part: 1 });
    const environment: EnvironmentModelContext = {
      runs: { gas: recipe('gas', {}, {}) },
      overrides: {},
      fieldCapacity: 25,
      demand: (entry) => (entry.id === fast.id ? { runId: 'gas' } : undefined),
    };
    const a = {
      ...base('A', { part: 1 }),
      objectives: objectives([Items, Maximize, 'part', 1]),
      environmentOverrides: { gas: rational.one },
    };
    // Let GLPK solve the relaxation and the device-off route before interrupting the other branch.
    const simplex = Model.prototype.simplex;
    spyOn(Model.prototype, 'simplex').and.callFake(function (
      this: Model,
      options,
    ) {
      if (
        this.constrs.some(
          (row) => row.name === 'environment-manual-gas' && row.lb === 1,
        )
      )
        return 'time_limit';
      return simplex.call(this, options);
    });
    const plan = (recipes: AdjustedRecipe[]): BasePlanResult =>
      solve({
        bases: [a],
        region: {
          ...resource(region([mine, fast, ...recipes]), 'iron_ore', mine, 2),
          environment,
        },
      });
    const feasible = plan([slow]);
    expect(feasible.returnCode).toBe('time_limit');
    expect(feasible.resultType).toBe('solved');
    expect(feasible.simplexStatus).toBe('feasible');
    close(feasible.bases['A'].warehouse.output['part'], 2);
    const unresolved = plan([]);
    expect(unresolved.returnCode).toBe('time_limit');
    expect(unresolved.resultType).toBe('failed');
  });

  it('uses a manual environment override for a small positive target', () => {
    const product = recipe('product', {}, { product: 1 });
    const gasRun = recipe('gas-run', { gas: 1 }, {});
    const r = region([product], ['gas']);
    const environment: EnvironmentModelContext = {
      runs: { 'gas-run': gasRun },
      overrides: {},
      fieldCapacity: 25,
      demand: (entry) =>
        entry.id === 'product' ? { runId: 'gas-run' } : undefined,
    };
    const tiny = rational(1n, 1000000000n);
    const a = {
      ...base('A', {}),
      targets: { product: tiny },
      environmentOverrides: { 'gas-run': rational.one },
    };
    const result = solve({ bases: [a], region: { ...r, environment } });
    expect(result.resultType).toBe('solved');
    expect(result.bases['A'].warehouse.output['product']?.eq(tiny)).toBeTrue();
    close(result.bases['A'].environmentRuns['gas-run'], 1);
  });

  it('does not silently overproduce a target below the manual activation boundary', () => {
    const product = recipe('product', {}, { product: 1 });
    const gasRun = recipe('gas-run', { gas: 1 }, {});
    const r = region([product], ['gas']);
    const environment: EnvironmentModelContext = {
      runs: { 'gas-run': gasRun },
      overrides: {},
      fieldCapacity: 25,
      demand: (entry) =>
        entry.id === 'product' ? { runId: 'gas-run' } : undefined,
    };
    const tiny = rational(1n, 10000000000000n);
    const a = {
      ...base('A', {}),
      targets: { product: tiny },
      environmentOverrides: { 'gas-run': rational.one },
    };
    const result = solve({ bases: [a], region: { ...r, environment } });
    if (result.resultType === 'solved') {
      expect(
        result.bases['A'].warehouse.output['product']?.eq(tiny),
      ).toBeTrue();
      close(result.bases['A'].environmentRuns['gas-run'], 1);
    } else expect(result.resultType).toBe('failed');
  });

  it('continues other manual branches when a candidate fails material verification', () => {
    const cheap = recipe('cheap', { iron_ore: 0.01 }, { product: 1 });
    const safe = recipe('safe', {}, { product: 1 });
    const run1 = recipe('run-1', { gas: 1 }, {});
    const run2 = recipe('run-2', { gas: 1 }, {});
    run2.cost = rational(2);
    const r = region([cheap, safe], ['gas']);
    const environment: EnvironmentModelContext = {
      runs: { 'run-1': run1, 'run-2': run2 },
      overrides: {},
      fieldCapacity: 25,
      demand: (entry) =>
        entry.id === 'cheap'
          ? { runId: 'run-1' }
          : entry.id === 'safe'
            ? { runId: 'run-2' }
            : undefined,
    };
    const tiny = rational(1n, 1000000000n);
    const a = {
      ...base('A', {}),
      targets: { product: tiny },
      environmentOverrides: { 'run-1': rational.one, 'run-2': rational.one },
    };
    const result = solve({ bases: [a], region: { ...r, environment } });
    expect(result.resultType).toBe('solved');
    expect(result.bases['A'].warehouse.output['product']?.eq(tiny)).toBeTrue();
    expect(result.bases['A'].warehouse.input['iron_ore']).toBeUndefined();
    expect(result.simplexStatus).toBe('feasible');
    close(result.bases['A'].environmentRuns['run-2'], 1);
  });

  it('retains each candidate environment override after an infeasible solve', () => {
    const product = recipe('product', {}, { product: 1 });
    const gasRun = recipe('gas-run', { gas_inert: 1 }, {});
    const r = region([product], ['gas_inert']);
    const environment: EnvironmentModelContext = {
      runs: { 'gas-run': gasRun },
      overrides: {},
      fieldCapacity: 25,
      demand: (entry) =>
        entry.id === 'product' ? { runId: 'gas-run' } : undefined,
    };
    const withEnvironment: BasePlanRegion = {
      ...r,
      environment,
    };
    const initial = createEndfieldState();
    const state = {
      ...initial,
      resourceLimits: { ...initial.resourceLimits, enabled: true },
    };
    const a = {
      ...base('A', { product: 1 }),
      environmentOverrides: { 'gas-run': rational(2) },
    };
    const b = base('B', { product: 1 });
    const result = solve({
      bases: [a, b],
      region: withEnvironment,
      state,
    });
    expect(result.resultType).toBe('failed');
    close(result.bases['A'].environmentRuns['gas-run'], 2);
    close(result.bases['B'].environmentRuns['gas-run'], 0);
    expect(Object.keys(result.bases['B'].environmentRuns)).toEqual(['gas-run']);
  });
});

describe('published locations in the joint base solver', () => {
  beforeAll(async () => {
    await loadModule('glpk.all.wasm');
  });

  it('does not make a Wuling-only pipeline in Valley IV', () => {
    TestBed.configureTestingModule({
      imports: [TestModule],
      providers: [
        endfieldAdjustmentProvider,
        { provide: SettingsStore, useClass: SettingsStore },
      ],
    });
    const settings = TestBed.inject(SettingsStore);
    settings.apply({
      modId: 'aef',
      locationIds: new Set(['tundra', 'jinlong']),
    });
    settings['modDataResource'].set(rawData as unknown as ModData);
    settings['modHashResource'].set(rawHash);
    settings['transferResource'].set(rawTransfer as EndfieldTransferData);
    const plan = TestBed.inject(BasePlanStore);
    const calculation = TestBed.inject(BaseCalculation);
    const id = 'iron_bottle-liquid_water';
    const published = (rawData as unknown as ModData).recipes.find(
      (entry) => entry.id === id,
    );
    expect(published?.locations).toEqual(['jinlong']);
    const solveRegion = (regionId: string): BasePlanResult => {
      const regions = calculation.regions();
      expect(Object.keys(regions)).toEqual([regionId]);
      const region = regions[regionId];
      expect(region.settings.availableRecipeIds.has(id)).toBe(
        regionId === 'jinlong',
      );
      return solveBasePlan({
        solver: TestBed.inject(Solver),
        bases: [base('A', { [id]: 1 / 60 })],
        regionId,
        region: {
          ...region,
          environment: createEndfieldEnvironment(
            region.data,
            (rawData as unknown as ModData).endfield!.environment,
            {},
            region.settings.availableRecipeIds,
          ),
        },
        state: createEndfieldState(),
        glpkAlgorithm: 'simplex',
      });
    };
    plan.selectBase('map01_lv001');
    const tundra = solveRegion('tundra');
    expect(tundra.resultType).toBe('failed');
    plan.selectBase('map02_lv002');
    const jinlong = solveRegion('jinlong');
    expect(jinlong.resultType).toBe('solved');
    expect(
      jinlong.bases['A'].steps.some((step) => step.recipeId === id),
    ).toBeTrue();
  });
});
