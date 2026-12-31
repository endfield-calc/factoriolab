import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
  signal,
} from '@angular/core';
import { FaIconComponent } from '@fortawesome/angular-fontawesome';
import { faArrowRight, faTruck } from '@fortawesome/free-solid-svg-icons';

import type { Budget } from './budget';
import type { GoalLabels } from './goal-labels';
import type { Goals } from './goals';
import { type Plan, throughput } from './model';

@Component({
  selector: 'lab-gypsosia-freight',
  imports: [FaIconComponent],
  templateUrl: './freight.html',
  styleUrl: './freight.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FreightSummary {
  readonly ui = input.required<GoalLabels>();
  readonly goals = input.required<Goals>();
  readonly plan = input.required<Plan>();
  readonly ledger = input.required<Budget>();
  readonly compact = input(false);
  readonly limits = output();
  protected readonly truck = faTruck;
  protected readonly arrow = faArrowRight;
  protected readonly expanded = signal(false);
  protected readonly routes = computed(() => {
    const plan = this.plan();
    return plan.routes.map((r) => ({
      ...r,
      capacity: plan.fleet[r.truck - 1],
      rate: throughput(this.ui().data, r),
    }));
  });
  protected readonly visible = computed(() =>
    this.expanded() ? this.routes() : this.routes().slice(0, 2),
  );
}
