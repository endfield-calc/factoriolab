import { computed, inject, resource, Service } from '@angular/core';

import { Rational, rational } from '~/rational/rational';
import { SIMPLEX_CONFIG } from '~/solver/simplex-config';
import { Adjustment } from '~/state/adjustment';
import { ItemsStore } from '~/state/items/items-store';
import { MachinesStore } from '~/state/machines/machines-store';
import { Normalization } from '~/state/normalization';
import type { ObjectiveState } from '~/state/objectives/objective';
import { ObjectiveType } from '~/state/objectives/objective-type';
import { ObjectiveUnit } from '~/state/objectives/objective-unit';
import { PreferencesStore } from '~/state/preferences/preferences-store';
import { RecipesStore } from '~/state/recipes/recipes-store';
import { SettingsStore } from '~/state/settings/settings-store';

import { prepareEndfieldObjectives } from '../adapters/calculation-extension';
import { addEndfieldEnvironmentRecipes } from '../domain/environment';
import { EndfieldStore } from '../state/endfield-store';
import { isBaseObjectiveAvailable } from './base-availability';
import {
  BasePlanStore,
  baseRegions,
  emptyProduction,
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
  private readonly normalization = inject(Normalization);
  private readonly recipes = inject(RecipesStore);
  private readonly settings = inject(SettingsStore);
  private readonly preferences = inject(PreferencesStore);
  private readonly adjustment = inject(Adjustment);
  private readonly simplexConfig = inject(SIMPLEX_CONFIG);

  beltSpeed(itemId: string): Rational {
    if (!this.items.settings()[itemId]?.beltId) return rational.one;
    return this.normalization.normalizeRate({
      id: '',
      targetId: itemId,
      value: rational.one,
      unit: ObjectiveUnit.Belts,
      type: ObjectiveType.Output,
    });
  }

  readonly missingTargets = computed(() => {
    const regionId = this.plan.region();
    const region = this.regions()[regionId];
    if (!region) return [];
    const catalog = this.settings.modData();
    const production = this.plan.production();
    return baseRegions[regionId].flatMap((base) => {
      const missing = new Set<string>();
      return (production[base]?.objectives ?? []).flatMap((row) => {
        const id = row.targetId;
        if (missing.has(id) || isBaseObjectiveAvailable(region, row)) return [];
        missing.add(id);
        const field = row.unit === ObjectiveUnit.Machines ? 'recipes' : 'items';
        const name =
          this.settings.modI18n()?.[field]?.[id] ??
          catalog?.[field].find((entry) => entry.id === id)?.name ??
          id;
        return [{ base, id, name }];
      });
    });
  });

  /** The location filter affects machine choice and recipe adjustment before solving. */
  readonly regions = computed<Record<string, BasePlanRegion>>(() => {
    const raw = this.settings.dataset();
    const catalog = this.settings.endfieldData();
    if (!catalog) return {};
    const state = this.endfield.state();
    const machines = this.machines.settings();
    const items = this.items.settings();
    const id = this.plan.region();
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
      settings,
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
    return { [id]: region };
  });

  private readonly needsTransfer = computed(() => {
    const { transferEnabled, transferSource } = this.endfield.state();
    return transferEnabled && transferSource !== this.plan.region();
  });

  private readonly job = computed<BaseJob | undefined>(() => {
    const state = this.endfield.state();
    if (this.plan.mode() !== 'bases' || this.preferences.paused()) return;
    const transfer = this.needsTransfer()
      ? this.settings.transferData()
      : undefined;
    if (this.needsTransfer() && !transfer) return;
    const regionId = this.plan.region();
    const region = this.regions()[regionId];
    if (!region || this.missingTargets().length) return;
    const production = this.plan.production();
    return {
      wasmUrl: new URL('glpk.all.wasm', document.baseURI).href,
      metadata: this.settings.endfieldData()?.environment,
      bases: baseRegions[regionId].map((id) => {
        const base = production[id] ?? emptyProduction;
        const targets: Record<string, Rational> = {};
        const objectives: ObjectiveState[] = [];
        for (const [index, objective] of base.objectives.entries()) {
          const { targetId, unit, type } = objective;
          const value =
            unit === ObjectiveUnit.Belts && type !== ObjectiveType.Maximize
              ? objective.value.mul(this.beltSpeed(targetId))
              : objective.value;
          if (type === ObjectiveType.Output && unit !== ObjectiveUnit.Machines)
            targets[targetId] = (targets[targetId] ?? rational.zero).add(value);
          else
            objectives.push({
              id: String(index + 1),
              targetId,
              value,
              type,
              unit: unit === ObjectiveUnit.Belts ? ObjectiveUnit.Items : unit,
            });
        }
        return {
          id,
          targets,
          objectives,
          requireMachinesOutput: base.requireMachinesOutput,
          environmentOverrides: base.environmentOverrides,
        };
      }),
      regionId,
      region,
      state,
      glpkAlgorithm: this.preferences.glpkAlgorithm(),
      transfer,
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
      (this.plan.mode() === 'bases' &&
        !this.preferences.paused() &&
        this.missingTargets().length > 0) ||
      this.solution.error() ||
      (this.needsTransfer() && this.settings.transferError());
    return {
      resultType: failed ? 'failed' : 'paused',
      bases: {},
      regions: {},
      transfers: [],
    };
  });
}
