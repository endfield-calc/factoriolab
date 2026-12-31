import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  inject,
  Injector,
  input,
  output,
  signal,
} from '@angular/core';

import { validResourceLimit } from './validate';

/** A blank limit leaves production unrestricted. Zero stops local production. */
@Component({
  selector: 'lab-gy-limit',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'inline-block w-24 max-w-full' },
  template: `<input
    #field
    type="number"
    class="input min-w-0 text-right tabular-nums"
    [class.border-complement-500]="invalid()"
    [attr.aria-invalid]="invalid()"
    [attr.aria-label]="label()"
    [attr.inputmode]="decimal() ? 'decimal' : 'numeric'"
    [placeholder]="placeholder()"
    [disabled]="disabled()"
    [value]="value() ?? ''"
    min="0"
    [max]="decimal() ? 1000000 : 9999"
    [step]="decimal() ? 'any' : 1"
    (input)="apply(field)"
    (blur)="finish(field)"
    (keydown.enter)="field.blur()"
  />`,
})
export class LimitField {
  private readonly injector = inject(Injector);
  readonly value = input<number>();
  readonly valueChange = output<number | undefined>();
  readonly label = input.required<string>();
  readonly placeholder = input.required<string>();
  readonly disabled = input(false);
  readonly decimal = input(false);
  readonly invalid = signal(false);

  protected apply(field: HTMLInputElement): void {
    const n = field.value === '' ? undefined : field.valueAsNumber;
    this.invalid.set(
      field.validity.badInput ||
        (n !== undefined &&
          !(this.decimal()
            ? validResourceLimit(n)
            : Number.isInteger(n) && n >= 0 && n <= 9999)),
    );
    if (this.invalid()) return;
    this.valueChange.emit(n);
    // A preset or reset in the same frame can restore the previous value.
    // Angular skips unchanged bindings, but the native input has been edited.
    afterNextRender(
      {
        write: () => {
          if (!this.invalid() && this.value() !== n)
            field.value = String(this.value() ?? '');
        },
      },
      { injector: this.injector },
    );
  }

  protected finish(field: HTMLInputElement): void {
    if (this.invalid()) {
      field.value = String(this.value() ?? '');
      this.invalid.set(false);
    }
  }
}
