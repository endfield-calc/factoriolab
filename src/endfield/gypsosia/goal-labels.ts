import type { Translate, TranslateParams } from '~/translate/translate';

import { isHomeGoal, isSettlementGoal } from './goals';
import type { Name, Region } from './model';

const formatter = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 });

/** Shared labels for the cards, item picker and construction list. */
export class GoalLabels {
  readonly items;
  readonly sites;
  readonly machines;
  constructor(
    readonly data: Region,
    readonly zh: boolean,
    private readonly translate: Translate,
  ) {
    this.items = Object.fromEntries(data.items.map((i) => [i.id, i]));
    this.sites = Object.fromEntries(data.sites.map((i) => [i.id, i]));
    this.machines = Object.fromEntries(data.machines.map((i) => [i.id, i]));
  }
  t(key: string, values?: TranslateParams): string {
    return this.translate.get('autoGy.' + key, values);
  }
  name(n: Name): string {
    return this.zh ? n.zh : n.en;
  }
  item(id: string): string {
    return this.items[id] ? this.name(this.items[id].name) : this.t(id);
  }
  temporary(id: string): string {
    return this.items[id]?.provisional
      ? this.translate.get('gy.temporary')
      : '';
  }
  machine(id: string): string {
    return this.name(this.machines[id].name);
  }
  site(id: string): string {
    return id ? this.name(this.sites[id].name) : this.t('region');
  }
  number(n: number): string {
    return formatter.format(n);
  }
  delta(n: number): string {
    const rounded = Math.round(n * 1000) / 1000;
    return (rounded > 0 ? '+' : '') + this.number(rounded || 0);
  }
  /** A standalone unit in a goal row needs more context than a rate suffix. */
  goalUnit(item: string): string {
    if (isHomeGoal(item)) return this.t('homeUnit').trim();
    if (isSettlementGoal(item)) return this.t('residentUnit');
    if (item === 'dust') return this.t('dustUnit');
    return this.translate.get(
      item === 'component'
        ? 'options.objectiveUnit.itemsPerHour'
        : 'options.objectiveUnit.itemsPerMinute',
    );
  }
  unit(item: string): string {
    return this.t(
      item === 'component'
        ? 'hour'
        : isHomeGoal(item)
          ? 'homeUnit'
          : isSettlementGoal(item) || item === 'earners'
            ? 'peopleUnit'
            : 'minute',
    );
  }
  rate(item: string, amount: number): string {
    return this.number(amount) + this.unit(item);
  }
  icon(index: number): string {
    return String((index / 31) * 100) + '% 0';
  }
  tile(id: string): string {
    return this.icon(this.items[id]?.icon ?? this.data.housing.icon);
  }
  mapTile(id: string): string {
    const icon = this.items[id]?.icon ?? this.data.housing.icon;
    return `${icon * 64} 0 64 64`;
  }
  source(ref: string): string {
    const [id, time] = ref.split(' ');
    const [minutes, seconds] = time.split(':').map(Number);
    const url = new URL(this.data.sources[id]);
    url.searchParams.set('t', String(Math.floor(minutes * 60 + seconds)));
    return url.href;
  }
}
