import {
  ChangeDetectionStrategy,
  Component,
  input,
  output,
} from '@angular/core';

@Component({
  selector: 'lab-gy-number',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'inline-block w-20 max-w-full' },
  template: `<input
    #field
    type="number"
    class="input text-right tabular-nums"
    [attr.aria-label]="label()"
    [value]="value()"
    [min]="min()"
    [max]="max()"
    [step]="decimal() ? 'any' : 1"
    [attr.inputmode]="decimal() ? 'decimal' : 'numeric'"
    (input)="apply(field)"
    (change)="finish(field)"
    (blur)="finish(field)"
    (keydown.enter)="field.blur()"
  />`,
})
export class Quantity {
  readonly value = input.required<number>();
  readonly label = input.required<string>();
  readonly decimal = input(false);
  readonly min = input(0);
  readonly max = input(9999);
  readonly changed = output<number>();
  protected apply(field: HTMLInputElement): void {
    const n = field.valueAsNumber;
    if (
      n >= this.min() &&
      n <= this.max() &&
      (this.decimal()
        ? Math.round(n * 1000) / 1000 === n
        : Number.isInteger(n)) &&
      n !== this.value()
    )
      this.changed.emit(n);
  }
  protected finish(field: HTMLInputElement): void {
    const value = field.valueAsNumber;
    const n = Number.isFinite(value)
      ? Math.max(
          this.min(),
          Math.min(
            this.max(),
            this.decimal()
              ? Math.round(value * 1000) / 1000
              : Math.round(value),
          ),
        )
      : this.min();
    field.value = String(n);
    if (n !== this.value()) this.changed.emit(n);
  }
}
