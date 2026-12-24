import {
  ApplicationRef,
  createEnvironmentInjector,
  EnvironmentInjector,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { loadModule, type MIP, Model, type Simplex } from 'glpk-ts';

import rawData from '/public/data/aef/data.json';
import rawHash from '/public/data/aef/hash.json';
import rawTransfer from '/public/data/aef/transfer.json';
import { ModData } from '~/data/schema/mod-data';
import { endfieldAdjustmentProvider } from '~/endfield/adapters/calculation-extension';
import { BasePlanStore } from '~/endfield/bases/base-plan';
import { DRAFT_WORKER, runDraftJob } from '~/endfield/bases/base-worker-client';
import { ovenId } from '~/endfield/domain/model';
import { EndfieldTransferData } from '~/endfield/domain/transfer';
import { EndfieldStore } from '~/endfield/state/endfield-store';
import { rational } from '~/rational/rational';
import type { SimplexResult } from '~/solver/simplex-result';
import { ObjectiveType } from '~/state/objectives/objective-type';
import { ObjectiveUnit } from '~/state/objectives/objective-unit';
import { ObjectivesStore } from '~/state/objectives/objectives-store';
import { PreferencesStore } from '~/state/preferences/preferences-store';
import { RecipesStore } from '~/state/recipes/recipes-store';
import { SettingsStore } from '~/state/settings/settings-store';
import { TestModule } from '~/tests/test-module';

const forge = 'environment_run_magic_spawner_2';
const inert = 'environment_run_vaporizer_1_gas_inert';
const formation = 'formation_magic_ming_item_copper_ming_4';
const gasRecipe = 'gas_copper_enr-gas_inert';

describe('Endfield environment integration', () => {
  const data = rawData as unknown as ModData;
  let settings: SettingsStore;
  let objectives: ObjectivesStore;
  let endfield: EndfieldStore;

  beforeAll(async () => {
    await loadModule('glpk.all.wasm');
  });
  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [TestModule],
      providers: [
        endfieldAdjustmentProvider,
        { provide: SettingsStore, useClass: SettingsStore },
      ],
    });
    settings = TestBed.inject(SettingsStore);
    settings.apply({
      modId: 'aef',
      locationIds: new Set(['tundra', 'jinlong']),
    });
    settings['modDataResource'].set(data);
    settings['modHashResource'].set(rawHash);
    settings['transferResource'].set(rawTransfer as EndfieldTransferData);
    TestBed.inject(PreferencesStore).apply({
      paused: false,
      glpkAlgorithm: 'simplex',
    });
    objectives = TestBed.inject(ObjectivesStore);
    endfield = TestBed.inject(EndfieldStore);
  });

  function target(id: string, count: number): void {
    objectives.set({
      1: {
        id: '1',
        targetId: id,
        type: ObjectiveType.Output,
        unit: ObjectiveUnit.Machines,
        value: rational(count),
      },
    });
  }

  it('cancels replaced formation jobs and ignores their late replies', async () => {
    const jobs: {
      signal: AbortSignal;
      resolve: (result: SimplexResult) => void;
    }[] = [];
    const worker: typeof runDraftJob = (job, signal) => {
      structuredClone(job);
      const { promise, resolve } = Promise.withResolvers<SimplexResult>();
      jobs.push({ signal, resolve });
      return promise;
    };
    const injector = createEnvironmentInjector(
      [ObjectivesStore, { provide: DRAFT_WORKER, useValue: worker }],
      TestBed.inject(EnvironmentInjector),
    );
    try {
      objectives = injector.get(ObjectivesStore);
      settings.apply({ locationIds: new Set(['tundra']) });
      target('originium_ore', 1);
      TestBed.tick();
      expect(objectives.matrixResult().resultType).toBe('solved');
      expect(jobs.length).toBe(0);
      settings.apply({ locationIds: new Set(['jinlong']) });
      target(formation, 25);
      TestBed.tick();
      expect(objectives.calculating()).toBeTrue();
      expect(objectives.message()).toBeUndefined();
      target(formation, 26);
      TestBed.tick();
      expect(jobs[0].signal.aborted).toBeTrue();
      jobs[1].resolve({ steps: [], resultType: 'solved' });
      jobs[0].resolve({ steps: [], resultType: 'failed' });
      await TestBed.inject(ApplicationRef).whenStable();
      expect(objectives.matrixResult().resultType).toBe('solved');
      expect(objectives.calculating()).toBeFalse();

      endfield.setEnvironmentOverride(forge, rational(8));
      TestBed.tick();
      expect(objectives.matrixResult().environmentRuns?.[forge]).toEqual(
        rational(8),
      );
      const preferences = TestBed.inject(PreferencesStore);
      preferences.apply({ paused: true });
      TestBed.tick();
      expect(jobs[2].signal.aborted).toBeTrue();
      expect(objectives.matrixResult().resultType).toBe('paused');
      preferences.apply({ paused: false });
      TestBed.tick();
      TestBed.inject(BasePlanStore).apply({ mode: 'bases' });
      TestBed.tick();
      expect(jobs[3].signal.aborted).toBeTrue();
    } finally {
      injector.destroy();
    }
  });

  it('restores exact gas rates from the replacement draft worker after an array edit', async () => {
    const injector = createEnvironmentInjector(
      [ObjectivesStore, { provide: DRAFT_WORKER, useValue: runDraftJob }],
      TestBed.inject(EnvironmentInjector),
    );
    try {
      objectives = injector.get(ObjectivesStore);
      settings.apply({ locationIds: new Set(['jinlong']) });
      target(formation, 25);
      TestBed.tick();
      expect(objectives.calculating()).toBeTrue();
      target(formation, 51);
      TestBed.tick();
      await TestBed.inject(ApplicationRef).whenStable();
      const result = objectives.matrixResult();
      expect(result.resultType).toBe('solved');
      expect(result.environmentRuns?.[forge]).toEqual(rational(8));
      const step = result.steps.find((entry) => entry.recipeId === forge)!;
      expect(step.recipe!.output['gas_xiranite'].mul(step.machines!)).toEqual(
        rational(-4, 5),
      );
    } finally {
      injector.destroy();
    }
  });

  it('registers real device recipes only in adjusted data and counts gas in the graph', () => {
    const recipes = TestBed.inject(RecipesStore).adjustedDataset();
    expect(recipes.recipeIds).not.toContain(forge);
    expect(recipes.adjustedRecipe[forge].output['gas_xiranite']).toEqual(
      rational(-1, 10),
    );
    target(formation, 51);
    const result = objectives.matrixResult();
    expect(result.resultType).toBe('solved');
    // The count rows use the same bounds during search and validation.
    expect(result.simplexStatus).toBeUndefined();
    expect(result.environmentRuns?.[forge]).toEqual(rational(8));
    const device = result.steps.find((step) => step.recipeId === forge)!;
    expect(device.machines).toEqual(rational(8));
    expect(
      device
        .recipe!.in['gas_xiranite']!.mul(device.machines!)
        .div(device.recipe!.time)
        .mul(rational(60)),
    ).toEqual(rational(48));
    expect(
      objectives.steps().find((step) => step.recipeId === forge)?.recipeSettings
        ?.machineId,
    ).toBe('magic_spawner_2');
    expect(objectives.totals().machines['magic_spawner_2'].total).toEqual(
      rational(8),
    );
  });

  it('prices virtual devices using the normal machine and footprint weights', () => {
    const current = settings.settings();
    settings.apply({
      costs: {
        ...current.costs,
        machine: rational(2),
        footprint: rational.one,
      },
    });
    const recipes = TestBed.inject(RecipesStore);
    expect(recipes.adjustedDataset().adjustedRecipe[forge].cost).toEqual(
      rational(50),
    );
    expect(recipes.adjustedDataset().adjustedRecipe[inert].cost).toEqual(
      rational(18),
    );
    settings.apply({
      costs: { ...settings.settings().costs, footprint: rational.zero },
    });
    expect(recipes.adjustedDataset().adjustedRecipe[forge].cost).toEqual(
      rational(2),
    );
  });

  it('treats the manual count as an upper bound and charges the fixed count', () => {
    target(formation, 25);
    expect(objectives.matrixResult().environmentRuns?.[forge]).toEqual(
      rational(4),
    );
    endfield.setEnvironmentOverride(forge, rational.zero);
    expect(objectives.matrixResult().resultType).toBe('failed');
    endfield.setEnvironmentOverride(forge, rational(3, 2));
    expect(objectives.matrixResult().resultType).toBe('failed');
    endfield.setEnvironmentOverride(forge, rational(9, 2));
    const manual = objectives.matrixResult();
    expect(manual.resultType).toBe('solved');
    expect(manual.environmentRuns?.[forge]).toEqual(rational(9, 2));
    const device = manual.steps.find((step) => step.recipeId === forge)!;
    expect(
      device
        .recipe!.in['gas_xiranite']!.mul(device.machines!)
        .div(device.recipe!.time)
        .mul(rational(60)),
    ).toEqual(rational(27));
    endfield.setEnvironmentOverride(forge, undefined);
    expect(objectives.matrixResult().environmentRuns?.[forge]).toEqual(
      rational(4),
    );
  });

  it('rejects a fractional formation position without silently rounding it', () => {
    const tiny = rational(1n, 1000000000n);
    endfield.setEnvironmentOverride(forge, rational(5));
    objectives.set({
      1: {
        id: '1',
        targetId: formation,
        type: ObjectiveType.Output,
        unit: ObjectiveUnit.Machines,
        value: tiny,
      },
    });
    const result = objectives.matrixResult();
    expect(result.resultType).toBe('failed');
  });

  it('keeps the exact demand when 24 positions suffice and rounds only when needed', () => {
    settings.apply({
      locationIds: new Set(['jinlong']),
      excludedRecipeIds: new Set(
        data.recipes
          .filter(
            (entry) =>
              entry.flags?.includes('formation') && entry.id !== formation,
          )
          .map((entry) => entry.id),
      ),
    });
    const demand = (rate: number): void => {
      objectives.set({
        1: {
          id: '1',
          targetId: 'copper_ming',
          type: ObjectiveType.Output,
          unit: ObjectiveUnit.Items,
          value: rational(rate),
        },
      });
    };
    demand(144);
    const exact = objectives.matrixResult();
    expect(exact.resultType).toBe('solved');
    expect(
      exact.steps.find((step) => step.recipeId === formation)?.machines,
    ).toEqual(rational(24));
    expect(exact.environmentRuns?.[forge]).toEqual(rational(4));
    expect(
      objectives.steps().find((step) => step.itemId === 'copper_ming')
        ?.surplus ?? rational.zero,
    ).toEqual(rational.zero);

    demand(145);
    const rounded = objectives.matrixResult();
    expect(rounded.resultType).toBe('solved');
    expect(
      rounded.steps.find((step) => step.recipeId === formation)?.machines,
    ).toEqual(rational(25));
    expect(
      objectives
        .steps()
        .find((step) => step.itemId === 'copper_ming')
        ?.surplus?.toNumber(),
    ).toBeCloseTo(5, 9);

    endfield.setEnvironmentOverride(forge, rational(3));
    expect(objectives.matrixResult().resultType).toBe('failed');
  });

  it('lays out the shared copper plan and respects a manual furnace limit', () => {
    settings.apply({ locationIds: new Set(['jinlong']) });
    objectives.set({
      1: {
        id: '1',
        targetId: 'magic_balancer_1-copper_enr',
        type: ObjectiveType.Output,
        unit: ObjectiveUnit.Machines,
        value: rational(5, 2),
      },
      2: {
        id: '2',
        targetId: 'copper_hui_cmpt',
        type: ObjectiveType.Output,
        unit: ObjectiveUnit.Machines,
        value: rational(3),
      },
      3: {
        id: '3',
        targetId: 'copper_ming_cmpt',
        type: ObjectiveType.Output,
        unit: ObjectiveUnit.Machines,
        value: rational(2),
      },
    });
    const automatic = objectives.matrixResult();
    expect(automatic.resultType).toBe('solved');
    expect(automatic.environmentRuns?.[forge]).toEqual(rational(7));
    for (const step of automatic.steps.filter((entry) =>
      entry.recipeId?.startsWith('formation_'),
    ))
      expect(step.machines?.isInteger()).toBeTrue();

    endfield.setEnvironmentOverride(forge, rational(6));
    expect(objectives.matrixResult().resultType).toBe('failed');
    endfield.setEnvironmentOverride(forge, rational(8));
    const manual = objectives.matrixResult();
    expect(manual.resultType).toBe('solved');
    expect(manual.environmentRuns?.[forge]).toEqual(rational(8));
    const device = manual.steps.find((step) => step.recipeId === forge)!;
    expect(
      device
        .recipe!.in['gas_xiranite']!.mul(device.machines!)
        .div(device.recipe!.time)
        .mul(rational(60)),
    ).toEqual(rational(48));
    endfield.setEnvironmentOverride(forge, undefined);
    expect(objectives.matrixResult().environmentRuns?.[forge]).toEqual(
      rational(7),
    );

    settings.apply({
      locationIds: new Set(['tundra', 'jinlong']),
      excludedItemIds: new Set(['carbon_mtl', 'originium_enr_powder']),
    });
    const shared = objectives.matrixResult();
    expect(shared.resultType).toBe('solved');
    expect(shared.environmentRuns?.[forge]).toEqual(rational(7));
    for (const step of shared.steps.filter((entry) => entry.machines != null)) {
      expect(step.machines!.gte(rational.zero))
        .withContext(
          `Negative machine count for ${step.recipeId ?? step.itemId ?? 'unknown'}`,
        )
        .toBeTrue();
    }

    let boundedRefinement = false;
    let integerSolveFinished = false;
    const intopt = Model.prototype.intopt;
    spyOn(Model.prototype, 'intopt').and.callFake(function (
      this: Model,
      options?: MIP.Options,
    ): MIP.ReturnCode {
      const result = intopt.call(this, options);
      integerSolveFinished = true;
      return result;
    });
    const simplex = Model.prototype.simplex;
    spyOn(Model.prototype, 'simplex').and.callFake(function (
      this: Model,
      options?: Simplex.Options,
    ): Simplex.ReturnCode {
      const integers = this.vars.filter((variable) =>
        ['integer', 'binary'].includes(variable.type),
      );
      if (
        integerSolveFinished &&
        integers.length > 0 &&
        integers.every(
          (variable) => variable.lb != null && variable.lb === variable.ub,
        ) &&
        options?.limitTime != null &&
        Number.isFinite(options.limitTime) &&
        options.limitTime >= 0
      )
        boundedRefinement = true;
      integerSolveFinished = false;
      return simplex.call(this, options);
    });
    endfield.apply({
      resourceLimits: {
        enabled: true,
        rates: {
          originium_ore: rational.zero,
          quartz_sand: rational.zero,
          iron_ore: rational.zero,
          copper_ore: rational(10),
          gas_xiranite: rational(4, 5),
          gas_inert: rational.zero,
        },
      },
    });
    const supplied = objectives.matrixResult();
    expect(supplied.resultType).toBe('solved');
    expect(supplied.environmentRuns?.[forge]).toEqual(rational(7));
    const copper = supplied.steps.find(
      (step) => step.recipeObjectiveId === 'ef:resource:copper_ore',
    );
    const gas = supplied.steps.find(
      (step) => step.recipeObjectiveId === 'ef:resource:gas_xiranite',
    );
    expect(copper?.items?.toNumber()).toBeCloseTo(10, 9);
    expect(gas?.items?.toNumber()).toBeCloseTo(4 / 5, 9);
    expect(gas?.surplus?.toNumber()).toBeCloseTo(1 / 10, 9);
    expect(boundedRefinement).toBeTrue();
  });

  it('does not apply a saved Wuling furnace target to the Valley IV calculation', () => {
    endfield.setEnvironmentOverride(forge, rational(1));
    settings.apply({ locationIds: new Set(['tundra']) });
    objectives.set({
      1: {
        id: '1',
        targetId: 'iron_nugget',
        type: ObjectiveType.Output,
        unit: ObjectiveUnit.Items,
        value: rational(60),
      },
    });
    const tundra = objectives.matrixResult();
    expect(tundra.resultType).toBe('solved');
    expect(tundra.environmentRuns?.[forge]).toBeUndefined();
    expect(tundra.steps.some((step) => step.recipeId === forge)).toBeFalse();
    expect(endfield.state().environmentOverrides[forge]).toEqual(rational.one);

    settings.apply({ locationIds: new Set(['jinlong']) });
    target(formation, 1);
    expect(objectives.matrixResult().resultType).toBe('failed');
    endfield.setEnvironmentOverride(forge, undefined);
    expect(objectives.matrixResult().environmentRuns?.[forge]).toEqual(
      rational(4),
    );
  });

  it('limits liquid, gas and enabled gas-environment recipes to Wuling', () => {
    const recipes = [
      'liquid_water',
      'gas_inert',
      'gas_xiranite',
      gasRecipe,
      'xiranite_powder-carbon_mtl',
      'activity_copper_poly_gas',
    ];
    endfield.apply({ activityModes: { limited_formula_2: 1790107200000 } });
    settings.apply({ locationIds: new Set(['tundra']) });
    for (const id of recipes) {
      expect(settings.settings().availableRecipeIds.has(id))
        .withContext(`Valley IV: ${id}`)
        .toBeFalse();
    }
    settings.apply({ locationIds: new Set(['jinlong']) });
    for (const id of recipes) {
      expect(settings.settings().availableRecipeIds.has(id))
        .withContext(`Wuling: ${id}`)
        .toBeTrue();
    }
    settings.apply({ locationIds: new Set(['tundra']) });
    for (const id of recipes) {
      expect(settings.settings().availableRecipeIds.has(id))
        .withContext(`Valley IV after switching back: ${id}`)
        .toBeFalse();
    }
  });

  it('keeps saved disperser and activity settings dormant outside Wuling', () => {
    endfield.apply({ activityModes: { limited_formula_2: 1790107200000 } });
    endfield.setEnvironmentOverride(inert, rational.one);
    settings.apply({ locationIds: new Set(['tundra']) });
    for (const id of [gasRecipe, 'activity_copper_poly_gas']) {
      target(id, 1);
      const unavailable = objectives.matrixResult();
      expect(unavailable.resultType).withContext(id).toBe('failed');
      expect(
        unavailable.steps.some((step) => step.recipeId === inert),
      ).toBeFalse();
      expect(
        unavailable.steps.some((step) => step.recipeId === id),
      ).toBeFalse();
    }
    expect(endfield.state().environmentOverrides[inert]).toEqual(rational.one);

    settings.apply({ locationIds: new Set(['jinlong']) });
    for (const id of [gasRecipe, 'activity_copper_poly_gas']) {
      target(id, 1);
      const available = objectives.matrixResult();
      expect(available.resultType).withContext(id).toBe('solved');
      expect(available.environmentRuns?.[inert]).toEqual(rational.one);
    }
  });

  it('does not let an explicit unavailable recipe input provide a Valley IV machine', () => {
    settings.apply({ locationIds: new Set(['tundra']) });
    endfield.setEnvironmentOverride(inert, rational.one);
    const output = {
      id: '2',
      targetId: 'gas_copper_enr',
      type: ObjectiveType.Output,
      unit: ObjectiveUnit.Items,
      value: rational(60),
    };
    objectives.set({ 2: output });
    const baseline = objectives.matrixResult();
    expect(baseline.resultType).toBe('solved');
    objectives.set({
      1: {
        id: '1',
        targetId: gasRecipe,
        type: ObjectiveType.Input,
        unit: ObjectiveUnit.Machines,
        value: rational.one,
      },
      2: output,
    });
    const tundra = objectives.matrixResult();
    expect(tundra.resultType).toBe('solved');
    expect(tundra.cost).toEqual(baseline.cost);
    expect(
      tundra.steps.some((step) => step.recipeId === gasRecipe),
    ).toBeFalse();
    expect(tundra.steps.some((step) => step.recipeId === inert)).toBeFalse();

    objectives.set({
      1: {
        id: '1',
        targetId: 'gas_copper_enr',
        type: ObjectiveType.Input,
        unit: ObjectiveUnit.Items,
        value: rational(60),
      },
      2: output,
    });
    expect(objectives.matrixResult().cost!.lt(baseline.cost!)).toBeTrue();

    settings.apply({ locationIds: new Set(['jinlong']) });
    objectives.set({
      1: {
        id: '1',
        targetId: gasRecipe,
        type: ObjectiveType.Input,
        unit: ObjectiveUnit.Machines,
        value: rational.one,
      },
      2: output,
    });
    expect(objectives.matrixResult().cost!.lt(baseline.cost!)).toBeTrue();
  });

  it('counts gas dispersers around the four-machine boundary', () => {
    target(gasRecipe, 4);
    expect(objectives.matrixResult().environmentRuns?.[inert]).toEqual(
      rational.one,
    );
    target(gasRecipe, 4.001);
    expect(objectives.matrixResult().environmentRuns?.[inert]).toEqual(
      rational(2),
    );
  });

  it('never reports a solved automatic layout with positive demand and zero devices', () => {
    for (const [recipe, run] of [
      [formation, forge],
      [gasRecipe, inert],
    ]) {
      objectives.set({
        1: {
          id: '1',
          targetId: recipe,
          type: ObjectiveType.Output,
          unit: ObjectiveUnit.Machines,
          value: rational(1n, 100000000n),
        },
      });
      const result = objectives.matrixResult();
      if (result.resultType === 'solved') {
        expect(result.environmentRuns?.[run]?.gt(rational.zero)).toBeTrue();
      } else {
        expect(result.resultType).toBe('failed');
      }
    }
  });

  it('keeps a manual value dormant when another recipe is selected', () => {
    endfield.setEnvironmentOverride(inert, rational(99));
    objectives.set({
      1: {
        id: '1',
        targetId: 'gas_copper_enr',
        type: ObjectiveType.Output,
        unit: ObjectiveUnit.Items,
        value: rational(60),
      },
    });
    const result = objectives.matrixResult();
    expect(result.resultType).toBe('solved');
    expect(result.environmentRuns?.[inert]).toBeUndefined();
    expect(endfield.state().environmentOverrides[inert]).toEqual(rational(99));
    target(gasRecipe, 1);
    expect(objectives.matrixResult().environmentRuns?.[inert]).toEqual(
      rational(99),
    );
  });

  it('never increases automatic forge count to consume surplus gas', () => {
    const current = settings.settings();
    settings.apply({
      requireMachinesOutput: false,
      costs: { ...current.costs, surplus: rational(1000) },
      excludedRecipeIds: new Set(
        data.recipes
          .filter(
            (recipe) =>
              recipe.flags?.includes('formation') && recipe.id !== formation,
          )
          .map((recipe) => recipe.id),
      ),
    });
    objectives.set({
      1: {
        id: '1',
        targetId: formation,
        type: ObjectiveType.Output,
        unit: ObjectiveUnit.Machines,
        value: rational.one,
      },
      2: {
        id: '2',
        targetId: 'gas_xiranite',
        type: ObjectiveType.Output,
        unit: ObjectiveUnit.Machines,
        value: rational(10),
      },
      3: {
        id: '3',
        targetId: formation,
        type: ObjectiveType.Limit,
        unit: ObjectiveUnit.Machines,
        value: rational.zero,
      },
    });
    const result = objectives.matrixResult();
    expect(result.resultType).toBe('solved');
    expect(result.environmentRuns?.[forge]).toEqual(rational(4));
  });

  it('discovers another environment through the forge gas production chain', () => {
    const excluded = new Set(
      data.recipes
        .filter((recipe) => {
          if (recipe.id === 'xiranite_powder-carbon_mtl') return false;
          return (
            recipe.id === 'gas_xiranite' ||
            recipe.id === 'phase_trans_1-gas_xiranite' ||
            !!recipe.out?.['xiranite_powder']
          );
        })
        .map((recipe) => recipe.id),
    );
    settings.apply({ excludedRecipeIds: excluded });
    target(formation, 1);
    const result = objectives.matrixResult();
    expect(result.resultType).toBe('solved');
    expect(result.environmentRuns?.[forge]).toEqual(rational(4));
    expect(result.environmentRuns?.[inert]?.gt(rational.zero)).toBeTrue();
  });
  function applySharedLimits(transferEnabled: boolean): void {
    endfield.apply({
      resourceLimits: {
        enabled: true,
        rates: {
          originium_ore: rational(10),
          quartz_sand: rational.zero,
          iron_ore: rational(2),
          copper_ore: rational(10),
          gas_xiranite: rational(17, 3),
          gas_inert: rational(9),
        },
      },
      machineLimits: { enabled: true, limits: { [ovenId]: rational(16) } },
      transferEnabled,
      transferSource: 'tundra',
    });
  }

  it('solves shared production targets on load, after edits and with cross-region supply', () => {
    for (const [rate, transfer, cost] of [
      [28, false, 264974.624833],
      [29, false, 266094.098667],
      [30, false, 266484.419],
      [30, true, 260200.807889],
    ] as const) {
      if (rate === 30) settings.apply({ locationIds: new Set(['jinlong']) });
      applySharedLimits(transfer);
      const targets = {
        copper_bright_cube: 60,
        copper_xiranite_ming: rate,
        copper_xiranite_hui: 30,
        proc_battery_6: 3,
        copper_enr2_cmpt: 18,
        xiranite_enr_powder: 24,
      };
      objectives.set(
        Object.fromEntries(
          Object.entries(targets).map(([targetId, value], i) => [
            String(i),
            {
              id: String(i),
              targetId,
              value: rational(value),
              type: ObjectiveType.Output,
              unit: ObjectiveUnit.Items,
            },
          ]),
        ),
      );
      const result = objectives.matrixResult();
      expect(result.resultType).toBe('solved');
      expect(result.environmentRuns?.[forge]).toEqual(rational(14));
      expect(result.cost?.toNumber()).toBeCloseTo(cost, 4);
    }
  });

  it('solves the shared copper component plan within a bounded integer search', () => {
    settings.apply({
      locationIds: new Set(['jinlong']),
      excludedRecipeIds: new Set(['gas_xiranite_enr-gas_inert']),
    });
    applySharedLimits(true);
    objectives.set({
      1: {
        id: '1',
        targetId: 'jinlong_coupon-xiranite_enr_powder',
        type: ObjectiveType.Output,
        unit: ObjectiveUnit.Machines,
        value: rational(5),
      },
      2: {
        id: '2',
        targetId: 'jinlong_coupon-copper_enr2_cmpt',
        type: ObjectiveType.Output,
        unit: ObjectiveUnit.Machines,
        value: rational(2),
      },
      3: {
        id: '3',
        targetId: 'magic_balancer_1-xiranite_enr_powder',
        type: ObjectiveType.Output,
        unit: ObjectiveUnit.Machines,
        value: rational(5),
      },
      4: {
        id: '4',
        targetId: 'copper_xiranite_ming',
        type: ObjectiveType.Output,
        unit: ObjectiveUnit.Items,
        value: rational(5),
      },
    });

    // Preserve the legacy branching guard independently of CPU speed.
    let nodeLimitReached = false;
    const intopt = Model.prototype.intopt;
    const search = spyOn(Model.prototype, 'intopt').and.callFake(function (
      this: Model,
      options?: MIP.Options,
    ): MIP.ReturnCode {
      return intopt.call(this, {
        ...options,
        callback: (tree) => {
          options?.callback?.(tree);
          if (tree.size.total > 5000) {
            nodeLimitReached = true;
            tree.terminate();
          }
        },
      });
    });
    const result = objectives.matrixResult();
    expect(search).toHaveBeenCalled();
    expect(nodeLimitReached).toBeFalse();
    expect(result.resultType).toBe('solved');
    expect(result.cost?.toNumber()).toBeLessThan(130454.48);
    expect(result.environmentRuns?.[forge]?.gt(rational.zero)).toBeTrue();
    expect(result.environmentRuns?.[forge]?.lte(rational(9))).toBeTrue();
    for (const step of result.steps.filter((entry) =>
      entry.recipeId?.startsWith('formation_'),
    ))
      expect(step.machines?.isInteger()).toBeTrue();
    expect(
      result.steps
        .find((step) => step.itemId === 'copper_xiranite_ming')
        ?.items?.toNumber(),
    ).toBeCloseTo(1 / 12, 9);
  });
});
