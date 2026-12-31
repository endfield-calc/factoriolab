import {
  ChangeDetectionStrategy,
  Component,
  input,
  output,
} from '@angular/core';
import { FaIconComponent } from '@fortawesome/angular-fontawesome';
import { faPeopleGroup, faPlus } from '@fortawesome/free-solid-svg-icons';

import { Button } from '~/components/button/button';

import type { GoalLabels } from './goal-labels';
import type { Goal } from './goals';
import type { Settlements } from './settlements';

@Component({
  selector: 'lab-gypsosia-outcomes',
  imports: [Button, FaIconComponent],
  templateUrl: './outcomes.html',
  styleUrl: './outcomes.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Outcomes {
  readonly ui = input.required<GoalLabels>();
  readonly value = input.required<Settlements>();
  readonly canAdd = input.required<boolean>();
  readonly hasIncomeGoal = input.required<boolean>();
  readonly add = output<Goal>();
  protected readonly plus = faPlus;
  protected readonly people = faPeopleGroup;
}
