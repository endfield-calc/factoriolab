import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { faPlus, faXmark } from '@fortawesome/free-solid-svg-icons';

import { Button } from '~/components/button/button';
import { FormField } from '~/components/form-field/form-field';
import { InputNumber } from '~/components/input-number/input-number';
import { Picker } from '~/components/picker/picker';
import { Select } from '~/components/select/select';
import { Rational, rational } from '~/rational/rational';
import { ObjectivesStore } from '~/state/objectives/objectives-store';
import { PreferencesStore } from '~/state/preferences/preferences-store';
import { displayRateOptions } from '~/state/settings/display-rate';
import { SettingsStore } from '~/state/settings/settings-store';
import { TranslatePipe } from '~/translate/translate-pipe';

import { EndfieldEnvironmentObjectives } from '../ui/environment-objectives';
import { BaseCalculation } from './base-calculation';
import { BaseId, BasePlanStore, baseRegions, regionIds } from './base-plan';

@Component({
  selector: 'lab-base-editor',
  imports: [
    Button,
    FormsModule,
    FormField,
    InputNumber,
    Select,
    TranslatePipe,
    EndfieldEnvironmentObjectives,
  ],
  templateUrl: './base-editor.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex flex-col gap-3 border-b px-1 py-3 sm:px-3 lg:px-6' },
})
export class BaseEditor {
  protected readonly plan = inject(BasePlanStore);
  protected readonly calculation = inject(BaseCalculation);
  protected readonly settings = inject(SettingsStore);
  protected readonly preferences = inject(PreferencesStore);
  protected readonly objectives = inject(ObjectivesStore);
  protected readonly displayRates = displayRateOptions;
  private readonly picker = inject(Picker);
  protected readonly regionIds = regionIds;
  protected readonly modes = ['draft', 'bases'] as const;
  protected readonly regions = baseRegions;
  protected readonly addIcon = faPlus;
  protected readonly removeIcon = faXmark;
  protected readonly targets = computed(() =>
    Object.entries(this.plan.current().targets).map(([id, rate]) => ({
      id,
      value: rate.mul(this.settings.displayRateInfo().value),
    })),
  );
  protected readonly recipes = computed(
    () =>
      this.calculation.regions()[this.plan.region()]?.data.recipeRecord ?? {},
  );
  protected itemName(id: string): string {
    return this.settings.dataset().itemRecord[id]?.name ?? id;
  }
  protected locationName(id: string): string {
    return this.settings.dataset().locationRecord[id]?.name ?? id;
  }
  protected readonly runs = computed(() => {
    const overrides = this.plan.current().environmentOverrides;
    const result = this.calculation.result();
    const runs = result.bases[this.plan.selected()]?.environmentRuns ?? {};
    return result.resultType === 'failed' || this.calculation.calculating()
      ? { ...runs, ...overrides }
      : runs;
  });

  protected selectRegion(value: string): void {
    const id = regionIds.find((region) => region === value);
    if (id) this.plan.selectBase(baseRegions[id][0]);
  }

  protected add(): void {
    const base = this.plan.selected();
    const region = this.calculation.regions()[this.plan.region()];
    if (!region) return;
    const targets = this.plan.current().targets;
    const items = region.data.itemIds.filter(
      (id) =>
        targets[id] == null && region.data.itemAvailableRecipeIds[id]?.length,
    );
    this.picker.pickItem(undefined, items).subscribe((id) => {
      this.plan.edit(
        base,
        'targets',
        id,
        rational.one.div(this.settings.displayRateInfo().value),
      );
    });
  }

  protected rate(base: BaseId, id: string, value: Rational | undefined): void {
    if (value != null)
      this.plan.edit(
        base,
        'targets',
        id,
        value.div(this.settings.displayRateInfo().value),
      );
  }
}
