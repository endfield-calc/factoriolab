import { CdkDragDrop } from '@angular/cdk/drag-drop';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import rawData from '/public/data/aef/data.json';
import { ModData } from '~/data/schema/mod-data';
import { rational } from '~/rational/rational';
import {
  mockObjective1,
  mockObjective5,
  mockObjectiveBase,
} from '~/tests/mocks/objective';
import { TestModule } from '~/tests/test-module';

import { Objectives } from './objectives';

describe('Objectives', () => {
  let component: Objectives;
  let fixture: ComponentFixture<Objectives>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [TestModule, Objectives],
    }).compileComponents();

    fixture = TestBed.createComponent(Objectives);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  describe('drop', () => {
    it('should call the objectives store with the new order', () => {
      spyOn(component['objectivesStore'], 'setOrder');
      spyOn<any>(component, 'objectives').and.returnValue(['a', 'b']);
      component.drop({ previousIndex: 0, currentIndex: 1 } as CdkDragDrop<
        string[]
      >);
      expect(component['objectivesStore'].setOrder).toHaveBeenCalledWith([
        'b',
        'a',
      ] as any);
    });
  });

  describe('openPicker', () => {
    it('should open the picker and add an objective', () => {
      spyOn(component['objectiveForm'], 'openPicker').and.returnValue(
        of(mockObjectiveBase),
      );
      spyOn(component['objectivesStore'], 'add');
      component.openPicker();
      expect(component['objectivesStore'].add).toHaveBeenCalledWith(
        mockObjectiveBase,
      );
    });
  });

  describe('changeTarget', () => {
    it('keeps a compatible miner but clears it when switching to a furnace', () => {
      const settings = component['settingsStore'];
      settings.apply({ modId: 'aef', locationIds: new Set(['jinlong']) });
      settings['modDataResource'].set(rawData as unknown as ModData);
      const store = component['objectivesStore'];
      const mining = {
        ...mockObjective5,
        targetId: 'originium_ore',
        machineId: 'miner_3',
        overclock: rational(125),
      };
      const furnace = 'xiranite_powder-carbon_enr';
      spyOn(component['picker'], 'pickRecipe').and.returnValues(
        of('quartz_sand'),
        of(furnace),
      );
      store.set({ [mining.id]: mining });
      component.changeTarget(store.objectives()[0]);
      expect(store.state()[mining.id].machineId).toBe('miner_3');
      expect(store.objectives()[0].overclock).toEqual(rational(125));

      component.changeTarget(store.objectives()[0]);
      expect(store.state()[mining.id].machineId).toBeUndefined();
      expect(store.state()[mining.id].overclock).toBeUndefined();
      expect(store.objectives()[0].machineId).toBe('xiranite_oven_1');

      // Previously saved objectives may still contain the old machine.
      store.set({ [mining.id]: { ...mining, targetId: furnace } });
      expect(store.objectives()[0].machineId).toBe('xiranite_oven_1');
      expect(store.objectives()[0].overclock).not.toEqual(rational(125));
      expect(store.state()[mining.id].machineId).toBe('miner_3');
    });

    it('should pick a recipe', () => {
      spyOn(component['picker'], 'pickRecipe').and.returnValue(of('id'));
      spyOn(component['objectivesStore'], 'updateRecord');
      component.changeTarget(mockObjective5);
      expect(component['objectivesStore'].updateRecord).toHaveBeenCalledWith(
        mockObjective5.id,
        { targetId: 'id' },
      );
    });

    it('should pick an item', () => {
      spyOn(component['picker'], 'pickItem').and.returnValue(of('id'));
      spyOn(component['objectivesStore'], 'updateRecord');
      component.changeTarget(mockObjective1);
      expect(component['objectivesStore'].updateRecord).toHaveBeenCalledWith(
        mockObjective1.id,
        { targetId: 'id' },
      );
    });
  });
});
