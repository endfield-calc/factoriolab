import { computed, inject, Service } from '@angular/core';

import { addEndfieldEnvironmentRecipes } from '~/endfield/domain/environment';
import { addEndfieldTransferRecipes } from '~/endfield/domain/transfer';
import { EndfieldStore } from '~/endfield/state/endfield-store';
import { Rational, rational } from '~/rational/rational';
import { spread } from '~/utils/object';

import { Adjustment } from '../adjustment';
import { ItemsStore } from '../items/items-store';
import { MachineState } from '../machines/machine-state';
import { MachinesStore } from '../machines/machines-store';
import { Dataset } from '../settings/dataset';
import { Settings } from '../settings/settings';
import { SettingsStore } from '../settings/settings-store';
import { RecordStore } from '../store';
import { RecipeSettings } from './recipe-settings';
import { RecipeState } from './recipe-state';

@Service()
export class RecipesStore extends RecordStore<RecipeState> {
  private readonly adjustment = inject(Adjustment);
  private readonly itemsStore = inject(ItemsStore);
  private readonly machinesStore = inject(MachinesStore);
  private readonly settingsStore = inject(SettingsStore);
  private readonly endfieldStore = inject(EndfieldStore);

  readonly settings = computed(() =>
    this.computeRecipesSettings(
      this.state(),
      this.machinesStore.settings(),
      this.settingsStore.settings(),
      this.settingsStore.dataset(),
    ),
  );

  private readonly adjusted = computed(() => {
    const recipesState = this.settings();
    const itemsState = this.itemsStore.settings();
    const settings = this.settingsStore.settings();
    const data = this.settingsStore.dataset();

    const adjusted = this.adjustment.adjustDataset(
      recipesState,
      itemsState,
      settings,
      data,
    );
    if (data.modId !== 'aef')
      return { data: adjusted, recipeIds: new Set<string>() };
    const transfer = addEndfieldTransferRecipes(
      adjusted,
      settings,
      this.endfieldStore.state(),
      this.settingsStore.transferData(),
    );
    return {
      ...transfer,
      data: addEndfieldEnvironmentRecipes(
        transfer.data,
        this.settingsStore.endfieldData()?.environment,
        settings.costs,
        this.endfieldStore.electric(),
      ),
    };
  });

  readonly adjustedDataset = computed(() => this.adjusted().data);
  readonly transferRecipeIds = computed(() => this.adjusted().recipeIds);

  readonly inserterSpeed = computed(() => {
    const data = this.adjustedDataset();
    const options = this.settingsStore.options();
    const dispRateInfo = this.settingsStore.displayRateInfo();

    return (
      options.inserters
        .map((opt) => opt.value)
        .map<[string, Rational]>((id) => {
          // Calculate items/s for each inserter
          const inserter = data.adjustedInserter[id];
          const rotationsPerSec = inserter.speed.div(rational(360n));
          const speed = rotationsPerSec
            .mul(inserter.stack)
            .mul(dispRateInfo.value);
          return [id, speed];
        })
        // Sort inserter id/speed tuples
        .sort(([_aKey, aSpd], [_bKey, bSpd]) => aSpd.sub(bSpd).toNumber())
        // Map to tuples into record after sorting
        .reduce<Record<string, Rational>>((result, [id, speed]) => {
          result[id] = speed;
          return result;
        }, {})
    );
  });

  computeRecipesSettings(
    state: Record<string, RecipeState>,
    machines: Record<string, MachineState>,
    settings: Settings,
    data: Dataset,
  ): Record<string, RecipeSettings> {
    const result = data.recipeIds
      .map((i) => data.recipeRecord[i])
      .reduce<Record<string, RecipeSettings>>((rec, recipe) => {
        const s: RecipeSettings = spread(state[recipe.id]);
        this.adjustment.computeRecipeSettings(
          s,
          recipe,
          machines,
          settings,
          data,
        );

        rec[recipe.id] = s;
        return rec;
      }, {});
    for (const run of this.settingsStore.endfieldData()?.environment?.runs ??
      [])
      result[run.id] = { machineId: run.machineId };
    return result;
  }
}
