import {
  ChangeDetectionStrategy,
  Component,
  inject,
  input,
  output,
} from '@angular/core';
import { Params, RouterLink } from '@angular/router';

import { Button } from '~/components/button/button';
import { TranslatePipe } from '~/translate/translate-pipe';

import { BasePlanStore } from './base-plan';

/** The planner has its own URL. Switching back must restore the factory
 * workspace before applying the selected mode, even for compressed links. */
@Component({
  selector: 'lab-base-modes',
  imports: [Button, RouterLink, TranslatePipe],
  template: `
    <div
      class="gap-2 flex flex-wrap items-center"
      role="group"
      [attr.aria-label]="'endfield.bases.mode' | translate"
    >
      @for (mode of modes; track mode) {
        @if (factoryParams(); as params) {
          <a
            labButton
            [text]="'endfield.bases.' + mode"
            routerLink="/aef/list"
            [queryParams]="{ ...params, gpMode: mode }"
          ></a>
        } @else {
          <button
            type="button"
            labButton
            [text]="'endfield.bases.' + mode"
            [color]="plan.mode() === mode ? 'brand' : 'gray'"
            [attr.aria-pressed]="plan.mode() === mode"
            (click)="plan.apply({ mode })"
          ></button>
        }
      }
      @if (factoryParams()) {
        <button
          type="button"
          labButton
          text="gy.entry"
          color="brand"
          aria-pressed="true"
          (click)="goals.emit()"
        ></button>
      } @else {
        <a
          labButton
          text="gy.entry"
          routerLink="/aef/gypsosia"
          [queryParams]="{ gpFrom: 'list' }"
          queryParamsHandling="merge"
        ></a>
      }
    </div>
    <ng-content />
  `,
  host: { class: 'flex flex-wrap items-center justify-between gap-2' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BaseModes {
  readonly factoryParams = input<Params>();
  readonly goals = output();
  protected readonly modes = ['draft', 'bases'] as const;
  protected readonly plan = inject(BasePlanStore);
}
