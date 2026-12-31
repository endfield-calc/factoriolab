import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  model,
} from '@angular/core';
import {
  faDatabase,
  faDiagramProject,
  faList,
} from '@fortawesome/free-solid-svg-icons';

import { TabData } from '~/components/tabs/tab-data';
import { Tabs } from '~/components/tabs/tabs';
import { TranslatePipe } from '~/translate/translate-pipe';

export type FactoryView = 'list' | 'flow' | 'data';

@Component({
  selector: 'lab-factory-panel',
  imports: [Tabs, TranslatePipe],
  template: `
    <h2 class="mb-1 text-2xl font-light xl:block hidden">
      {{ 'app.factory' | translate }}
    </h2>
    <div class="mb-1 sm:mb-2 relative">
      <lab-tabs [tabs]="tabs()" [(value)]="view" />
    </div>
    <div class="pb-1 min-w-0 grow" [class.overflow-x-auto]="routed()">
      <ng-content />
    </div>
  `,
  host: { class: 'px-1 sm:px-3 lg:px-6 lg:pt-3 flex grow flex-col min-w-0' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FactoryPanel {
  readonly routed = input(false);
  readonly view = model<FactoryView>();
  protected readonly tabs = computed<TabData<FactoryView>[]>(() => {
    const views: TabData<FactoryView>[] = [
      { label: 'app.list', value: 'list', faIcon: faList },
      { label: 'app.flow', value: 'flow', faIcon: faDiagramProject },
      { label: 'app.data', value: 'data', faIcon: faDatabase },
    ];
    return this.routed()
      ? views.map((tab) => ({ ...tab, routerLink: tab.value }))
      : views;
  });
}
