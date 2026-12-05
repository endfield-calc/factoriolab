import { TestBed } from '@angular/core/testing';

import rawData from '/public/data/aef/data.json';
import { ModData } from '~/data/schema/mod-data';
import { parseRecipe } from '~/data/schema/recipe';
import { rational } from '~/rational/rational';
import { SettingsStore } from '~/state/settings/settings-store';
import { TestModule } from '~/tests/test-module';
import { Translate } from '~/translate/translate';

import {
  EndfieldEnvironmentObjectives,
  EnvironmentOverrideChange,
} from './environment-objectives';

describe('environment objective editor', () => {
  it('shows the furnace explanation only when the current rows include it', () => {
    TestBed.configureTestingModule({
      imports: [TestModule, EndfieldEnvironmentObjectives],
    });
    const settings = TestBed.inject(SettingsStore);
    settings['modDataResource'].set(rawData as unknown as ModData);
    TestBed.inject(Translate).data.update((translations) => ({
      ...translations,
      'endfield.environment.formationNote': 'FURNACE CAPACITY NOTE',
    }));
    const fixture = TestBed.createComponent(EndfieldEnvironmentObjectives);
    const furnace = 'environment_run_magic_spawner_2';
    const gas = 'environment_run_vaporizer_1_gas_inert';
    const text = (): string => fixture.nativeElement.textContent as string;

    fixture.componentRef.setInput('runs', { [gas]: rational.one });
    fixture.detectChanges();
    expect(text()).not.toContain('FURNACE CAPACITY NOTE');

    fixture.componentRef.setInput('runs', { [furnace]: rational.zero });
    fixture.detectChanges();
    expect(text()).toContain('FURNACE CAPACITY NOTE');

    fixture.componentRef.setInput('runs', {});
    fixture.detectChanges();
    expect(text()).not.toContain('FURNACE CAPACITY NOTE');
  });

  it('edits, fixes an unchanged automatic value, and restores auto', async () => {
    TestBed.configureTestingModule({
      imports: [TestModule, EndfieldEnvironmentObjectives],
    });
    const fixture = TestBed.createComponent(EndfieldEnvironmentObjectives);
    const id = 'environment_run_magic_spawner_2';
    fixture.componentRef.setInput('runs', { [id]: rational(4) });
    fixture.componentRef.setInput('overrides', {});
    fixture.componentRef.setInput('recipes', {
      [id]: parseRecipe({ id, name: 'Forge', time: 1, in: {}, out: {} }),
    });
    const changes: EnvironmentOverrideChange[] = [];
    fixture.componentInstance.overrideChange.subscribe((event) =>
      changes.push(event),
    );
    fixture.detectChanges();
    await fixture.whenStable();
    const input = fixture.nativeElement.querySelector(
      'input',
    ) as HTMLInputElement;
    expect(input.value).toBe('4');
    input.value = '4';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    expect(changes.at(-1)).toEqual({ id, value: rational(4) });
    fixture.componentRef.setInput('overrides', { [id]: rational(4) });
    fixture.detectChanges();
    input.value = '0';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    expect(changes.at(-1)).toEqual({ id, value: rational.zero });
    const button = fixture.nativeElement.querySelector(
      'button',
    ) as HTMLButtonElement;
    button.click();
    expect(changes.at(-1)).toEqual({ id });
  });
});
