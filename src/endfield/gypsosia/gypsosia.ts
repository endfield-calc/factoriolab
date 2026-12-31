import { httpResource } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';

import { TranslatePipe } from '~/translate/translate-pipe';

import { Editor } from './editor';
import { injectCalculatorLink, manualPrefix } from './navigation';
import { Planner } from './planner';
import { assertRegion } from './validate';

@Component({
  selector: 'lab-gypsosia',
  imports: [Editor, Planner, RouterLink, TranslatePipe],
  template: `
    @if (region.error()) {
      <div role="alert" class="p-6">
        <p>{{ 'gy.unavailable' | translate }}</p>
        <button type="button" class="link" (click)="region.reload()">
          {{ 'gy.retry' | translate }}
        </button>
        <a class="ms-4 link" [routerLink]="back()">{{
          'gy.back' | translate
        }}</a>
      </div>
    } @else if (region.value(); as data) {
      @if (fragment()?.startsWith(manualPrefix)) {
        <lab-gypsosia-editor [data]="data" (leave)="returnToGoals()" />
      } @else {
        <lab-gypsosia-planner [data]="data" />
      }
    } @else {
      <p class="p-6" role="status">{{ 'gy.loading' | translate }}</p>
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Gypsosia {
  private readonly router = inject(Router);
  protected readonly manualPrefix = manualPrefix;
  protected readonly fragment = toSignal(inject(ActivatedRoute).fragment);
  protected readonly back = injectCalculatorLink();
  protected returnToGoals(): void {
    void this.router.navigate([], {
      queryParamsHandling: 'preserve',
      replaceUrl: true,
    });
  }
  protected readonly region = httpResource(() => 'data/aef/gypsosia.json', {
    parse: (value: unknown) => {
      assertRegion(value);
      return value;
    },
  });
}
