import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import {
  faThumbtack,
  faThumbtackSlash,
} from '@fortawesome/free-solid-svg-icons';

import { Button } from '~/components/button/button';
import { PreferencesStore } from '~/state/preferences/preferences-store';
import { TranslatePipe } from '~/translate/translate-pipe';

@Component({
  selector: 'lab-objective-panel',
  imports: [Button, TranslatePipe],
  template: `
    @let pinned = preferences.pinObjectives();
    <div class="xl:flex hidden items-center justify-between">
      <h2 class="mb-1 text-2xl font-light">
        {{ 'objectives.title' | translate }}
      </h2>
      <button
        type="button"
        labButton
        [faIcon]="pinned ? faThumbtackSlash : faThumbtack"
        [attr.aria-label]="'preferences.pinObjectives' | translate"
        [attr.aria-pressed]="pinned"
        (click)="preferences.apply({ pinObjectives: !pinned })"
      ></button>
    </div>
    <ng-content />
  `,
  host: {
    class: 'gap-1.5 p-1 sm:p-3 lg:gap-3 lg:px-6 lg:py-3 flex flex-col border-b',
    '[class]':
      "preferences.pinObjectives() ? 'top-0 xl:-top-12 sticky z-4 border-gray-600 bg-ground-950' : ''",
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ObjectivePanel {
  protected readonly preferences = inject(PreferencesStore);
  protected readonly faThumbtack = faThumbtack;
  protected readonly faThumbtackSlash = faThumbtackSlash;
}
