import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
  signal,
  viewChildren,
} from '@angular/core';

import { Button } from '~/components/button/button';
import { Checkbox } from '~/components/checkbox/checkbox';
import { Select } from '~/components/select/select';
import { TranslatePipe } from '~/translate/translate-pipe';

import type { Budget } from './budget';
import type { GoalLabels } from './goal-labels';
import { type Goals, limitCount } from './goals';
import { LimitField } from './limit-field';
import { type Counts, observedLimits } from './model';

type LimitKey = 'resourceLimits' | 'facilityLimits';
type LimitPatch = Pick<Goals, LimitKey | 'useResourceLimits'>;

@Component({
  selector: 'lab-gypsosia-resources',
  imports: [Button, Checkbox, LimitField, Select, TranslatePipe],
  templateUrl: './resource-limits.html',
  styleUrl: './resource-limits.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ResourceLimits {
  readonly ui = input.required<GoalLabels>();
  readonly goals = input.required<Goals>();
  // Apply each edit to the latest parent state. Several input events can
  // arrive before the next render updates this component's inputs.
  readonly changed = output<(current: Goals) => LimitPatch>();
  readonly ledger = input<Budget>();
  private readonly fields = viewChildren(LimitField);
  readonly invalid = computed(() => this.fields().some((f) => f.invalid()));
  protected readonly enabled = computed(
    () => this.goals().useResourceLimits !== false,
  );
  protected readonly count = computed(() => limitCount(this.goals()));
  protected readonly selected = signal('');
  protected readonly sites = computed(() => {
    const l = this.ui();
    return l.data.sites
      .filter((s) => this.goals().sites.includes(s.id))
      .map((s) => ({
        id: s.id,
        name: l.site(s.id),
        raw: s.resources,
        machines: new Set(
          l.data.recipes
            .filter((r) => s.resources.includes(r.item))
            .map((r) => r.machine),
        ),
      }));
  });
  protected readonly choices = computed(() =>
    this.sites().map((s) => ({ value: s.id, label: s.name })),
  );
  protected readonly current = computed(() =>
    this.goals().sites.includes(this.selected())
      ? this.selected()
      : this.sites()[0].id,
  );
  protected readonly groups = computed(() => {
    const l = this.ui();
    const raw = l.data.recipes.filter((r) => l.items[r.item].kind === 'raw');
    return [
      {
        key: 'resourceLimits' as const,
        title: l.t('harvestPerMinute'),
        rows: raw.map(({ item }) => ({
          id: item,
          name: l.item(item),
          icon: l.tile(item),
        })),
      },
      {
        key: 'facilityLimits' as const,
        title: l.t('gatheringMachines'),
        rows: [...new Set(raw.map((r) => r.machine))].map((id) => ({
          id,
          name: l.machine(id),
          icon: l.icon(l.machines[id].icon),
        })),
      },
    ];
  });
  protected readonly sample = computed(() => this.missingSamples(this.goals()));

  private missingSamples(g: Goals): { site: string; id: string; n: number }[] {
    return this.ui()
      .data.sites.filter((s) => g.sites.includes(s.id))
      .flatMap((s) =>
        Object.entries(observedLimits(s))
          .filter(([id]) => g.facilityLimits?.[s.id]?.[id] == null)
          .map(([id, n]) => ({ site: s.id, id, n })),
      );
  }

  protected used(key: LimitKey, site: string, id: string): number | undefined {
    const current = this.ledger()?.sites[site];
    if (!current) return undefined;
    return key === 'resourceLimits'
      ? current.balances[id].made
      : (current.facilities[id] ?? 0);
  }

  protected enable(useResourceLimits: boolean): void {
    this.changed.emit(() => ({ useResourceLimits }));
  }

  protected edit(
    key: LimitKey,
    site: string,
    id: string,
    value?: number,
  ): void {
    this.changed.emit((g) => {
      if (!g.sites.includes(site)) return {};
      const limits = { ...g[key] };
      const local: Counts = { ...limits[site] };
      if (value == null) delete local[id];
      else local[id] = value;
      if (Object.keys(local).length) limits[site] = local;
      else delete limits[site];
      return { [key]: limits };
    });
  }

  /** Only populate blank fields for which complete plot cards were visible. */
  protected applySample(): void {
    this.changed.emit((g) => {
      const facilityLimits = { ...g.facilityLimits };
      for (const { site, id, n } of this.missingSamples(g))
        facilityLimits[site] = { ...facilityLimits[site], [id]: n };
      return { facilityLimits };
    });
  }

  protected clear(): void {
    this.changed.emit(({ sites, resourceLimits, facilityLimits }) => {
      const keepClosed = (
        limits?: Record<string, Counts>,
      ): Record<string, Counts> =>
        Object.fromEntries(
          Object.entries(limits ?? {}).filter(([id]) => !sites.includes(id)),
        );
      return {
        resourceLimits: keepClosed(resourceLimits),
        facilityLimits: keepClosed(facilityLimits),
      };
    });
  }
}
