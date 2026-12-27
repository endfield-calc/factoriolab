import {
  CdkDrag,
  CdkDragDrop,
  CdkDragHandle,
  CdkDropList,
  moveItemInArray,
} from '@angular/cdk/drag-drop';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import {
  faGrip,
  faPause,
  faPlay,
  faPlus,
  faXmark,
} from '@fortawesome/free-solid-svg-icons';
import { of } from 'rxjs';

import { Button } from '~/components/button/button';
import { Checkbox } from '~/components/checkbox/checkbox';
import { FormField } from '~/components/form-field/form-field';
import { InputNumber } from '~/components/input-number/input-number';
import { ObjectiveForm } from '~/components/objective-form';
import { Picker } from '~/components/picker/picker';
import { Select } from '~/components/select/select';
import { Tooltip } from '~/components/tooltip/tooltip';
import { Rational, rational } from '~/rational/rational';
import { ObjectiveBase } from '~/state/objectives/objective';
import { ObjectiveType } from '~/state/objectives/objective-type';
import { ObjectiveUnit } from '~/state/objectives/objective-unit';
import { ObjectivesStore } from '~/state/objectives/objectives-store';
import { PreferencesStore } from '~/state/preferences/preferences-store';
import { displayRateOptions } from '~/state/settings/display-rate';
import { MaximizeType } from '~/state/settings/maximize-type';
import { SettingsStore } from '~/state/settings/settings-store';
import { TranslatePipe } from '~/translate/translate-pipe';

import { EndfieldEnvironmentObjectives } from '../ui/environment-objectives';
import {
  isBaseObjectiveAvailable,
  isBaseRecipeAvailable,
} from './base-availability';
import { BaseCalculation } from './base-calculation';
import { BasePlanStore, baseRegions, regionIds } from './base-plan';
import type { BasePlanRegion } from './base-solver';

@Component({
  selector: 'lab-base-editor',
  imports: [
    Button,
    CdkDrag,
    CdkDragHandle,
    CdkDropList,
    Checkbox,
    FormsModule,
    RouterLink,
    FormField,
    InputNumber,
    Select,
    Tooltip,
    TranslatePipe,
    EndfieldEnvironmentObjectives,
  ],
  providers: [ObjectiveForm],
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
  protected readonly form = inject(ObjectiveForm);
  protected readonly displayRates = displayRateOptions;
  private readonly picker = inject(Picker);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly regionIds = regionIds;
  protected readonly modes = ['draft', 'bases'] as const;
  protected readonly regions = baseRegions;
  protected readonly addIcon = faPlus;
  protected readonly removeIcon = faXmark;
  protected readonly gripIcon = faGrip;
  protected readonly pauseIcon = faPause;
  protected readonly playIcon = faPlay;
  protected readonly ObjectiveUnit = ObjectiveUnit;
  protected readonly ObjectiveType = ObjectiveType;
  protected readonly typeOptions = [
    {
      value: ObjectiveType.Output,
      label: 'options.objectiveType.output',
      tooltip: 'endfield.bases.description',
    },
    {
      value: ObjectiveType.Limit,
      label: 'options.objectiveType.limit',
      tooltip: 'endfield.bases.limit',
    },
    { value: ObjectiveType.Maximize, label: 'options.objectiveType.maximize' },
  ];
  protected readonly unitOptions = computed(() =>
    this.settings
      .objectiveUnitOptions()
      .filter((option) => option.value !== ObjectiveUnit.Wagons),
  );
  protected readonly maximizeMode = computed(() =>
    this.settings.maximizeType() === MaximizeType.Ratio
      ? 'options.maximizeType.ratio'
      : 'options.maximizeType.weight',
  );
  protected readonly region = computed<BasePlanRegion | undefined>(
    () => this.calculation.regions()[this.plan.region()],
  );
  protected readonly rows = computed(() => this.plan.current().objectives);
  protected readonly displayValues = computed(() =>
    this.rows().map((row) => this.displayValue(row)),
  );
  protected readonly incompatible = signal<ObjectiveBase | undefined>(
    undefined,
  );
  protected readonly recipeIds = computed(() => {
    const region = this.region();
    return (
      region?.data.recipeIds.filter((id) =>
        isBaseRecipeAvailable(region, id),
      ) ?? []
    );
  });

  protected hasType(type: ObjectiveType): boolean {
    return (
      this.form.type() === type || this.rows().some((row) => row.type === type)
    );
  }

  protected targetName(row: ObjectiveBase): string {
    const id = row.targetId;
    const key = row.unit === ObjectiveUnit.Machines ? 'recipes' : 'items';
    const data = this.settings.dataset();
    return (
      (key === 'recipes' ? data.recipeRecord : data.itemRecord)[id]?.name ??
      this.settings.modI18n()?.[key]?.[id] ??
      this.settings.modData()?.[key].find((entry) => entry.id === id)?.name ??
      id
    );
  }

  protected available(row: ObjectiveBase): boolean {
    const region = this.region();
    return !!region && isBaseObjectiveAvailable(region, row);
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

  protected drop(event: CdkDragDrop<unknown>): void {
    const rows = [...this.rows()];
    moveItemInArray(rows, event.previousIndex, event.currentIndex);
    this.plan.setObjectives(this.plan.selected(), rows);
  }

  protected remove(index: number): void {
    this.plan.setObjectives(
      this.plan.selected(),
      this.rows().filter((_, i) => i !== index),
    );
  }

  private replace(index: number, row: ObjectiveBase): void {
    const rows = [...this.rows()];
    rows[index] = row;
    this.plan.setObjectives(this.plan.selected(), rows);
  }

  // Only item rates are stored per second. Maximize always uses a plain ratio or weight.
  private displayFactor(unit: ObjectiveUnit, type: ObjectiveType): Rational {
    return unit === ObjectiveUnit.Items && type !== ObjectiveType.Maximize
      ? this.settings.displayRateInfo().value
      : rational.one;
  }

  private displayValue(row: ObjectiveBase): Rational {
    return row.value.mul(this.displayFactor(row.unit, row.type));
  }

  protected changeValue(
    index: number,
    value: Rational,
    type = this.rows()[index].type,
  ): void {
    const row = this.rows()[index];
    this.replace(index, {
      ...row,
      type,
      value: value.div(this.displayFactor(row.unit, type)),
    });
  }

  private itemIds(type: ObjectiveType): string[] {
    const region = this.region();
    if (!region) return [];
    const { data } = region;
    if (type === ObjectiveType.Limit) {
      const inputs = new Set(
        this.recipeIds().flatMap((id) => {
          const recipe = data.adjustedRecipe[id];
          return Object.keys(recipe.grossInput ?? recipe.in);
        }),
      );
      return data.itemIds.filter(
        (id) => inputs.has(id) && !id.startsWith('__'),
      );
    }
    return data.itemIds.filter(
      (targetId) =>
        !targetId.startsWith('__') &&
        isBaseObjectiveAvailable(region, {
          targetId,
          unit: ObjectiveUnit.Items,
          type,
          value: rational.one,
        }),
    );
  }

  protected pick(index?: number): void {
    const base = this.plan.selected();
    const row = index == null ? undefined : this.rows()[index];
    const unit = row?.unit ?? this.form.unit();
    const type = row?.type ?? this.form.type();
    const value =
      row?.value ?? this.form.value().div(this.displayFactor(unit, type));
    const ids =
      unit === ObjectiveUnit.Machines ? this.recipeIds() : this.itemIds(type);
    if (!ids.length) return;
    const selection =
      row && ids.includes(row.targetId) ? row.targetId : undefined;
    const picked =
      unit === ObjectiveUnit.Machines
        ? this.picker.pickRecipe(selection, ids)
        : this.picker.pickItem(selection, ids);
    picked.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((targetId) => {
      if (base !== this.plan.selected()) return;
      const next = { targetId, unit, type, value };
      if (index == null) this.plan.setObjectives(base, [...this.rows(), next]);
      else if (this.rows()[index] === row) this.replace(index, next);
    });
  }

  private machineRate(
    recipeId: string,
    itemId: string,
    type: ObjectiveType,
  ): Rational | undefined {
    const recipe = this.region()?.data.adjustedRecipe[recipeId];
    if (!recipe) return;
    if (type === ObjectiveType.Limit)
      return (recipe.grossInput ?? recipe.in)[itemId]?.div(recipe.time);
    return recipe.output[itemId];
  }

  protected changeUnit(
    index: number,
    unit: ObjectiveUnit | undefined,
    control: Select<ObjectiveUnit>,
  ): void {
    const row = this.rows()[index];
    if (unit == null || unit === row.unit) return;
    this.incompatible.set(undefined);
    const toMachines = unit === ObjectiveUnit.Machines;
    const fromMachines = row.unit === ObjectiveUnit.Machines;
    const apply = (targetId: string, machineRate = rational.one): void => {
      if (this.rows()[index] !== row) return;
      let value = this.displayValue(row).div(
        this.displayFactor(unit, row.type),
      );
      if (
        this.preferences.convertObjectiveValues() &&
        row.type !== ObjectiveType.Maximize
      ) {
        const itemId = fromMachines ? targetId : row.targetId;
        const rate = (u: ObjectiveUnit): Rational => {
          if (u === ObjectiveUnit.Belts)
            return this.calculation.beltSpeed(itemId);
          if (u === ObjectiveUnit.Machines) return machineRate;
          return rational.one;
        };
        value = row.value.mul(rate(row.unit)).div(rate(unit));
      }
      this.replace(index, { ...row, targetId, unit, value });
    };
    if (!toMachines && !fromMachines) {
      apply(row.targetId);
      return;
    }
    // Keep the original unit selected until a corresponding target is chosen.
    control.writeValue(row.unit);
    const ids = toMachines ? this.recipeIds() : this.itemIds(row.type);
    const rateFor = (id: string): Rational | undefined =>
      toMachines
        ? this.machineRate(id, row.targetId, row.type)
        : this.machineRate(row.targetId, id, row.type);
    const matches = ids.filter((id) => rateFor(id)?.gt(rational.zero));
    if (!matches.length) {
      this.incompatible.set(row);
      return;
    }
    const picked =
      matches.length === 1
        ? of(matches[0])
        : toMachines
          ? this.picker.pickRecipe(undefined, matches)
          : this.picker.pickItem(undefined, matches);
    picked.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((id) => {
      apply(id, rateFor(id));
    });
  }
}
