import { TestBed } from '@angular/core/testing';

import rawData from '/public/data/aef/data.json';
import rawHash from '/public/data/aef/hash.json';
import rawTransfer from '/public/data/aef/transfer.json';
import { ModData } from '~/data/schema/mod-data';
import { FlowBuilder } from '~/flow/flow-builder';
import { Rational, rational } from '~/rational/rational';
import { ItemsStore } from '~/state/items/items-store';
import type { ObjectiveBase } from '~/state/objectives/objective';
import { ObjectiveType } from '~/state/objectives/objective-type';
import { ObjectiveUnit } from '~/state/objectives/objective-unit';
import { PreferencesStore } from '~/state/preferences/preferences-store';
import { DisplayRate } from '~/state/settings/display-rate';
import { SettingsStore } from '~/state/settings/settings-store';
import { TestModule } from '~/tests/test-module';

import { endfieldAdjustmentProvider } from '../adapters/calculation-extension';
import { EndfieldTransferData } from '../domain/transfer';
import { EndfieldStore } from '../state/endfield-store';
import { BaseCalculation } from './base-calculation';
import {
  BasePlanStore,
  baseRegions,
  decodeBasePlan,
  encodeBasePlan,
} from './base-plan';
import { BaseResults } from './base-results';

function objective(
  targetId: string,
  value = rational.one,
  unit = ObjectiveUnit.Items,
  type = ObjectiveType.Output,
): ObjectiveBase {
  return { targetId, value, unit, type };
}

describe('industrial base plans', () => {
  it('keeps drafts, bases, exact rates and manual zero independent on a round trip', () => {
    const store = new BasePlanStore();
    expect(encodeBasePlan(store.state())).toBeUndefined();
    store.apply({ mode: 'bases' });
    const exact = new Rational(9007199254740993n, 7n);
    const rows = [
      objective('iron_nugget', exact),
      objective('iron_nugget', rational(2, 3), ObjectiveUnit.Belts),
      objective(
        'iron_nugget-iron_ore',
        rational(1, 7),
        ObjectiveUnit.Machines,
        ObjectiveType.Maximize,
      ),
      objective('iron_nugget', exact),
      objective(
        'iron_ore',
        rational.zero,
        ObjectiveUnit.Items,
        ObjectiveType.Limit,
      ),
    ];
    store.setObjectives('map01_lv001', rows);
    store.setRequireMachinesOutput('map01_lv001', true);
    store.edit(
      'map01_lv001',
      'environmentOverrides',
      'run_forge',
      rational.zero,
    );
    store.selectBase('map02_lv002');
    store.setObjectives('map01_lv001', []);
    store.setRequireMachinesOutput('map01_lv001', false);
    store.setObjectives('map02_lv002', [objective('iron_nugget', rational(3))]);
    store.apply({ mode: 'draft' });
    store.setObjectives('map02_lv002', []);
    store.setRequireMachinesOutput('map02_lv002', true);
    const restored = decodeBasePlan(encodeBasePlan(store.state()));
    expect(restored).toEqual(store.state());
    expect(restored.production.map01_lv001).toEqual({
      objectives: rows,
      requireMachinesOutput: true,
      environmentOverrides: { run_forge: rational.zero },
    });
    expect(restored.production.map02_lv002).toEqual({
      objectives: [objective('iron_nugget', rational(3))],
      requireMachinesOutput: false,
      environmentOverrides: {},
    });
    expect(decodeBasePlan().production).toEqual({});
  });

  it('migrates legacy targets to exact item outputs without losing overrides', () => {
    const plan = decodeBasePlan(
      'b*map01_lv001*tundra~r~iron_ore~0*map01_lv001~t~iron_nugget~7/60*map01_lv001~e~run_forge~2',
    );
    expect(plan.production.map01_lv001).toEqual({
      objectives: [objective('iron_nugget', rational(7, 60))],
      requireMachinesOutput: false,
      environmentOverrides: { run_forge: rational(2) },
    });
    expect(plan.resourceOverrides.tundra?.iron_ore).toEqual(rational.zero);
    expect(decodeBasePlan(encodeBasePlan(plan))).toEqual(plan);
  });

  it('keeps a lone output switch and drops the site when restored to defaults', () => {
    const store = new BasePlanStore();
    store.apply({ mode: 'bases' });
    store.setRequireMachinesOutput('map01_lv001', true);
    expect(decodeBasePlan(encodeBasePlan(store.state()))).toEqual(
      store.state(),
    );
    store.setRequireMachinesOutput('map01_lv001', false);
    expect(store.production()).toEqual({});
  });

  it('rejects unsupported objectives before replacing the current rows', () => {
    const store = new BasePlanStore();
    store.apply({ mode: 'bases' });
    const rows = [objective('iron_nugget')];
    store.setObjectives('map01_lv001', rows);
    for (const invalid of [
      objective('iron_ore', rational.one, ObjectiveUnit.Machines),
      objective('iron_nugget', rational(-1)),
      objective('iron_nugget', rational.one, ObjectiveUnit.Wagons),
      objective(
        'iron_nugget',
        rational.one,
        ObjectiveUnit.Items,
        ObjectiveType.Input,
      ),
    ]) {
      store.setObjectives('map01_lv001', [...rows, invalid]);
      expect(store.current().objectives).toEqual(rows);
    }
  });

  it('rejects invalid sites, malformed rates, unsupported rows and duplicate singleton fields', () => {
    const prefix = 'b*map01_lv001*map01_lv001~t~iron_ore~';
    for (const value of [
      'b*stm_tundra_1',
      prefix + '-1',
      prefix + '1/0',
      prefix + '1*map01_lv001~t~iron_ore~2',
      'b*map01_lv001*map01_lv001~e~run~0*map01_lv001~e~run~1',
      'b*map01_lv001*map01_lv001~m*map01_lv001~m',
      'b*map01_lv001*map01_lv001~m~1',
      'b*map01_lv001*map01_lv001~o~iron_ore~1~0',
      'b*map01_lv001*map01_lv001~o~iron_ore~1~0~1~',
      'b*map01_lv001*map01_lv001~o~iron_ore~1~~1',
      'b*map01_lv001*map01_lv001~o~iron_ore~1~1~0',
      'b*map01_lv001*map01_lv001~o~iron_ore~1~0~2',
      'b*map01_lv001*map01_lv001~o~iron_ore~1~0~3',
      'b*map01_lv001*map01_lv001~o~copper_ore-liquid_water~1~3~3',
      'b*map01_lv001*map01_lv001~o~__miner_water~1~0~3',
      'b*map01_lv001*map01_lv001~o~__proto__~1~0~0',
      'b*map01_lv001*map01_lv001~o~iron_ore~1~4~0',
    ])
      expect(() => decodeBasePlan(value)).toThrow();
  });

  it('keeps separate regional extraction rates, including a deliberate zero, when sharing a draft', () => {
    const store = new BasePlanStore();
    store.apply({ mode: 'bases' });
    store.setResource('tundra', 'iron_ore', rational.zero, rational(9));
    store.selectBase('map01_lv007');
    expect(store.resourceOverrides().tundra?.iron_ore).toEqual(rational.zero);
    store.selectBase('map02_lv002');
    store.setResource('jinlong', 'iron_ore', rational(7, 3), rational(6));
    store.apply({ mode: 'draft' });
    const restored = decodeBasePlan(encodeBasePlan(store.state()));
    expect(restored.resourceOverrides).toEqual({
      tundra: { iron_ore: rational.zero },
      jinlong: { iron_ore: rational(7, 3) },
    });
    store.resetRegionResources('jinlong');
    expect(store.resourceOverrides()).toEqual({
      tundra: { iron_ore: rational.zero },
    });
  });

  it('restores preset rates and automatic devices without leaving stale overrides in a link', () => {
    const store = new BasePlanStore();
    store.apply({ mode: 'bases' });
    const site = 'map02_lv002';
    const forge = 'environment_run_magic_spawner_2';
    const preset = rational(6);
    store.selectBase(site);
    store.setResource('jinlong', 'iron_ore', rational.zero, preset);
    store.edit(site, 'environmentOverrides', forge, rational.zero);
    store.selectBase('map01_lv001');
    // A pending field edit from Wuling must not change the newly selected region.
    store.setResource('jinlong', 'iron_ore', rational.one, preset);
    store.edit(site, 'environmentOverrides', forge, rational.one);
    const saved = decodeBasePlan(encodeBasePlan(store.state()));
    expect(saved.resourceOverrides.jinlong?.iron_ore).toEqual(rational.zero);
    expect(saved.production[site]?.environmentOverrides[forge]).toEqual(
      rational.zero,
    );
    store.selectBase(site);
    store.setResource('jinlong', 'iron_ore', preset, preset);
    store.edit(site, 'environmentOverrides', forge);
    store.apply({ mode: 'draft' });
    expect(encodeBasePlan(store.state())).toBeUndefined();
  });
});

describe('regional objective preparation', () => {
  let store: BasePlanStore;
  let settings: SettingsStore;
  let calculation: BaseCalculation;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [TestModule],
      providers: [
        endfieldAdjustmentProvider,
        { provide: SettingsStore, useClass: SettingsStore },
      ],
    });
    settings = TestBed.inject(SettingsStore);
    settings.apply({
      modId: 'aef',
      locationIds: new Set(['tundra', 'jinlong']),
    });
    settings['modDataResource'].set(rawData as unknown as ModData);
    settings['modHashResource'].set(rawHash);
    TestBed.inject(PreferencesStore).apply({ paused: false });
    store = TestBed.inject(BasePlanStore);
    store.apply({ mode: 'bases' });
    calculation = TestBed.inject(BaseCalculation);
  });

  it('sums item and belt outputs per second and preserves source row IDs, weights and machines', () => {
    TestBed.inject(ItemsStore).set({
      iron_nugget: { beltId: 'belt', stack: rational(3) },
    });
    const item = 'iron_nugget';
    const machine = objective(
      'iron_nugget-iron_ore',
      rational(5, 2),
      ObjectiveUnit.Machines,
    );
    const limit = objective(
      item,
      rational(4, 3),
      ObjectiveUnit.Belts,
      ObjectiveType.Limit,
    );
    const maximize = objective(
      item,
      rational(7),
      ObjectiveUnit.Belts,
      ObjectiveType.Maximize,
    );
    store.setObjectives('map01_lv001', [
      objective(item, rational(1, 3)),
      machine,
      objective(item, rational(2, 7), ObjectiveUnit.Belts),
      limit,
      maximize,
      objective(item, rational(1, 3)),
    ]);
    store.setRequireMachinesOutput('map01_lv001', true);
    store.edit(
      'map01_lv001',
      'environmentOverrides',
      'run_forge',
      rational.zero,
    );
    expect(calculation.beltSpeed(item)).toEqual(rational(3, 2));
    for (const displayRate of [DisplayRate.PerHour, DisplayRate.PerSecond]) {
      settings.apply({ displayRate });
      const job = calculation['job']()!;
      expect(job.bases[0]).toEqual({
        id: 'map01_lv001',
        targets: { iron_nugget: rational(23, 21) },
        objectives: [
          { id: '2', ...machine },
          { id: '4', ...limit, unit: ObjectiveUnit.Items, value: rational(2) },
          { id: '5', ...maximize, unit: ObjectiveUnit.Items },
        ],
        requireMachinesOutput: true,
        environmentOverrides: { run_forge: rational.zero },
      });
      expect(job.bases[1].objectives).toEqual([]);
      expect(job.bases[1].requireMachinesOutput).toBeFalse();
    }
  });

  it('shows the same exact regional stock in the worker result, table and flow after a region switch', async () => {
    settings['transferResource'].set(rawTransfer as EndfieldTransferData);
    store.apply(
      decodeBasePlan(
        'b*map01_lv001*map01_lv001~o~iron_cmpt~1~0~0*map01_lv002~o~iron_cmpt~1/3~0~0',
      ),
    );
    const fixture = TestBed.createComponent(BaseResults);
    const flow = TestBed.inject(FlowBuilder);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(calculation.workerError()).toBeUndefined();
    const stock = calculation.result().regions['tundra'].inventory['iron_cmpt'];
    expect(stock.mul(rational(60))).toEqual(rational(80));
    expect(fixture.nativeElement.textContent).toContain('Ferrium Part · 80/m');
    const sites = (): string[] =>
      Array.from(
        fixture.nativeElement.querySelectorAll('details summary'),
        (node: HTMLElement) => node.innerText.trim(),
      );
    expect(sites()).toEqual([
      'endfield.bases.names.map01_lv001',
      'endfield.bases.names.map01_lv002',
    ]);
    const graph = flow.flowData()!;
    const balance = 'warehouse|tundra|iron_cmpt';
    expect(
      graph.links
        .filter((edge) => edge.target === balance)
        .map((edge) => edge.source)
        .sort(),
    ).toEqual(['map01_lv001|i|iron_cmpt', 'map01_lv002|i|iron_cmpt']);
    expect(
      graph.links
        .filter((edge) => edge.source === balance)
        .map((edge) => edge.target),
    ).toEqual(['final|tundra|iron_cmpt']);
    store.selectBase('map02_lv002');
    store.setObjectives('map02_lv002', [objective('iron_cmpt')]);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(sites()).toEqual(['endfield.bases.names.map02_lv002']);
    expect(Object.keys(calculation.result().regions)).toEqual(['jinlong']);
    expect(
      flow.flowData()!.nodes.some((node) => node.id === balance),
    ).toBeFalse();
  });

  it('only waits for the transfer catalog in a receiving region', () => {
    TestBed.inject(EndfieldStore).apply({
      transferEnabled: true,
      transferSource: 'tundra',
    });
    spyOn(settings, 'transferData').and.returnValue(undefined);
    expect(calculation['job']()?.regionId).toBe('tundra');
    store.selectBase('map02_lv002');
    expect(calculation['job']()).toBeUndefined();
    store.selectBase('map01_lv001');
    expect(calculation['job']()?.regionId).toBe('tundra');
  });

  it('checks unavailable targets only in the selected region and keeps the other rows', () => {
    const id = 'iron_bottle-liquid_water';
    const limit = objective(
      id,
      rational.zero,
      ObjectiveUnit.Items,
      ObjectiveType.Limit,
    );
    store.setObjectives('map01_lv001', [limit]);
    expect(calculation['job']()?.bases[0].objectives).toEqual([
      { id: '1', ...limit },
    ]);
    store.setObjectives('map01_lv001', [objective(id)]);
    expect(calculation.missingTargets().map((row) => row.id)).toEqual([id]);
    const rows = [
      objective(id),
      objective(id, rational.one, ObjectiveUnit.Machines),
    ];
    store.setObjectives('map01_lv001', rows);
    expect(calculation['job']()).toBeUndefined();
    expect(calculation.result().resultType).toBe('failed');
    expect(calculation.missingTargets().map((row) => row.id)).toEqual([id]);
    expect(store.current().objectives).toEqual(rows);
    store.selectBase('map02_lv002');
    store.setObjectives('map02_lv002', rows);
    expect(calculation.missingTargets()).toEqual([]);
    const job = calculation['job']()!;
    expect(job.regionId).toBe('jinlong');
    expect(job.bases.map((base) => base.id)).toEqual([...baseRegions.jinlong]);
    expect(Object.keys(calculation.regions())).toEqual(['jinlong']);
    store.selectBase('map01_lv001');
    expect(store.current().objectives).toEqual(rows);
    expect(calculation['job']()).toBeUndefined();
  });

  it('blocks a missing zero machine limit until its activity reopens', () => {
    const event = 'limited_formula_1';
    const id = 'activity_xiranite_enr_cmpt';
    settings.setActivityMode(event, 'disabled');
    const limit = objective(
      id,
      rational.zero,
      ObjectiveUnit.Machines,
      ObjectiveType.Limit,
    );
    store.setObjectives('map01_lv001', [limit]);
    expect(calculation['job']()).toBeUndefined();
    expect(calculation.missingTargets().map((row) => row.id)).toEqual([id]);
    settings.setActivityMode(
      event,
      rawData.endfield.activities[event].recipeUnlocks[id],
    );
    expect(calculation.missingTargets()).toEqual([]);
    expect(calculation['job']()?.bases[0].objectives).toEqual([
      { id: '1', ...limit },
    ]);
  });
});
