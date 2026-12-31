import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FaIconComponent } from '@fortawesome/angular-fontawesome';
import {
  faMagnifyingGlass,
  faPeopleGroup,
  faXmark,
} from '@fortawesome/free-solid-svg-icons';

import { Button } from '~/components/button/button';
import { TranslatePipe } from '~/translate/translate-pipe';

import type { GoalLabels } from './goal-labels';
import { acrossRegion, isFreeGoal, isHomeGoal, isPeople } from './goals';

export interface GoalPickerData {
  header: string;
  ui: GoalLabels;
  selected?: string;
  capacity: (item: string) => number;
  groups: { title: string; items: readonly string[] }[];
}

@Component({
  selector: 'lab-goal-picker',
  imports: [Button, FaIconComponent, FormsModule, TranslatePipe],
  template: `
    <div class="relative flex">
      <input
        class="input pe-9"
        [(ngModel)]="filter"
        [placeholder]="'filter' | translate"
        [attr.aria-label]="'filter' | translate"
      />
      @if (filter()) {
        <button
          type="button"
          labButton
          class="right-0 absolute z-3"
          [faIcon]="clear"
          [attr.aria-label]="'reset' | translate"
          (click)="filter.set('')"
        ></button>
      } @else {
        <fa-icon
          class="top-2.5 right-2 pointer-events-none absolute z-3 text-gray-500"
          [icon]="search"
        />
      }
    </div>
    <div class="scrollbar-thin overflow-y-auto">
      @for (group of visible(); track group.title) {
        <h3 class="my-2 text-sm text-gray-300">{{ l.t(group.title) }}</h3>
        <div class="gap-1 flex flex-wrap">
          @for (id of group.items; track id) {
            <button
              type="button"
              labButton
              [attr.data-item]="id"
              class="max-w-full"
              [border]="data.selected === id"
              [color]="data.selected === id ? 'brand' : 'gray'"
              [attr.aria-label]="l.item(id)"
              (click)="dialogRef.close(id)"
            >
              <span
                labButtonIcon
                class="gap-2 px-1 flex items-center text-left"
              >
                @if (resident(id)) {
                  <fa-icon class="w-8 justify-center" [icon]="people" />
                } @else {
                  <span
                    class="tile"
                    [style.background-position]="l.tile(id)"
                  ></span>
                }
                <span
                  >{{ l.item(id) }}
                  @if (description(id); as note) {
                    <small class="ms-1 text-gray-300">{{ note }}</small>
                  }
                </span>
              </span>
            </button>
          }
        </div>
      } @empty {
        <p class="py-4 text-gray-300">{{ 'autoGy.noMatch' | translate }}</p>
      }
    </div>
  `,
  styleUrl: './goal-input.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class:
      'flex max-h-[80dvh] w-dvw max-w-3xl flex-col gap-2 p-3 pt-0 sm:px-6 sm:pb-6',
    style: '--atlas:url("data/aef/gypsosia.webp")',
  },
})
export class GoalPicker {
  protected readonly data = inject<GoalPickerData>(DIALOG_DATA);
  protected readonly dialogRef = inject<DialogRef<string>>(DialogRef);
  protected readonly l = this.data.ui;
  protected readonly filter = signal('');
  protected readonly search = faMagnifyingGlass;
  protected readonly clear = faXmark;
  protected readonly people = faPeopleGroup;
  protected readonly resident = (id: string): boolean =>
    isPeople(id) || isFreeGoal(id);
  protected readonly visible = computed(() => {
    const query = this.filter().trim().toLowerCase();
    if (!query) return this.data.groups;
    return this.data.groups
      .map((group) => ({
        ...group,
        items: group.items.filter(
          (id) =>
            this.l.item(id).toLowerCase().includes(query) ||
            this.l.t(group.title).toLowerCase().includes(query),
        ),
      }))
      .filter((group) => group.items.length);
  });

  protected description(id: string): string {
    if (isHomeGoal(id))
      return this.l.t('perHome', { n: this.data.capacity(id) });
    if (acrossRegion.includes(id)) return this.l.goalUnit(id);
    return this.l.temporary(id);
  }
}
