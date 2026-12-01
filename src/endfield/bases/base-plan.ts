import { computed, Service } from '@angular/core';

import { Rational, rational } from '~/rational/rational';
import { Store } from '~/state/store';

import type { EndfieldDomain } from '../domain/game-data';
import { ResourceId, resourceIds } from '../domain/model';

// Stable industrial sites from FactoryMainRegionTable, grouped by DomainDataTable.
// The IDs in shared plans refer to core construction maps, independently of settlements.
export const baseRegions = {
  tundra: ['map01_lv001', 'map01_lv002', 'map01_lv005', 'map01_lv007'],
  jinlong: [
    'map02_lv002',
    'map02_lv001',
    'map02_lv004',
    'map02_lv007',
    'map02_lv011',
  ],
} as const;
export type RegionId = keyof typeof baseRegions;
export type BaseId = (typeof baseRegions)[RegionId][number];
export const regionIds = Object.keys(baseRegions) as RegionId[];
export const baseIds = regionIds.flatMap(
  (id): readonly BaseId[] => baseRegions[id],
);
const regionByBase = Object.fromEntries(
  regionIds.flatMap((region) =>
    baseRegions[region].map((base) => [base, region]),
  ),
) as Record<BaseId, RegionId>;

export function regionOf(base: BaseId): RegionId {
  return regionByBase[base];
}

export interface BaseProduction {
  /** Physical rates delivered to the regional warehouse, in items per second. */
  targets: Readonly<Record<string, Rational>>;
  environmentOverrides: Readonly<Record<string, Rational>>;
}

export interface BasePlan {
  mode: 'draft' | 'bases';
  selected: BaseId;
  production: Partial<Record<BaseId, BaseProduction>>;
  resourceOverrides: Partial<
    Record<RegionId, Partial<Record<ResourceId, Rational>>>
  >;
}

/** Draft presets and regional plans use the same physical extraction rates. */
export function regionResourceRates(
  domain: EndfieldDomain | undefined,
  overrides: Partial<Record<ResourceId, Rational>> = {},
): Record<ResourceId, Rational> {
  return Object.fromEntries(
    resourceIds.map((id) => {
      const mine = domain?.mineSummary.find((row) => row.itemId === id);
      return [
        id,
        mine
          ? (overrides[id] ?? rational(mine.outputPerMinute).div(rational(60)))
          : rational.zero,
      ];
    }),
  ) as Record<ResourceId, Rational>;
}

export const emptyProduction: BaseProduction = {
  targets: {},
  environmentOverrides: {},
};
const initialPlan: BasePlan = {
  mode: 'draft',
  selected: baseIds[0],
  production: {},
  resourceOverrides: {},
};

@Service()
export class BasePlanStore extends Store<BasePlan> {
  readonly mode = this.select('mode');
  readonly selected = this.select('selected');
  readonly region = computed(() => regionOf(this.selected()));
  readonly production = this.select('production');
  readonly resourceOverrides = this.select('resourceOverrides');
  readonly current = computed(
    () => this.production()[this.selected()] ?? emptyProduction,
  );

  constructor() {
    super(initialPlan);
  }

  selectBase(id: BaseId): void {
    this.apply({ selected: id });
  }

  setResource(
    region: RegionId,
    id: ResourceId,
    rate: Rational,
    preset: Rational,
  ): void {
    if (
      this.mode() !== 'bases' ||
      this.region() !== region ||
      rate.lt(rational.zero)
    )
      return;
    const overrides = { ...this.resourceOverrides() };
    const rates = { ...overrides[region] };
    if (rate.eq(preset)) delete rates[id];
    else rates[id] = rate;
    if (Object.keys(rates).length) overrides[region] = rates;
    else delete overrides[region];
    this.apply({ resourceOverrides: overrides });
  }

  resetRegionResources(region: RegionId): void {
    const overrides = { ...this.resourceOverrides() };
    delete overrides[region];
    this.apply({ resourceOverrides: overrides });
  }

  edit(
    base: BaseId,
    field: keyof BaseProduction,
    id: string,
    value?: Rational,
  ): void {
    if (
      this.mode() !== 'bases' ||
      this.selected() !== base ||
      value?.lt(rational.zero)
    )
      return;
    const production = { ...this.production() };
    const current = production[base] ?? emptyProduction;
    const values = { ...current[field] };
    if (value == null) delete values[id];
    else values[id] = value;
    const next = { ...current, [field]: values };
    if (
      Object.keys(next.targets).length ||
      Object.keys(next.environmentOverrides).length
    )
      production[base] = next;
    else delete production[base];
    this.apply({ production });
  }
}

/** IDs and exact fractions have their own field delimiters inside the URL parameter. */
export function encodeBasePlan(plan: BasePlan): string | undefined {
  if (
    plan.mode === 'draft' &&
    !Object.keys(plan.production).length &&
    !Object.keys(plan.resourceOverrides).length
  )
    return;
  const entries = [plan.mode === 'draft' ? 'd' : 'b', plan.selected];
  for (const region of regionIds) {
    for (const id of resourceIds) {
      const value = plan.resourceOverrides[region]?.[id];
      if (value != null)
        entries.push([region, 'r', id, value.toFraction(false)].join('~'));
    }
  }
  for (const base of baseIds) {
    const production = plan.production[base];
    if (!production) continue;
    for (const field of ['targets', 'environmentOverrides'] as const) {
      for (const [id, rate] of Object.entries(production[field])) {
        entries.push(
          [
            base,
            field === 'targets' ? 't' : 'e',
            id,
            rate.toFraction(false),
          ].join('~'),
        );
      }
    }
  }
  return entries.join('*');
}

export function decodeBasePlan(value?: string): BasePlan {
  if (value == null) return initialPlan;
  const [mode, selected, ...records] = value.split('*');
  if ((mode !== 'd' && mode !== 'b') || !baseIds.includes(selected as BaseId))
    throw new Error('Invalid base plan');
  const production: BasePlan['production'] = {};
  const resourceOverrides: BasePlan['resourceOverrides'] = {};
  for (const record of records) {
    const [base, kind, id, fraction, extra] = record.split('~');
    if (
      !/^[a-zA-Z0-9_-]+$/.test(id ?? '') ||
      Object.hasOwn(Object.prototype, id) ||
      !/^\d+(?:\/[1-9]\d*)?$/.test(fraction ?? '') ||
      extra != null
    )
      throw new Error('Invalid base production');
    const [numerator, denominator] = fraction.split('/');
    const rate = new Rational(BigInt(numerator), BigInt(denominator ?? '1'));
    if (kind === 'r') {
      if (
        !regionIds.includes(base as RegionId) ||
        !resourceIds.includes(id as ResourceId)
      )
        throw new Error('Invalid regional resource');
      const rates = (resourceOverrides[base as RegionId] ??= {});
      if (Object.hasOwn(rates, id))
        throw new Error('Duplicate regional resource');
      rates[id as ResourceId] = rate;
      continue;
    }
    if (!baseIds.includes(base as BaseId) || (kind !== 't' && kind !== 'e'))
      throw new Error('Invalid base production');
    const current = production[base as BaseId] ?? emptyProduction;
    const field = kind === 't' ? 'targets' : 'environmentOverrides';
    if (Object.hasOwn(current[field], id))
      throw new Error('Duplicate base production');
    production[base as BaseId] = {
      ...current,
      [field]: { ...current[field], [id]: rate },
    };
  }
  return {
    mode: mode === 'd' ? 'draft' : 'bases',
    selected: selected as BaseId,
    production,
    resourceOverrides,
  };
}
