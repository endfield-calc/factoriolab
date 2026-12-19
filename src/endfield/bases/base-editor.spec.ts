import { CdkDragDrop } from '@angular/cdk/drag-drop';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { EMPTY, of } from 'rxjs';

import rawData from '/public/data/aef/data.json';
import rawHash from '/public/data/aef/hash.json';
import rawTransfer from '/public/data/aef/transfer.json';
import { ObjectiveForm } from '~/components/objective-form';
import { Picker } from '~/components/picker/picker';
import { Select } from '~/components/select/select';
import { ModData } from '~/data/schema/mod-data';
import { rational } from '~/rational/rational';
import { ObjectiveType } from '~/state/objectives/objective-type';
import { ObjectiveUnit } from '~/state/objectives/objective-unit';
import { PreferencesStore } from '~/state/preferences/preferences-store';
import { DisplayRate } from '~/state/settings/display-rate';
import { SettingsStore } from '~/state/settings/settings-store';
import { TestModule } from '~/tests/test-module';

import { endfieldAdjustmentProvider } from '../adapters/calculation-extension';
import { EndfieldTransferData } from '../domain/transfer';
import { BaseCalculation } from './base-calculation';
import { BaseEditor } from './base-editor';
import { BasePlanStore, decodeBasePlan } from './base-plan';
import { BaseResults } from './base-results';

function setupEditor(): {
  fixture: ComponentFixture<BaseEditor>;
  editor: BaseEditor;
  plan: BasePlanStore;
  picker: Picker;
  preferences: PreferencesStore;
  settings: SettingsStore;
  form: ObjectiveForm;
  units: () => Select<ObjectiveUnit>;
} {
  TestBed.configureTestingModule({
    imports: [TestModule, BaseEditor],
    providers: [
      endfieldAdjustmentProvider,
      { provide: SettingsStore, useClass: SettingsStore },
    ],
  });
  const preferences = TestBed.inject(PreferencesStore);
  preferences.apply({ paused: true, convertObjectiveValues: true });
  const settings = TestBed.inject(SettingsStore);
  settings.apply({ modId: 'aef', displayRate: DisplayRate.PerMinute });
  settings['modDataResource'].set(rawData as unknown as ModData);
  settings['modHashResource'].set(rawHash);
  settings['transferResource'].set(rawTransfer as EndfieldTransferData);
  const plan = TestBed.inject(BasePlanStore);
  plan.apply({ mode: 'bases' });
  const picker = TestBed.inject(Picker);
  const fixture = TestBed.createComponent(BaseEditor);
  const editor = fixture.componentInstance;
  const form = editor['form'];
  const units = (): Select<ObjectiveUnit> =>
    fixture.debugElement.query(By.css('.cdk-drag lab-select'))
      .componentInstance as Select<ObjectiveUnit>;
  return { fixture, editor, plan, picker, preferences, settings, form, units };
}

describe('BaseEditor', () => {
  it('shows the restored region on first render and after returning from draft', async () => {
    TestBed.configureTestingModule({ imports: [TestModule, BaseEditor] });
    const plan = TestBed.inject(BasePlanStore);
    plan.set(decodeBasePlan('b*map02_lv002'));
    const fixture = TestBed.createComponent(BaseEditor);
    const select = (): HTMLSelectElement =>
      (fixture.nativeElement as HTMLElement).querySelector('select')!;
    fixture.detectChanges();
    await fixture.whenStable();
    expect(select().value).toBe('jinlong');

    plan.apply({ mode: 'draft' });
    fixture.detectChanges();
    plan.apply({ mode: 'bases' });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(select().value).toBe('jinlong');
    select().value = 'tundra';
    select().dispatchEvent(new Event('change'));
    expect(plan.selected()).toBe('map01_lv001');
  });

  it('keeps the base form separate and edits duplicate rows in display units', () => {
    const { editor, plan, picker, form } = setupEditor();
    expect(form).not.toBe(TestBed.inject(ObjectiveForm));
    expect(editor['typeOptions'].map((option) => option.value)).toEqual([
      ObjectiveType.Output,
      ObjectiveType.Limit,
      ObjectiveType.Maximize,
    ]);
    expect(editor['unitOptions']().map((option) => option.value)).toEqual([
      ObjectiveUnit.Items,
      ObjectiveUnit.Belts,
      ObjectiveUnit.Machines,
    ]);
    const pick = spyOn(picker, 'pickItem').and.returnValues(
      of('iron_nugget'),
      of('iron_nugget'),
      of('iron_powder'),
    );
    form.value.set(rational(90));
    editor['pick']();
    form.value.set(rational(12));
    form.type.set(ObjectiveType.Maximize);
    editor['pick']();
    expect(pick.calls.mostRecent().args[1]).toContain('iron_nugget');
    expect(plan.current().objectives.map((row) => row.value)).toEqual([
      rational(3, 2),
      rational(12),
    ]);
    editor['objectives'].adjustDisplayRate(DisplayRate.PerHour);
    expect(editor['displayValues']()).toEqual([rational(5400), rational(12)]);
    editor['pick'](0);
    editor['drop']({
      previousIndex: 0,
      currentIndex: 1,
    } as CdkDragDrop<unknown>);
    expect(plan.current().objectives.map((row) => row.targetId)).toEqual([
      'iron_nugget',
      'iron_powder',
    ]);
    editor['changeValue'](0, rational(12), ObjectiveType.Limit);
    expect(plan.current().objectives[0].value).toEqual(rational(1, 300));
    editor['remove'](1);
    expect(plan.current().objectives.length).toBe(1);
  });

  it('filters regional recipes and keeps unavailable event rows replaceable', async () => {
    const { fixture, editor, plan, settings, picker } = setupEditor();
    expect(editor['recipeIds']()).not.toContain('copper_nugget');
    plan.selectBase('map02_lv002');
    settings.setActivityMode('limited_formula_1', 'disabled');
    settings.setActivityMode('limited_formula_2', 'disabled');
    const ids = editor['recipeIds']();
    expect(ids).toContain('copper_nugget');
    expect(ids).toContain('liquid_water');
    expect(ids).not.toContain('originium_ore');
    expect(ids).not.toContain('copper_ore-liquid_water');
    expect(ids).not.toContain('__miner_water');
    expect(ids).not.toContain('environment_run_magic_spawner_2');
    const row = {
      targetId: 'activity_xiranite_cmpt',
      unit: ObjectiveUnit.Machines,
      type: ObjectiveType.Output,
      value: rational(3),
    };
    plan.setObjectives(plan.selected(), [row]);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(editor['available'](row)).toBeFalse();
    const root: HTMLElement = fixture.nativeElement;
    const target = root.querySelector<HTMLButtonElement>('.cdk-drag-handle')!;
    expect(target.textContent).toContain('#1');
    const picked = spyOn(picker, 'pickRecipe').and.returnValue(
      of('copper_nugget'),
    );
    target.click();
    expect(picked).toHaveBeenCalledWith(undefined, ids);
    expect(plan.current().objectives[0]).toEqual({
      ...row,
      targetId: 'copper_nugget',
    });
    root.querySelector<HTMLInputElement>('lab-checkbox input')!.click();
    expect(plan.current().requireMachinesOutput).toBeTrue();
    plan.selectBase('map01_lv001');
    expect(plan.current().requireMachinesOutput).toBeFalse();
  });

  it('restores canceled units and converts physical rates only when enabled', async () => {
    const { fixture, editor, picker, plan, units, preferences } = setupEditor();
    const row = {
      targetId: 'iron_nugget',
      unit: ObjectiveUnit.Items,
      type: ObjectiveType.Output,
      value: rational(3, 2),
    };
    plan.setObjectives(plan.selected(), [row]);
    fixture.detectChanges();
    const picked = spyOn(picker, 'pickRecipe').and.returnValues(
      EMPTY,
      of('iron_nugget-iron_ore'),
    );
    units().setValue(ObjectiveUnit.Machines);
    expect(units().value()).toBe(ObjectiveUnit.Items);
    expect(plan.current().objectives[0]).toEqual(row);
    units().setValue(ObjectiveUnit.Machines);
    fixture.detectChanges();
    expect(picked.calls.mostRecent().args[1]).toContain('iron_nugget-iron_ore');
    expect(units().value()).toBe(ObjectiveUnit.Machines);
    expect(plan.current().objectives[0].value).toEqual(rational(3));
    units().setValue(ObjectiveUnit.Belts);
    fixture.detectChanges();
    expect(plan.current().objectives[0]).toEqual({
      ...row,
      unit: ObjectiveUnit.Belts,
      value: rational(3),
    });
    preferences.apply({ convertObjectiveValues: false });
    units().setValue(ObjectiveUnit.Items);
    fixture.detectChanges();
    expect(editor['displayValues']()[0]).toEqual(rational(3));
    editor['changeValue'](0, rational(7), ObjectiveType.Maximize);
    preferences.apply({ convertObjectiveValues: true });
    units().setValue(ObjectiveUnit.Belts);
    expect(plan.current().objectives[0].value).toEqual(rational(7));
    await fixture.whenStable();
  });

  it('converts a machine limit by gross input and reports a missing conversion', async () => {
    const { fixture, editor, plan, units } = setupEditor();
    plan.selectBase('map02_lv002');
    const row = {
      targetId: 'formation_magic_ming_item_copper_ming_1',
      unit: ObjectiveUnit.Machines,
      type: ObjectiveType.Limit,
      value: rational(10),
    };
    plan.setObjectives(plan.selected(), [row]);
    fixture.detectChanges();
    units().setValue(ObjectiveUnit.Items);
    expect(plan.current().objectives[0]).toEqual({
      ...row,
      targetId: 'copper_nugget',
      unit: ObjectiveUnit.Items,
      value: rational.one,
    });
    const ore = {
      ...row,
      unit: ObjectiveUnit.Items,
      type: ObjectiveType.Output,
      targetId: 'originium_ore',
    };
    plan.setObjectives(plan.selected(), [ore]);
    fixture.detectChanges();
    units().setValue(ObjectiveUnit.Machines);
    expect(editor['incompatible']()).toBe(ore);
    expect(units().value()).toBe(ObjectiveUnit.Items);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain(
      'endfield.bases.noConversion',
    );
  });

  it('distinguishes an unbounded objective and labels only numeric recipe rows', () => {
    TestBed.configureTestingModule({ imports: [TestModule, BaseResults] });
    TestBed.inject(BasePlanStore).apply({ mode: 'bases' });
    const fixture = TestBed.createComponent(BaseResults);
    spyOn(TestBed.inject(BaseCalculation), 'result').and.returnValue({
      resultType: 'failed',
      simplexStatus: 'unbounded',
      bases: {},
      regions: {},
      transfers: [],
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain(
      'endfield.bases.unbounded',
    );
    expect(fixture.componentInstance['isObjectiveRow']('2')).toBeTrue();
    expect(
      fixture.componentInstance['isObjectiveRow']('ef:resource:iron_ore'),
    ).toBeFalse();
    expect(fixture.componentInstance['isObjectiveRow']()).toBeFalse();
  });
});
