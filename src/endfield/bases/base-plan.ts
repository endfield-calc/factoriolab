import { computed, Service } from '@angular/core';

import { Rational, rational } from '~/rational/rational';
import type { ObjectiveBase } from '~/state/objectives/objective';
import { ObjectiveType } from '~/state/objectives/objective-type';
import { ObjectiveUnit } from '~/state/objectives/objective-unit';
import { Store } from '~/state/store';

import type { EndfieldDomain } from '../domain/game-data';
import { ResourceId, resourceIds } from '../domain/model';
import { isBaseRecipeId } from './base-availability';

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
  /** Item rates are per second. Belt counts, machine counts and weights are unscaled. */
  objectives: readonly ObjectiveBase[];
  requireMachinesOutput: boolean;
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
  objectives: [],
  requireMachinesOutput: false,
  environmentOverrides: {},
};
const initialPlan: BasePlan = {
  mode: 'draft',
  selected: baseIds[0],
  production: {},
  resourceOverrides: {},
};

function validId(id: string): boolean {
  return (
    /^[a-zA-Z0-9_-]+$/.test(id ?? '') && !Object.hasOwn(Object.prototype, id)
  );
}

function validObjective({
  targetId,
  value,
  type,
  unit,
}: ObjectiveBase): boolean {
  return (
    validId(targetId) &&
    value.gte(rational.zero) &&
    [
      ObjectiveType.Output,
      ObjectiveType.Maximize,
      ObjectiveType.Limit,
    ].includes(type) &&
    (unit === ObjectiveUnit.Items ||
      unit === ObjectiveUnit.Belts ||
      (unit === ObjectiveUnit.Machines && isBaseRecipeId(targetId)))
  );
}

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

  setObjectives(base: BaseId, objectives: readonly ObjectiveBase[]): void {
    if (!objectives.every(validObjective)) return;
    this.updateProduction(base, { objectives });
  }

  setRequireMachinesOutput(base: BaseId, value: boolean): void {
    this.updateProduction(base, { requireMachinesOutput: value });
  }

  edit(
    base: BaseId,
    field: 'environmentOverrides',
    id: string,
    value?: Rational,
  ): void {
    if (!validId(id) || value?.lt(rational.zero)) return;
    const values = { ...this.current()[field] };
    if (value == null) delete values[id];
    else values[id] = value;
    this.updateProduction(base, { [field]: values });
  }

  private updateProduction(base: BaseId, patch: Partial<BaseProduction>): void {
    if (this.mode() !== 'bases' || this.selected() !== base) return;
    const production = { ...this.production() };
    const next = { ...this.current(), ...patch };
    if (
      next.objectives.length ||
      next.requireMachinesOutput ||
      Object.keys(next.environmentOverrides).length
    )
      production[base] = next;
    else delete production[base];
    this.apply({ production });
  }
}

/** Each ordered o record stores target, exact value, type and unit. m enables reserved output. */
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
    if (production.requireMachinesOutput) entries.push(`${base}~m`);
    for (const objective of production.objectives) {
      if (!validObjective(objective)) throw new Error('Invalid base objective');
      const { targetId, value, type, unit } = objective;
      entries.push(
        [base, 'o', targetId, value.toFraction(false), type, unit].join('~'),
      );
    }
    for (const [id, rate] of Object.entries(production.environmentOverrides))
      entries.push([base, 'e', id, rate.toFraction(false)].join('~'));
  }
  return entries.join('*');
}

function decodeRate(fraction: string): Rational {
  const parts = /^(\d+)(?:\/([1-9]\d*))?$/.exec(fraction);
  if (!parts) throw new Error('Invalid base rate');
  return new Rational(BigInt(parts[1]), BigInt(parts[2] ?? '1'));
}

interface DecodedProduction extends BaseProduction {
  objectives: ObjectiveBase[];
  environmentOverrides: Record<string, Rational>;
}

export function decodeBasePlan(value?: string): BasePlan {
  if (value == null) return initialPlan;
  const [mode, selected, ...records] = value.split('*');
  if ((mode !== 'd' && mode !== 'b') || !baseIds.includes(selected as BaseId))
    throw new Error('Invalid base plan');
  const production: Partial<Record<BaseId, DecodedProduction>> = {};
  const resourceOverrides: BasePlan['resourceOverrides'] = {};
  const legacyTargets = new Set<string>();
  for (const record of records) {
    const [base, kind, id, fraction, type, unit, extra] = record.split('~');
    if (kind === 'r') {
      if (
        !regionIds.includes(base as RegionId) ||
        !resourceIds.includes(id as ResourceId) ||
        type != null
      )
        throw new Error('Invalid regional resource');
      const rates = (resourceOverrides[base as RegionId] ??= {});
      if (Object.hasOwn(rates, id))
        throw new Error('Duplicate regional resource');
      rates[id as ResourceId] = decodeRate(fraction);
      continue;
    }
    if (!baseIds.includes(base as BaseId))
      throw new Error('Invalid base production');
    const current: DecodedProduction = (production[base as BaseId] ??= {
      objectives: [],
      requireMachinesOutput: false,
      environmentOverrides: {},
    });
    if (kind === 'm') {
      if (id != null || current.requireMachinesOutput)
        throw new Error('Invalid base output setting');
      current.requireMachinesOutput = true;
      continue;
    }
    if (
      !validId(id) ||
      extra != null ||
      (kind === 'o' ? !/^\d$/.test(type) || !/^\d$/.test(unit) : type != null)
    )
      throw new Error('Invalid base production');
    const rate = decodeRate(fraction);
    if (kind === 'e') {
      if (Object.hasOwn(current.environmentOverrides, id))
        throw new Error('Duplicate base production');
      current.environmentOverrides[id] = rate;
      continue;
    }
    if (kind === 't') {
      // The previous format stored at most one output rate for each item.
      const key = `${base}~${id}`;
      if (legacyTargets.has(key)) throw new Error('Duplicate base production');
      legacyTargets.add(key);
    } else if (kind !== 'o') throw new Error('Invalid base production');
    const objective: ObjectiveBase = {
      targetId: id,
      value: rate,
      type: kind === 't' ? ObjectiveType.Output : Number(type),
      unit: kind === 't' ? ObjectiveUnit.Items : Number(unit),
    };
    if (!validObjective(objective)) throw new Error('Invalid base objective');
    current.objectives.push(objective);
  }
  return {
    mode: mode === 'd' ? 'draft' : 'bases',
    selected: selected as BaseId,
    production,
    resourceOverrides,
  };
}
