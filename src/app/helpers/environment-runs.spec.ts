import { TestBed } from '@angular/core/testing';
import { data } from 'src/data';
import aef from 'src/data/aef/data.json';
import zh from 'src/data/aef/i18n/zh.json';

import { Language } from '~/models/enum/language';
import { Mod } from '~/models/mod';
import { rational } from '~/models/rational';
import { RecipeService } from '~/services/recipe.service';
import { ItemsService } from '~/store/items.service';
import { MachinesService } from '~/store/machines.service';
import { RecipesService } from '~/store/recipes.service';
import {
  initialSettingsState,
  SettingsService,
} from '~/store/settings.service';
import { TestModule } from '~/tests';

import {
  environmentDemand,
  environmentRunIds,
  environmentSplitFurnace,
} from './environment-runs';

describe('Endfield environment data', () => {
  it('uses the live catalog and keeps device operations out of pickers and general gas disposal', () => {
    TestBed.configureTestingModule({ imports: [TestModule] });
    const settingsSvc = TestBed.inject(SettingsService);
    const info = data.mods.find((mod) => mod.id === 'aef')!;
    const mod = { ...info, ...aef } as unknown as Mod;
    const defaults = settingsSvc.computeDefaults(
      mod,
      initialSettingsState.preset,
    );
    const base = settingsSvc.computeDataset(
      mod,
      undefined,
      zh,
      info.game,
      defaults,
      Language.Chinese,
    );
    const settings = settingsSvc.computeSettings(
      initialSettingsState,
      defaults,
      base,
    );
    const items = TestBed.inject(ItemsService).computeItemsSettings(
      {},
      settings,
      base,
    );
    const machines = TestBed.inject(MachinesService).computeMachinesSettings(
      {},
      settings,
      base,
    );
    const recipes = TestBed.inject(RecipesService).computeRecipesSettings(
      {},
      machines,
      settings,
      base,
    );
    const adjusted = TestBed.inject(RecipeService).adjustDataset(
      recipes,
      items,
      settings,
      base,
    );

    const demands = base.recipeIds.map((id) =>
      environmentDemand(base.recipeEntities[id]),
    );
    expect(demands.filter((d) => d && !d.formation).length).toBe(4);
    expect(demands.filter((d) => d?.formation).length).toBe(20);
    for (const demand of demands) {
      if (demand?.formation)
        expect(base.machineEntities[demand.formation.id].size).toEqual([1, 1]);
    }
    expect(environmentDemand(base.recipeEntities['gas_inert'])).toBeUndefined();
    expect(new Set(environmentRunIds)).toEqual(new Set([
      'environment_run_vaporizer_1_gas_inert',
      'environment_run_vaporizer_1_gas_acid',
      environmentSplitFurnace,
    ]));
    expect(base.recipeEntities['environment_run_magic_spawner_1']).toBeUndefined();
    expect(adjusted.adjustedRecipe['environment_run_magic_spawner_1']).toBeUndefined();
    for (const id of environmentRunIds) {
      const recipe = adjusted.adjustedRecipe[id];
      const fuel = Object.keys(recipe.in)[0];
      expect(recipe.out).toEqual({});
      expect(recipe.output[fuel].mul(rational(60n))).toEqual(rational(-6n));
      expect(base.machineEntities[recipe.producers[0]].speed).toEqual(
        rational.one,
      );
      expect(recipes[id].machineId).toBe(recipe.producers[0]);
      expect(settings.availableRecipeIds.has(id)).toBeFalse();
      expect(adjusted.itemAvailableIoRecipeIds[fuel]).not.toContain(id);
      expect(base.iconEntities[id]).toBeDefined();
    }
    expect(base.itemEntities['magic_spawner_2'].name).toBe('分影明晦炉');
    expect(base.machineEntities['magic_spawner_2'].size).toEqual([5, 5]);
  });
});
