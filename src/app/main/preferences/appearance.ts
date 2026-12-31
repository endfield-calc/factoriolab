import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import product from '/public/endfield/product.json';
import { Checkbox } from '~/components/checkbox/checkbox';
import { FormField } from '~/components/form-field/form-field';
import { Select } from '~/components/select/select';
import { PreferencesStore } from '~/state/preferences/preferences-store';
import { themeOptions } from '~/state/preferences/theme';
import { languageOptions } from '~/translate/language';
import { TranslatePipe } from '~/translate/translate-pipe';

import { BackgroundLightness } from './background-lightness/background-lightness';
import { Hue } from './hue/hue';

@Component({
  selector: 'lab-appearance',
  imports: [
    Checkbox,
    FormField,
    Select,
    TranslatePipe,
    BackgroundLightness,
    Hue,
  ],
  templateUrl: './appearance.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Appearance {
  private readonly store = inject(PreferencesStore);

  protected readonly apply = this.store.apply.bind(this.store);
  protected readonly preferences = this.store.state;
  protected readonly product = product;
  protected readonly languageOptions = languageOptions;
  protected readonly themeOptions = themeOptions;
}
