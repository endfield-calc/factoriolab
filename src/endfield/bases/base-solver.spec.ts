import { TestBed } from '@angular/core/testing';
import { loadModule } from 'glpk-ts';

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
import { ObjectiveSettings } from '~/state/objectives/objective';
import { ObjectiveType } from '~/state/objectives/objective-type';
import { ObjectiveUnit } from '~/state/objectives/objective-unit';
import { AdjustedDataset } from '~/state/settings/dataset';
import { Settings } from '~/state/settings/settings';
import { initialSettingsState } from '~/state/settings/settings-state';
import { SettingsStore } from '~/state/settings/settings-store';
import { TestModule } from '~/tests/test-module';

import { BaseCalculation } from './base-calculation';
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
      machineRecord: {},
      adjustedRecipe,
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

function base(
  id: string,
  regionId: string,
  targets: Record<string, number>,
): BasePlanBase {
  return {
    id,
    regionId,
    targets: Object.fromEntries(
      Object.entries(targets).map(([key, value]) => [key, rational(value)]),
    ),
    environmentOverrides: {},
  };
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
  const solve = (overrides: Partial<BasePlanInput>): BasePlanResult =>
    solveBasePlan({
      solver,
      bases: [],
      regions: {},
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
      bases: [base('A', 'r', { x: 60 }), base('B', 'r', { y: 40 })],
      regions: { r },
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
      bases: [base('A', 'r', { x: 1 }), base('B', 'r', { y: 1 })],
      regions: { r },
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
      bases: [base('A', 'r', { x: 1 })],
      regions: { r: region([], ['x']) },
    });
    expect(result.resultType).toBe('failed');
  });

  it('preserves a small positive user target in warehouse and native steps', () => {
    const r = region([recipe('make-x', {}, { x: 1 })]);
    const tiny = rational(1n, 1000000000n);
    const target = { ...base('A', 'r', {}), targets: { x: tiny } };
    const result = solve({ bases: [target], regions: { r } });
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
    const b = { ...base('B', 'r', {}), targets: { b: tiny } };
    const result = solve({
      bases: [base('A', 'r', { a: 1 }), b],
      regions: { r },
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
    const b = { ...base('B', 'r', {}), targets: { b: tiny } };
    const result = solve({
      bases: [base('A', 'r', { a: 1 }), b],
      regions: { r },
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
    const a = { ...base('A', 'r', {}), targets: { product: tiny } };
    const noSource = solve({ bases: [a], regions: { r } });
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
      solve({ bases: [manual], regions: { r: { ...r, environment } } })
        .resultType,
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
      const a = { ...base('A', 'r', {}), targets: { a: rational(quota) } };
      const b = { ...base('B', 'r', {}), targets: { b: tiny } };
      const result = solve({ bases: [a, b], regions: { r } });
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
        ...base('A', 'r', {}),
        targets: { a: rational(quota).sub(needed) },
      };
      const b = { ...base('B', 'r', {}), targets: { b: tiny } };
      const result = solve({ bases: [a, b], regions: { r } });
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
        bases: [base('A', 'r', { unavailable: 1 })],
        regions: { r: region([]) },
      }).resultType,
    ).toBe('failed');
    expect(
      solve({
        bases: [base('A', 'r', { unavailable: 0 })],
        regions: { r: region([]) },
      }).resultType,
    ).toBe('skipped');
  });

  it('uses coproducts and does not create materials from a closed cycle', () => {
    const r = region([
      recipe('split', { feed: 1 }, { x: 1, y: 1 }),
      recipe('finish', { y: 1 }, { z: 1 }),
    ]);
    const result = solve({
      bases: [base('A', 'r', { x: 2 }), base('B', 'r', { z: 2 })],
      regions: { r },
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
      bases: [base('A', 'r', { x: 1 }), base('B', 'r', { y: 1 })],
      regions: { r: cycle },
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
        bases: [base('A', 'r', { x: 1 }), base('B', 'r', { y: 1 })],
        regions: { r: lossy },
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
      bases: [base('A', 'r', { iron: 60 }), base('B', 'r', { part: 40 })],
      regions: { r },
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
      ...base('A', 'r', {}),
      targets: { iron_nugget: rational.one },
    };
    const second = {
      ...base('B', 'r', {}),
      targets: { iron_cmpt: rational(2, 3) },
    };
    const result = solve({ bases: [first, second], regions: { r } });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].warehouse.output['iron_nugget'], 1);
    close(result.bases['B'].warehouse.input['iron_nugget'], 2 / 3);
    close(result.regions['r'].inventory['iron_nugget'], 1 / 3);
    close(result.bases['B'].warehouse.output['iron_powder'], 0);
  });

  it('does not import a material for free just because it is made in a different region', () => {
    const raw = recipe('make-x', {}, { x: 1 });
    const product = recipe('finish', { x: 1 }, { product: 1 });
    const a = region([raw], ['product']);
    const b = region([product], ['x']);
    const result = solve({
      bases: [base('B', 'b', { product: 1 })],
      regions: { a, b },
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
      bases: [base('A', 'r', { originium_ore: 6 }), base('empty', 'r', {})],
      regions: { r },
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
    const result = solve({ regions: { r } });
    expect(result.resultType).toBe('solved');
    expect(
      result.regions['r'].supplyWarehouse.output['originium_ore']?.eq(tiny),
    ).toBeTrue();
    expect(result.regions['r'].inventory['originium_ore']?.eq(tiny)).toBeTrue();
  });

  it('debits the source warehouse for the same discrete quantity credited to the destination', () => {
    const ore = recipe('originium_ore', {}, { originium_ore: 1 });
    const output = recipe('finish', { originium_ore: 1 }, { product: 1 });
    const a = resource(region([ore], ['product']), 'originium_ore', ore);
    const b = region([output], ['originium_ore']);
    const initial = createEndfieldState();
    const state = {
      ...initial,
      transferEnabled: true,
      transferSource: 'tundra',
      resourceLimits: {
        enabled: true,
        rates: { ...initial.resourceLimits.rates, originium_ore: rational.one },
      },
    };
    const transfer: EndfieldTransferData = {
      schemaVersion: 1,
      sources: [{ domainId: 'a', locationId: 'tundra', capacity: 3600 }],
      items: [{ itemId: 'originium_ore', value: 1, sourceDomainIds: ['a'] }],
    };
    const result = solve({
      bases: [base('B', 'jinlong', { product: 1 })],
      regions: { tundra: a, jinlong: b },
      state,
      transfer,
    });
    expect(result.resultType).toBe('solved');
    expect(result.transfers.length).toBe(1);
    expect(result.transfers[0]).toEqual({
      from: 'tundra',
      to: 'jinlong',
      itemId: 'originium_ore',
      rate: rational.one,
    });
    close(result.regions['tundra'].supplyWarehouse.output['originium_ore'], 1);
    close(result.regions['tundra'].inventory['originium_ore'], 0);
    close(result.bases['B'].warehouse.input['originium_ore'], 1);
    const noSource = {
      ...a,
      resourceRates: { ...a.resourceRates, originium_ore: rational.zero },
    };
    expect(
      solve({
        bases: [base('B', 'jinlong', { product: 1 })],
        regions: { tundra: noSource, jinlong: b },
        state,
        transfer,
      }).resultType,
    ).toBe('failed');
  });

  it('enforces each region resource quota independently during transfer', () => {
    const ore = recipe('originium_ore', {}, { originium_ore: 1 });
    const product = recipe('finish', { originium_ore: 1 }, { product: 1 });
    const tundra = resource(
      region([ore], ['product']),
      'originium_ore',
      ore,
      2,
    );
    const jinlong = resource(region([ore, product]), 'originium_ore', ore, 3);
    const initial = createEndfieldState();
    const state = {
      ...initial,
      transferEnabled: true,
      transferSource: 'tundra',
    };
    const transfer: EndfieldTransferData = {
      schemaVersion: 1,
      sources: [{ domainId: 'a', locationId: 'tundra', capacity: 3600 }],
      items: [{ itemId: 'originium_ore', value: 1, sourceDomainIds: ['a'] }],
    };
    const result = solve({
      bases: [base('B', 'jinlong', { product: 4 })],
      regions: { tundra, jinlong },
      state,
      transfer,
    });
    expect(result.resultType).toBe('solved');
    close(result.regions['tundra'].supplyWarehouse.output['originium_ore'], 2);
    close(result.regions['jinlong'].supplyWarehouse.output['originium_ore'], 3);
    close(result.transfers[0].rate, 1);
    close(result.regions['tundra'].inventory['originium_ore'], 1);
    close(result.bases['B'].warehouse.input['originium_ore'], 4);
  });

  it('does not start a source-region producer solely to serve a transfer', () => {
    const x = recipe('make-x', { feed: 1 }, { x: 1 });
    const product = recipe('finish', { x: 1 }, { product: 1 });
    const tundra = region([x], ['product']);
    const jinlong = region([product], ['x']);
    const state = {
      ...createEndfieldState(),
      transferEnabled: true,
      transferSource: 'tundra',
    };
    const transfer: EndfieldTransferData = {
      schemaVersion: 1,
      sources: [{ domainId: 'a', locationId: 'tundra', capacity: 3600 }],
      items: [{ itemId: 'x', value: 1, sourceDomainIds: ['a'] }],
    };
    const result = solve({
      bases: [base('idle', 'tundra', {}), base('B', 'jinlong', { product: 1 })],
      regions: { tundra, jinlong },
      state,
      transfer,
    });
    expect(result.resultType).toBe('failed');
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
        bases: [base('A', 'r', { product: 1 })],
        regions: { r: excluded },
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
    const source = resource(
      region([copper, water], ['product']),
      'copper_ore',
      copper,
    );
    const destination = region([product], ['copper_ore']);
    const initial = createEndfieldState();
    const state = {
      ...initial,
      transferEnabled: true,
      transferSource: 'tundra',
      resourceLimits: {
        enabled: true,
        rates: { ...initial.resourceLimits.rates, copper_ore: rational.one },
      },
    };
    const transfer: EndfieldTransferData = {
      schemaVersion: 1,
      sources: [{ domainId: 'a', locationId: 'tundra', capacity: 3600 }],
      items: [{ itemId: 'copper_ore', value: 1, sourceDomainIds: ['a'] }],
    };
    const result = solve({
      bases: [base('idle', 'tundra', {}), base('B', 'jinlong', { product: 1 })],
      regions: { tundra: source, jinlong: destination },
      state,
      transfer,
    });
    expect(result.resultType).toBe('solved');
    expect(result.bases['idle'].steps).toEqual([]);
    expect(
      result.regions['tundra'].supplySteps.some(
        (step) => step.recipeId === 'sewage-treat',
      ),
    ).toBeTrue();
    close(result.regions['tundra'].supplyWarehouse.input['feed'], 1);
    close(result.regions['tundra'].supplyWarehouse.output['copper_ore'], 1);
    close(result.regions['tundra'].external['feed'], 1);
  });

  it('applies the shared water budget once across bases', () => {
    const r = region([
      recipe('sewage-treat', {}, { a: 1 }),
      recipe('sewage-treat-export', {}, { b: 1 }),
    ]);
    expect(
      solve({
        bases: [base('A', 'r', { a: 2 }), base('B', 'r', { b: 1 })],
        regions: { r },
      }).resultType,
    ).toBe('failed');
    expect(
      solve({ bases: [base('A', 'r', { a: 3 })], regions: { r } }).resultType,
    ).toBe('solved');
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
      bases: [base('A', 'r', { a: 1 }), base('B', 'r', { b: 1 })],
      regions: { r },
      state,
    });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].warehouse.output['intermediate'], 1);
    close(result.bases['B'].warehouse.input['intermediate'], 1);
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
      bases: [base('A', 'r', { product: 1 }), base('B', 'r', { product: 1 })],
      regions: { r: withEnvironment },
    });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].environmentRuns['gas-run'], 1);
    close(result.bases['B'].environmentRuns['gas-run'], 1);
    close(result.bases['A'].warehouse.input['gas'], 1);
    close(result.bases['B'].warehouse.input['gas'], 1);
    close(result.regions['r'].external['gas'], 2);
  });

  it('rounds formation positions and counts forges independently in each base', () => {
    const array = formationRecipe('array', {}, { product: 1 });
    const r = formationRegion(region([array], ['fuel']));
    const result = solve({
      bases: [
        base('A', 'r', { product: 0.25 }),
        base('B', 'r', { product: 0.25 }),
      ],
      regions: { r },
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
      bases: [base('A', 'r', { product: 1 })],
      regions: { r },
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
      ...base('B', 'r', { y: 1 }),
      environmentOverrides: { forge: rational(5) },
    };
    const result = solve({
      bases: [base('A', 'r', { x: 1 }), second],
      regions: { r },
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
      regions: { r },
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
      bases: [base('A', 'r', { a: 1 })],
      regions: { r },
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
      ...base('A', 'r', { product: 0.25 }),
      environmentOverrides: { forge: rational.zero },
    };
    const result = solve({ bases: [manual], regions: { r } });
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
      solve({ bases: [manual], regions: { r: withoutAlternative } }).resultType,
    ).toBe('failed');
  });

  it('uses a manual forge count as an independent layout capacity', () => {
    const array = formationRecipe('array', {}, { product: 1 });
    const r = formationRegion(region([array], ['fuel']));
    const manual = {
      ...base('A', 'r', { product: 51 }),
      environmentOverrides: { forge: rational.one },
    };
    expect(solve({ bases: [manual], regions: { r } }).resultType).toBe(
      'failed',
    );
    const sufficient = {
      ...manual,
      environmentOverrides: { forge: rational(2) },
    };
    const result = solve({ bases: [sufficient], regions: { r } });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].environmentRuns['forge'], 2);
    close(result.bases['A'].warehouse.output['product'], 51);
  });

  it('keeps real formation availability and forge use isolated by region', () => {
    const metadata = (rawData as unknown as ModData).endfield!.environment!;
    const array = realRecipe('formation_magic_ming_item_copper_ming_1');
    const ordinary = recipe('ordinary', {}, { widget: 1 });
    const gas = recipe('gas_xiranite', {}, { gas_xiranite: 1 });
    const initial = region([array, ordinary, gas]);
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
    const jinlongIds = new Set([array.id, ordinary.id, gas.id]);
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
      bases: [
        base('A', 'jinlong', { copper_ming: 0.021 }),
        base('B', 'tundra', { widget: 1 }),
      ],
      regions: { jinlong, tundra },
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
    expect(result.bases['B'].environmentRuns).toEqual({});
  });

  it('does not assign a transferred formation product or its forge to the destination', () => {
    const array = formationRecipe('array', {}, { x: 3 });
    const finish = recipe('finish', { x: 1 }, { y: 1 });
    const jinlong = formationRegion(region([array], ['fuel', 'y']));
    const tundra = region([finish], ['x']);
    const state = {
      ...createEndfieldState(),
      transferEnabled: true,
      transferSource: 'jinlong',
    };
    const transfer: EndfieldTransferData = {
      schemaVersion: 1,
      sources: [{ domainId: 'a', locationId: 'jinlong', capacity: 3600 }],
      items: [{ itemId: 'x', value: 1, sourceDomainIds: ['a'] }],
    };
    const result = solve({
      bases: [base('A', 'jinlong', { x: 1 }), base('B', 'tundra', { y: 1 })],
      regions: { jinlong, tundra },
      state,
      transfer,
    });
    expect(result.resultType).toBe('solved');
    close(result.bases['A'].environmentRuns['forge'], 1);
    close(result.transfers[0]?.rate, 1);
    close(result.bases['B'].warehouse.input['x'], 1);
    expect(result.bases['B'].environmentRuns).toEqual({});
    expect(
      result.bases['B'].steps.some((step) => step.recipeId === 'forge'),
    ).toBeFalse();
    close(result.regions['jinlong'].inventory['x'], 2);
  });

  it('checks joint integer feasibility before reporting an unbounded formation model', () => {
    const first = formationRecipe('first-array', {}, { x: 1 });
    first.cost = rational(-10);
    const second = formationRecipe('second-array', { iron_ore: 1 }, { y: 1 });
    const mine = recipe('iron_ore', {}, { iron_ore: 1 });
    const initial = formationRegion(
      resource(region([first, second, mine], ['fuel']), 'iron_ore', mine, 0.5),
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
    const bases = [base('A', 'r', { x: 1 }), base('B', 'r', { y: 0.5 })];
    const impossible = solve({ bases, regions: { r } });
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
    const unbounded = solve({ bases, regions: { r: enough } });
    expect(unbounded.resultType).toBe('failed');
    expect(unbounded.simplexStatus).toBe('unbounded');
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
      ...base('A', 'r', {}),
      targets: { product: tiny },
      environmentOverrides: { 'gas-run': rational.one },
    };
    const result = solve({ bases: [a], regions: { r: { ...r, environment } } });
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
      ...base('A', 'r', {}),
      targets: { product: tiny },
      environmentOverrides: { 'gas-run': rational.one },
    };
    const result = solve({ bases: [a], regions: { r: { ...r, environment } } });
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
      ...base('A', 'r', {}),
      targets: { product: tiny },
      environmentOverrides: { 'run-1': rational.one, 'run-2': rational.one },
    };
    const result = solve({ bases: [a], regions: { r: { ...r, environment } } });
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
      ...base('A', 'r', { product: 1 }),
      environmentOverrides: { 'gas-run': rational(2) },
    };
    const b = base('B', 'r', { product: 1 });
    const result = solve({
      bases: [a, b],
      regions: { r: withEnvironment },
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
    const regions = TestBed.inject(BaseCalculation).regions();
    const id = 'iron_bottle-liquid_water';
    const published = (rawData as unknown as ModData).recipes.find(
      (entry) => entry.id === id,
    );
    expect(published?.locations).toEqual(['jinlong']);
    expect(regions['jinlong'].settings.availableRecipeIds.has(id)).toBeTrue();
    expect(regions['tundra'].settings.availableRecipeIds.has(id)).toBeFalse();
    const withEnvironment = Object.fromEntries(
      Object.entries(regions).map(([regionId, region]) => [
        regionId,
        {
          ...region,
          environment: createEndfieldEnvironment(
            region.data,
            (rawData as unknown as ModData).endfield!.environment,
            {},
            region.settings.availableRecipeIds,
          ),
        },
      ]),
    );
    const solveRegion = (regionId: string): BasePlanResult =>
      solveBasePlan({
        solver: TestBed.inject(Solver),
        bases: [base('A', regionId, { [id]: 1 / 60 })],
        regions: withEnvironment,
        state: createEndfieldState(),
        glpkAlgorithm: 'simplex',
      });
    const tundra = solveRegion('tundra');
    expect(tundra.resultType).toBe('failed');
    const jinlong = solveRegion('jinlong');
    expect(jinlong.resultType).toBe('solved');
    expect(
      jinlong.bases['A'].steps.some((step) => step.recipeId === id),
    ).toBeTrue();
  });
});
