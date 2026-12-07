import { computed, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { AdjustedDataset } from '~/models/dataset';
import { DisplayRate, displayRateInfo } from '~/models/enum/display-rate';
import { ObjectiveType } from '~/models/enum/objective-type';
import { ObjectiveUnit } from '~/models/enum/objective-unit';
import { rational } from '~/models/rational';
import { Mocks, TestModule } from '~/tests';

import { ResourceInputComponent } from './resource-input.component';

describe('ResourceInputComponent', () => {
  let component: ResourceInputComponent;
  let fixture: ComponentFixture<ResourceInputComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [TestModule, ResourceInputComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(ResourceInputComponent);
    component = fixture.componentInstance;
  });

  it('should create', () => {
    fixture.detectChanges();
    expect(component).toBeTruthy();
  });

  it('offers only catalog sources and excludes a single destination', () => {
    const dataset = signal<AdjustedDataset>({
      ...Mocks.adjustedDataset,
      locationIds: ['tundra', 'jinlong', 'unavailable'],
      itemEntities: {
        ...Mocks.adjustedDataset.itemEntities,
        domain_key_tundra: {
          id: 'domain_key_tundra',
          name: '',
          category: '__domain_transfer',
          row: 0,
        },
        domain_key_jinlong: {
          id: 'domain_key_jinlong',
          name: '',
          category: '__domain_transfer',
          row: 0,
        },
      },
    });
    const settings = signal({
      ...component.settings(),
      locationIds: new Set(['tundra']),
    });
    component.data = dataset;
    component.settings = settings;
    expect(component.transferSourceOptions()).toEqual(['jinlong']);
    settings.update((old) => ({ ...old, locationIds: new Set() }));
    expect(component.transferSourceOptions()).toEqual([]);
    settings.update((old) => ({ ...old, locationIds: new Set(['unknown']) }));
    expect(component.transferSourceOptions()).toEqual([]);
    settings.update((old) => ({ ...old, locationIds: new Set(['jinlong']) }));
    expect(component.transferSourceOptions()).toEqual(['tundra']);
    settings.update((old) => ({
      ...old,
      locationIds: new Set(['tundra', 'jinlong']),
    }));
    expect(component.transferSourceOptions()).toEqual(['tundra', 'jinlong']);
    dataset.update((old) => {
      const { domain_key_jinlong: _removed, ...itemEntities } =
        old.itemEntities;
      return { ...old, itemEntities };
    });
    expect(component.transferSourceOptions()).toEqual(['tundra']);
  });

  it('writes a transfer objective only while the source is valid', () => {
    component.objectives = computed(() => []);
    const rate = signal(displayRateInfo[DisplayRate.PerMinute]);
    component.settingsSvc.displayRateInfo = rate;
    component.data = signal({
      ...Mocks.adjustedDataset,
      locationIds: ['tundra', 'jinlong'],
      itemEntities: {
        ...Mocks.adjustedDataset.itemEntities,
        domain_key_tundra: {
          id: 'domain_key_tundra',
          name: '',
          category: '__domain_transfer',
          row: 0,
        },
        domain_key_jinlong: {
          id: 'domain_key_jinlong',
          name: '',
          category: '__domain_transfer',
          row: 0,
        },
      },
    });
    const settings = signal({
      ...component.settings(),
      locationIds: new Set(['tundra']),
    });
    component.settings = settings;
    component.objectivesSvc.baseObjectives = computed(() =>
      Object.values(component.objectivesSvc.state()),
    );
    const setOrder = spyOn(
      component.objectivesSvc,
      'setOrder',
    ).and.callThrough();
    component.ready.set(true);
    component.enableDomainTransfer.set(true);
    component.transferSource.set('jinlong');
    fixture.detectChanges();
    expect(setOrder).toHaveBeenCalledWith(
      jasmine.arrayContaining([
        jasmine.objectContaining({
          type: ObjectiveType.DomainTransfer,
          targetId: 'domain_key_jinlong',
        }),
      ]),
    );
    setOrder.calls.reset();
    rate.set(displayRateInfo[DisplayRate.PerHour]);
    fixture.detectChanges();
    expect(Object.values(component.objectivesSvc.state())[0].value).toEqual(
      rational(60),
    );
    expect(setOrder).toHaveBeenCalledTimes(1);
    setOrder.calls.reset();
    settings.update((old) => ({ ...old, locationIds: new Set(['jinlong']) }));
    fixture.detectChanges();
    expect(Object.values(component.objectivesSvc.state())).not.toEqual(
      jasmine.arrayContaining([
        jasmine.objectContaining({ type: ObjectiveType.DomainTransfer }),
      ]),
    );
    component.transferSource.set('unknown');
    fixture.detectChanges();
    expect(setOrder).toHaveBeenCalledTimes(1);
  });

  it('keeps equivalent constraints and replaces changes in one update', () => {
    const service = component.objectivesSvc;
    component.objectives = computed(() => []);
    service.baseObjectives = computed(() =>
      Object.values(service.state()).filter(
        (item) => item.targetId !== 'unavailable',
      ),
    );
    service.addMulti([
      {
        targetId: 'product',
        unit: ObjectiveUnit.Items,
        type: ObjectiveType.Output,
        value: rational(5),
      },
      {
        targetId: 'iron_ore',
        unit: ObjectiveUnit.Machines,
        type: ObjectiveType.ItemLimitOutput,
        value: rational(6),
      },
      {
        targetId: 'iron_ore',
        unit: ObjectiveUnit.Machines,
        type: ObjectiveType.ItemLimit,
        value: rational.zero,
      },
      {
        targetId: 'xiranite_oven_1',
        unit: ObjectiveUnit.Items,
        type: ObjectiveType.MachineLimit,
        value: rational(16),
      },
      {
        targetId: 'unavailable',
        unit: ObjectiveUnit.Machines,
        type: ObjectiveType.ItemLimit,
        value: rational.zero,
      },
    ]);
    fixture.componentRef.setInput('limitItems', [
      { id: 'iron_ore', recipe: 'iron_ore' },
    ]);
    component.limitItemsNum.set({ iron_ore: rational(120) });
    component.limitMachinesNum.set({ xiranite_oven_1: rational(16) });
    component.enableLimitItems.set(true);
    component.enableLimitMachines.set(true);
    component.ready.set(true);
    const setOrder = spyOn(service, 'setOrder').and.callThrough();
    fixture.detectChanges();
    expect(setOrder).not.toHaveBeenCalled();

    component.updateItemLimits('iron_ore', rational(140));
    fixture.detectChanges();
    expect(setOrder).toHaveBeenCalledTimes(1);
    const objectives = Object.values(service.state());
    expect(objectives[0].targetId).toBe('product');
    expect(
      objectives.find((item) => item.type === ObjectiveType.ItemLimitOutput)
        ?.value,
    ).toEqual(rational(7));
    expect(
      objectives.find((item) => item.type === ObjectiveType.MachineLimit)
        ?.value,
    ).toEqual(rational(16));
    expect(
      objectives.some((item) => item.targetId === 'unavailable'),
    ).toBeTrue();

    component.updateItemLimits('iron_ore', rational(140));
    fixture.detectChanges();
    expect(setOrder).toHaveBeenCalledTimes(1);
    component.enableLimitItems.set(false);
    fixture.detectChanges();
    expect(setOrder).toHaveBeenCalledTimes(2);
    const remaining = Object.values(service.state());
    expect(remaining.some((item) => item.targetId === 'iron_ore')).toBeFalse();
    expect(
      remaining.some((item) => item.targetId === 'unavailable'),
    ).toBeTrue();
    expect(
      remaining.find((item) => item.type === ObjectiveType.MachineLimit)?.value,
    ).toEqual(rational(16));
  });

  it('normalizes saved resource machine settings before comparing constraints', () => {
    const service = component.objectivesSvc;
    component.objectives = computed(() => []);
    service.baseObjectives = computed(() => Object.values(service.state()));
    service.load({
      '1': {
        targetId: 'iron_ore',
        unit: ObjectiveUnit.Machines,
        type: ObjectiveType.ItemLimit,
        value: rational.zero,
        machineId: 'electric_miner',
      },
    });
    fixture.componentRef.setInput('limitItems', [
      { id: 'iron_ore', recipe: 'iron_ore' },
    ]);
    component.limitItemsNum.set({ iron_ore: rational.zero });
    component.enableLimitItems.set(true);
    component.ready.set(true);
    const setOrder = spyOn(service, 'setOrder').and.callThrough();
    fixture.detectChanges();
    expect(setOrder).toHaveBeenCalledTimes(1);
    expect(Object.values(service.state())[0].machineId).toBeUndefined();
  });

  it('applies the current per-minute mine totals for both locations', () => {
    component.applyOneKey('tundra');
    expect(component.limitItemsNum()).toEqual({
      originium_ore: rational(560),
      quartz_sand: rational(240),
      iron_ore: rational(1080),
      copper_ore: rational.zero,
      gas_xiranite: rational.zero,
      gas_inert: rational.zero,
    });
    component.applyOneKey('jinlong1.5');
    expect(component.limitItemsNum()).toEqual({
      originium_ore: rational(600),
      quartz_sand: rational.zero,
      iron_ore: rational(120),
      copper_ore: rational(600),
      gas_xiranite: rational(340),
      gas_inert: rational(540),
    });
    expect(component.enableDomainTransfer()).toBeTrue();
    expect(component.transferSource()).toBe('tundra');
    expect(component.limitMachinesNum()['xiranite_oven_1']).toEqual(
      rational(16),
    );
    component.applyOneKeyConfig({
      id: 'load',
      icon: '',
      name: '',
      limitMachines: [{ id: 'xiranite_oven_1', num: rational(12) }],
    });
    expect(component.limitMachinesNum()['xiranite_oven_1']).toEqual(
      rational(12),
    );
  });
});
