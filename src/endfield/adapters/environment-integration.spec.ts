import { TestBed } from '@angular/core/testing';
import { loadModule } from 'glpk-ts';

import rawData from '/public/data/aef/data.json';
import rawHash from '/public/data/aef/hash.json';
import rawTransfer from '/public/data/aef/transfer.json';
import { ModData } from '~/data/schema/mod-data';
import { endfieldAdjustmentProvider } from '~/endfield/adapters/calculation-extension';
import { EndfieldTransferData } from '~/endfield/domain/transfer';
import { EndfieldStore } from '~/endfield/state/endfield-store';
import { rational } from '~/rational/rational';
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

  it('registers real device recipes only in adjusted data and counts gas in the graph', () => {
    const recipes = TestBed.inject(RecipesStore).adjustedDataset();
    expect(recipes.recipeIds).not.toContain(forge);
    expect(recipes.adjustedRecipe[forge].output['gas_xiranite']).toEqual(
      rational(-1, 10),
    );
    target(formation, 51);
    const result = objectives.matrixResult();
    expect(result.resultType).toBe('solved');
    expect(result.simplexStatus).toBe('feasible');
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

  it('honors manual zero, fractional count and resetting to auto', () => {
    target(formation, 25);
    expect(objectives.matrixResult().environmentRuns?.[forge]).toEqual(
      rational(4),
    );
    endfield.setEnvironmentOverride(forge, rational.zero);
    expect(objectives.matrixResult().environmentRuns?.[forge]).toEqual(
      rational.zero,
    );
    endfield.setEnvironmentOverride(forge, rational(3, 2));
    expect(objectives.matrixResult().environmentRuns?.[forge]).toEqual(
      rational(3, 2),
    );
    endfield.setEnvironmentOverride(forge, undefined);
    expect(objectives.matrixResult().environmentRuns?.[forge]).toEqual(
      rational(4),
    );
  });

  it('preserves a manual device count and the exact 1e-9 machine target', () => {
    const tiny = rational(1n, 1000000000n);
    endfield.setEnvironmentOverride(forge, rational(3, 2));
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
    expect(result.resultType).toBe('solved');
    expect(result.environmentRuns?.[forge]).toEqual(rational(3, 2));
    expect(
      result.steps.find((step) => step.recipeObjectiveId === '1')?.machines,
    ).toEqual(tiny);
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
});
