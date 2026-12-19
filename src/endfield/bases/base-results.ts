import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
} from '@angular/core';

import { Button } from '~/components/button/button';
import { Icon } from '~/components/icon/icon';
import { Steps } from '~/components/steps/steps';
import { Rational } from '~/rational/rational';
import { SettingsStore } from '~/state/settings/settings-store';
import { TranslatePipe } from '~/translate/translate-pipe';

import { BaseCalculation } from './base-calculation';
import { BasePlanStore, baseRegions } from './base-plan';

@Component({
  selector: 'lab-base-results',
  imports: [Button, Icon, Steps, TranslatePipe],
  templateUrl: './base-results.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BaseResults {
  readonly focus = input(false);
  readonly selectedId = input<string>();
  protected readonly plan = inject(BasePlanStore);
  protected readonly calculation = inject(BaseCalculation);
  protected readonly settings = inject(SettingsStore);
  protected readonly entries = Object.entries;
  protected readonly currentRegion = computed(() => {
    const result = this.calculation.result();
    const region = this.plan.region();
    const inventory = result.regions[region];
    if (!inventory) return;
    const sites = baseRegions[region].flatMap((id) => {
      const base = result.bases[id];
      return base?.steps.length ? [{ id, ...base }] : [];
    });
    const transfers = result.transfers;
    return sites.length ||
      inventory.supplySteps.length ||
      Object.keys(inventory.external).length ||
      Object.keys(inventory.inventory).length ||
      transfers.length
      ? { region, inventory, sites, transfers }
      : undefined;
  });

  protected rate(amount: Rational): string {
    return this.quantity(amount.mul(this.settings.displayRateInfo().value));
  }

  protected isObjectiveRow(id?: string): boolean {
    return id != null && /^\d+$/.test(id);
  }

  protected quantity(value: Rational): string {
    const number = value.toNumber();
    return number > 0 && number < 0.001
      ? '<' + (0.001).toLocaleString()
      : value.toLocaleString(3);
  }
}
