import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
} from '@angular/core';
import { RouterOutlet } from '@angular/router';

import manifest from '/public/endfield/product.json';
import { Release } from '~/data/release';
import { BaseCalculation } from '~/endfield/bases/base-calculation';
import { BaseEditor } from '~/endfield/bases/base-editor';
import { BasePlanStore } from '~/endfield/bases/base-plan';
import { EndfieldGuide } from '~/endfield/ui/guide';
import { EndfieldResources } from '~/endfield/ui/resources';
import { ObjectivesStore } from '~/state/objectives/objectives-store';
import { TranslatePipe } from '~/translate/translate-pipe';

import { FactoryPanel } from './factory-panel';
import { Objectives } from './objectives/objectives';
import { Preferences } from './preferences/preferences';
import { Settings } from './settings/settings';
import { Workspace } from './workspace';

@Component({
  selector: 'lab-main',
  imports: [
    RouterOutlet,
    BaseEditor,
    EndfieldGuide,
    EndfieldResources,
    Objectives,
    Preferences,
    Settings,
    FactoryPanel,
    TranslatePipe,
    Workspace,
  ],
  templateUrl: './main.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block h-full' },
})
export class Main {
  protected readonly objectivesStore = inject(ObjectivesStore);
  protected readonly release = inject(Release);
  protected readonly product = manifest;

  protected readonly plan = inject(BasePlanStore);
  protected readonly baseCalculation = inject(BaseCalculation);
  protected readonly result = computed(() =>
    this.plan.mode() === 'bases'
      ? this.baseCalculation.result()
      : this.objectivesStore.matrixResult(),
  );
}
