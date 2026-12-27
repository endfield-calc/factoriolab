import { httpResource } from '@angular/common/http';
import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';

import { TranslatePipe } from '~/translate/translate-pipe';

import { Editor } from './editor';
import { injectCalculatorLink } from './navigation';
import { assertRegion } from './validate';

@Component({
  selector: 'lab-gypsosia',
  imports: [Editor, RouterLink, TranslatePipe],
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
      <lab-gypsosia-editor [data]="data" />
    } @else {
      <p class="p-6" role="status">{{ 'gy.loading' | translate }}</p>
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Gypsosia {
  protected readonly back = injectCalculatorLink();
  protected readonly region = httpResource(() => 'data/aef/gypsosia.json', {
    parse: (value: unknown) => {
      assertRegion(value);
      return value;
    },
  });
}
