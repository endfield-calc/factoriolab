import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
} from '@angular/core';

import { Button } from '~/components/button/button';
import { Icon } from '~/components/icon/icon';
import { InputNumber } from '~/components/input-number/input-number';
import { Recipe } from '~/data/schema/recipe';
import { Rational, rational } from '~/rational/rational';
import { SettingsStore } from '~/state/settings/settings-store';
import { TranslatePipe } from '~/translate/translate-pipe';

export interface EnvironmentOverrideChange {
  id: string;
  value?: Rational;
}

/** Reusable by the draft and each individual base. */
@Component({
  selector: 'lab-endfield-environment-objectives',
  imports: [Button, Icon, InputNumber, TranslatePipe],
  templateUrl: './environment-objectives.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
})
export class EndfieldEnvironmentObjectives {
  readonly runs = input<Readonly<Record<string, Rational>>>({});
  readonly overrides = input<Readonly<Partial<Record<string, Rational>>>>({});
  readonly recipes = input<Readonly<Partial<Record<string, Recipe>>>>({});
  readonly overrideChange = output<EnvironmentOverrideChange>();
  protected readonly entries = computed(() => Object.entries(this.runs()));
  private readonly settings = inject(SettingsStore);
  protected readonly hasFormation = computed(() => {
    const run = this.settings
      .endfieldData()
      ?.environment?.runs.find((entry) => entry.gasEnv == null);
    return run != null && this.runs()[run.id] != null;
  });
  private readonly edited = new Set<string>();

  protected markEdited(id: string): void {
    this.edited.add(id);
  }

  protected setValue(id: string, value: Rational | undefined): void {
    this.edited.delete(id);
    if (value?.gte(rational.zero)) this.overrideChange.emit({ id, value });
  }

  protected finishEdit(id: string, event: Event): void {
    if (!this.edited.delete(id) || !(event.target instanceof HTMLInputElement))
      return;
    try {
      const value = rational(event.target.value);
      if (value?.gte(rational.zero)) this.overrideChange.emit({ id, value });
    } catch {
      // The input component displays invalid values and leaves the override unchanged.
    }
  }

  protected reset(id: string): void {
    this.edited.delete(id);
    this.overrideChange.emit({ id });
  }
}
