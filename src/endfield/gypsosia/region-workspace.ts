import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  TemplateRef,
  viewChild,
} from '@angular/core';
import { PRIMARY_OUTLET, Router } from '@angular/router';

import { Workspace } from '~/app/main/workspace';
import { Release } from '~/data/release';
import { BaseModes } from '~/endfield/bases/base-modes';
import { savedWorkspace } from '~/state/router/saved-workspace';
import { TranslatePipe } from '~/translate/translate-pipe';
import { getStoredValue } from '~/utils/stored-signal';

import { injectCalculatorLink } from './navigation';

@Component({
  selector: 'lab-region-workspace',
  imports: [BaseModes, Workspace, TranslatePipe],
  template: `
    <lab-workspace [home]="back()" [settingsContent]="settings()">
      <div
        class="base-controls gap-3 px-1 py-3 sm:px-3 lg:px-6 flex flex-col border-b"
      >
        <lab-base-modes
          [factoryParams]="factoryParams()"
          (goals)="goals.emit()"
        >
          <ng-content select="[workspaceActions]" />
        </lab-base-modes>
        <ng-content select="[workspaceOptions]" />
      </div>
      <ng-content />
      <div
        class="p-1 sm:p-3 lg:p-6 gap-2 flex flex-wrap justify-between border-t border-gray-600"
      >
        <span>{{ 'gy.disclaimer' | translate }}</span>
        <span>{{ release.version() }}</span>
      </div>
    </lab-workspace>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block h-full' },
})
export class RegionWorkspace {
  readonly settings = input.required<TemplateRef<unknown>>();
  readonly goals = output();
  private readonly router = inject(Router);
  private readonly workspace = viewChild.required(Workspace);
  protected readonly release = inject(Release);
  protected readonly back = injectCalculatorLink();
  protected readonly factoryParams = computed(() => {
    const previous = this.back();
    if (previous.root.children[PRIMARY_OUTLET]) return previous.queryParams;
    // A direct shared plan has no factory query. Resume only the saved
    // calculator parameters, never an arbitrary URL from the incoming link.
    return (
      savedWorkspace(this.router, getStoredValue('router'))?.queryParams ?? {}
    );
  });

  showSettings(): void {
    this.workspace().showSettings();
  }
}
