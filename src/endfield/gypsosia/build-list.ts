import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
} from '@angular/core';

import { AccordionModule } from '~/components/accordion/accordion-module';

import type { Budget } from './budget';
import { type GoalFlow, homeCount } from './goal-flow';
import type { GoalLabels } from './goal-labels';
import { type Goal, type Goals, inhabitants } from './goals';
import { formulas, observedLimits, type Plan } from './model';
import type { Settlements } from './settlements';
import { Supply } from './supply';

@Component({
  selector: 'lab-gypsosia-build',
  imports: [AccordionModule, Supply],
  templateUrl: './build-list.html',
  styleUrl: './build-list.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BuildList {
  readonly view = input<'list' | 'data'>('list');
  readonly ui = input.required<GoalLabels>();
  readonly plan = input.required<Plan>();
  readonly goals = input.required<Goals>();
  readonly ledger = input.required<Budget>();
  readonly graph = input.required<GoalFlow>();
  readonly overview = input.required<Settlements>();
  readonly expand = output<Goal>();
  protected readonly roles = inhabitants;
  protected readonly counts = computed(() => {
    const rows = this.graph().rows;
    const count = rows.reduce((n, r) => n + r.amount, 0);
    const homes = Object.values(this.plan().sites).reduce(
      (n, d) => n + homeCount(d.homes),
      0,
    );
    const staff = { echoling: 0, songseeker: 0 };
    for (const row of rows)
      if (row.line) staff[row.line.recipe.role] += row.line.jobs;
    return { count, staff, homes };
  });
  protected readonly recipes = computed(() =>
    formulas(this.ui().data, this.plan()).filter((f) =>
      this.graph().rows.some((r) => r.line?.recipe.item === f.item),
    ),
  );
  protected readonly balances = computed(() =>
    this.goals().sites.flatMap((site) => {
      const d = this.plan().sites[site];
      return Object.entries(this.ledger().sites[site].balances)
        .filter(
          ([item, b]) =>
            item !== 'component' &&
            (b.made || b.used || b.received || b.sent || b.demand),
        )
        .map(([item, b]) => ({ site, item, b, delivery: d.demand[item] ?? 0 }));
    }),
  );
  protected readonly surplus = computed(() =>
    this.balances().filter((b) => b.b.net > 0),
  );
  protected readonly plotWarnings = computed(() => {
    const data = this.ui().data;
    return data.sites.flatMap((s) => {
      const counts = this.ledger().sites[s.id].facilities;
      return Object.entries(observedLimits(s)).flatMap(([machine, seen]) => {
        return counts[machine] > seen
          ? [{ site: s.id, machine, seen, count: counts[machine] }]
          : [];
      });
    });
  });
  protected readonly entries = Object.entries<number>;
}
