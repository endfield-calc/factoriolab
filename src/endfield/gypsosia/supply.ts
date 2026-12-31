import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
} from '@angular/core';
import { FaIconComponent } from '@fortawesome/angular-fontawesome';
import { faChevronRight } from '@fortawesome/free-solid-svg-icons';

import { Button } from '~/components/button/button';

import type { GoalLabels } from './goal-labels';
import { type Goal, type Goals, homeKeys, isSettlementGoal } from './goals';
import type { Settlements } from './settlements';

@Component({
  selector: 'lab-gypsosia-supply',
  imports: [Button, FaIconComponent],
  templateUrl: './supply.html',
  styleUrl: './supply.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Supply {
  readonly ui = input.required<GoalLabels>();
  readonly overview = input.required<Settlements>();
  readonly goals = input.required<Goals>();
  readonly expand = output<Goal>();
  protected readonly chevron = faChevronRight;
  protected readonly homeKeys = homeKeys;
  protected readonly focus = computed(() => {
    const orders = this.goals().targets;
    const local = orders.find((t) => t.site && isSettlementGoal(t.item));
    if (local) return local.site;
    const sites = this.overview().sites;
    const size = (s: Settlements['sites'][number]): number =>
      s.homes.reduce((n, h) => n + h.count, 0);
    const first = sites.reduce((a, b) => (size(a) >= size(b) ? a : b));
    return size(first) ? first.id : '';
  });
  protected canExpand(item: string, site: string): boolean {
    const targets = this.goals().targets;
    return (
      targets.length < 64 ||
      targets.some((t) => t.site === site && t.item === item)
    );
  }
}
