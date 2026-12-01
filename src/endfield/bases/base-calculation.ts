import { computed, inject, resource, Service } from '@angular/core';

import { SIMPLEX_CONFIG } from '~/solver/simplex-config';
import { Adjustment } from '~/state/adjustment';
import { ItemsStore } from '~/state/items/items-store';
import { MachinesStore } from '~/state/machines/machines-store';
import { PreferencesStore } from '~/state/preferences/preferences-store';
import { RecipesStore } from '~/state/recipes/recipes-store';
import { SettingsStore } from '~/state/settings/settings-store';

import { prepareEndfieldObjectives } from '../adapters/calculation-extension';
import { addEndfieldEnvironmentRecipes } from '../domain/environment';
import { EndfieldStore } from '../state/endfield-store';
import {
  baseIds,
  BasePlanStore,
  emptyProduction,
  regionIds,
  regionOf,
  regionResourceRates,
} from './base-plan';
import type { BasePlanRegion, BasePlanResult } from './base-solver';
import { runBaseJob } from './base-worker-client';
import type { BaseJob } from './base-worker-data';

@Service()
export class BaseCalculation {
  private readonly plan = inject(BasePlanStore);
  private readonly endfield = inject(EndfieldStore);
  private readonly items = inject(ItemsStore);
  private readonly machines = inject(MachinesStore);
  private readonly recipes = inject(RecipesStore);
  private readonly settings = inject(SettingsStore);
  private readonly preferences = inject(PreferencesStore);
  private readonly adjustment = inject(Adjustment);
  private readonly simplexConfig = inject(SIMPLEX_CONFIG);

  readonly missingTargets = computed(() => {
    const data = this.settings.dataset();
    const catalog = this.settings.modData();
    const production = this.plan.production();
    return baseIds.flatMap((base) =>
      Object.entries(production[base]?.targets ?? {}).flatMap(([id, rate]) =>
        rate.nonzero() && !data.itemRecord[id]
          ? [
              {
                base,
                id,
                name:
                  this.settings.modI18n()?.items?.[id] ??
                  catalog?.items.find((item) => item.id === id)?.name ??
                  id,
              },
            ]
          : [],
      ),
    );
  });

  /** The location filter affects machine choice and recipe adjustment before solving. */
  readonly regions = computed<Record<string, BasePlanRegion>>(() => {
    const raw = this.settings.dataset();
    const catalog = this.settings.endfieldData();
    if (!catalog) return {};
    const state = this.endfield.state();
    const machines = this.machines.settings();
    const items = this.items.settings();
    return Object.fromEntries(
      regionIds.map((id) => {
        const settings = this.settings.settingsForRegion(id);
        const recipeSettings = this.recipes.computeRecipesSettings(
          this.recipes.state(),
          machines,
          settings,
          raw,
        );
        const data = addEndfieldEnvironmentRecipes(
          this.adjustment.adjustDataset(recipeSettings, items, settings, raw),
          catalog.environment,
          settings.costs,
          this.endfield.electric(),
        );
        const domain = catalog.domains.find((d) => d.locationId === id);
        const resourceRates = regionResourceRates(
          domain,
          this.plan.resourceOverrides()[id],
        );
        const fixed = prepareEndfieldObjectives(
          { ...state, resourceLimits: { enabled: true, rates: resourceRates } },
          (objective) =>
            this.adjustment.adjustObjective(
              objective,
              items,
              recipeSettings,
              machines,
              settings,
              data,
            ),
          this.settings.displayRateInfo().value,
        );
        const mineIds = new Set(domain?.mineSummary.map((mine) => mine.itemId));
        const region: BasePlanRegion = {
          data,
          settings,
          recipeSettings,
          fixed,
          mineIds,
          resourceRates,
        };
        return [id, region];
      }),
    );
  });

  private readonly job = computed<BaseJob | undefined>(() => {
    const state = this.endfield.state();
    if (this.plan.mode() !== 'bases' || this.preferences.paused()) return;
    if (state.transferEnabled && !this.settings.transferData()) return;
    const regions = this.regions();
    if (!Object.keys(regions).length) return;
    const production = this.plan.production();
    return {
      wasmUrl: new URL('glpk.all.wasm', document.baseURI).href,
      metadata: this.settings.endfieldData()?.environment,
      bases: baseIds.map((id) => ({
        id,
        regionId: regionOf(id),
        ...(production[id] ?? emptyProduction),
      })),
      regions,
      state,
      glpkAlgorithm: this.preferences.glpkAlgorithm(),
      transfer: this.settings.transferData(),
      simplexConfig: this.simplexConfig,
    };
  });

  private readonly solution = resource({
    // A null request cancels the previous worker when pausing or leaving bases.
    params: () => this.job() ?? null,
    loader: ({ params, abortSignal }) =>
      params ? runBaseJob(params, abortSignal) : Promise.resolve(undefined),
  });
  readonly calculating = computed(
    () => !!this.job() && this.solution.isLoading(),
  );
  readonly workerError = this.solution.error;
  readonly result = computed<BasePlanResult>(() => {
    if (this.solution.hasValue()) return this.solution.value();
    const failed =
      this.solution.error() ??
      (this.endfield.state().transferEnabled && this.settings.transferError());
    return {
      resultType: failed ? 'failed' : 'paused',
      bases: {},
      regions: {},
      transfers: [],
    };
  });
}
