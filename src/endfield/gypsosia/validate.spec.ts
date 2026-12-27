import sample from '/public/data/aef/gypsosia.json';

import type { Plan, Region } from './model';
import { assertPlan, assertRegion, restorePlan } from './validate';

describe('Gypsosia data boundary', () => {
  let data: Region;
  let plan: Plan;

  beforeEach(() => {
    const raw: unknown = structuredClone(sample);
    assertRegion(raw);
    data = raw;
    plan = data.presets.find((p) => p.plan.routes.length === 5)!.plan;
  });

  function reject(candidate: unknown): void {
    expect(() => {
      assertPlan(data, candidate);
    }).toThrowError(/Invalid Gypsosia/);
  }

  it('limits stopped counts to built machines even before a host is connected', () => {
    const d = plan.sites['pillars'];
    d.idle = { attar: 5, component: 1, wine: 0 };
    assertPlan(data, plan);
    for (const idle of [
      null,
      undefined,
      [],
      { unknown: 0 },
      { wine: 1 },
      { attar: -1 },
      { attar: 5.5 },
      { attar: 6 },
    ]) {
      reject({ ...plan, sites: { ...plan.sites, pillars: { ...d, idle } } });
    }
  });

  it('rejects missing references, duplicate identities and invalid atlas positions', () => {
    const invalid = (edit: (r: Region) => void): void => {
      const copy = structuredClone(data);
      edit(copy);
      expect(() => {
        assertRegion(copy);
      }).toThrowError(/Invalid Gypsosia/);
    };
    invalid((r) => (r.sites[0].id = r.sites[1].id));
    invalid((r) => (r.items[0].id = '__proto__'));
    invalid((r) => (r.items[0].icon = 32));
    invalid((r) => (r.housing.icon = r.items[0].icon));
    invalid((r) => (r.housing.levels[0].demand = { fruit: 6 }));
    invalid((r) => (r.machines[0].adjacent = 'unknown'));
    invalid(
      (r) =>
        (r.machines.find((m) => m.id === 'weaver')!.adjacent = 'weaverSilo'),
    );
    invalid((r) => (r.machines[0].adjacent = r.machines[0].id));
    invalid((r) => (r.recipes[0].machine = 'unknown'));
    invalid((r) => (r.recipes[0].inputs = { unknown: 1 }));
    invalid((r) => (r.recipes[0].source = 'V99 01:18'));
    invalid((r) => (r.recipes[0].source = 'V01'));
    invalid((r) => (r.references[0] = 'V01 00:60'));
    invalid((r) => (r.shop.source = 'V01 ?'));
    invalid((r) => (r.readings![0].site = 'unknown'));
    invalid((r) => (r.readings![0].source = 'V99 10:01'));
    invalid((r) => (r.readings![0].source = r.readings![1].source));
    invalid((r) => (r.readings![0].balance = ''));
    invalid((r) => (r.readings![0].income = ''));
    invalid((r) => (r.readings![0].income = null));
    invalid((r) => (r.readings![0].researchSpeed = 4));
    invalid((r) => (r.researchSpeeds = null as never));
    invalid((r) => (r.readings![0].population.songseeker = null));
    invalid(
      (r) =>
        (r.machines.find((m) => m.id === 'mine')!.grid!.terrain!.count = 0),
    );
    invalid(
      (r) =>
        (r.machines.find((m) => m.id === 'mine')!.grid!.terrain!.source =
          'V81 04:00'),
    );
    invalid((r) => (r.readings![0].free.echoling = 91));
    invalid((r) => (r.readings![0].shortage.echoling = 1));
    invalid((r) => (r.readings![0].population.songseeker = -1));
    invalid((r) => (r.readings![0].shortage.songseeker = -1));
    invalid((r) => (r.readings![0].products!.net = { fruit: 1 }));
    invalid((r) => (r.readings![0].products!.net['robe'] = 0.5));
    invalid((r) => (r.readings![0].products!.triangles = ['fruit']));
    invalid((r) => (r.readings![0].products!.triangles = ['wine', 'wine']));
    invalid((r) => (r.readings![0].products!.partial = true));
    invalid(
      (r) =>
        (r.readings!.find((row) => row.products?.partial)!.products!.net = {}),
    );
    invalid(
      (r) =>
        (r.readings!.find((row) => row.products?.partial)!.products!.net = {
          fruit: 1,
        }),
    );
    invalid(
      (r) =>
        (r.readings!.find((row) => row.products?.partial)!.products!.triangles =
          ['wine']),
    );
    delete data.readings;
    assertRegion(data);
    invalid((r) => (r.sources['V16'] = 'https://'));
    invalid((r) => {
      delete r.sources['V16'];
    });
    invalid((r) => (r.items.find((i) => i.id === 'dust')!.id = 'money'));
    invalid((r) => (r.recipes[0].research = true));
    invalid((r) => (r.recipes[0].estimates = ['foo']));
    invalid((r) => {
      const [a, b] = r.recipes;
      a.inputs = { [b.item]: 1 };
      b.inputs = { [a.item]: 1 };
    });
    invalid((r) => (r.recipes[0].quantity = 0));
    invalid((r) => (r.sites[0].resources = ['unknown']));
    invalid((r) => (r.trade.slotSize = NaN));
    invalid((r) => (r.trade.colors[0] = 'unknown'));
    invalid((r) => (r.trade.source = 'V99 01:13'));
    invalid((r) => (r.shop.balance = -1));
    invalid((r) => (r.researchSpeeds = []));
    invalid((r) => (r.researchCycles = []));
    invalid((r) => (r.researchCycles[0].seconds = 10));
    invalid((r) => (r.researchCycles[1].source = 'V90 00:01'));
    invalid((r) => (r.sites[0].plots![0].used = 1000));
    invalid((r) => (r.sites[0].plots![0].counts = { orchid: 6, fruit: 5 }));
    invalid((r) => (r.sites[0].plots![0].counts = { harmonium: 1 }));
    invalid((r) => (r.sites[0].plots![0].source = 'missing'));
    invalid((r) => (r.housing.levels[1].step = 4));
    invalid((r) => (r.housing.levels[1].estimates = ['wine']));
    invalid((r) => (r.housing.levels[1].id = r.housing.levels[0].id));
    invalid(
      (r) =>
        (r.recipes.find((f) => f.item === 'attar')!.inputs = { component: 1 }),
    );
    invalid((r) => (r.recipes[0].jobs = 0));
    invalid(
      (r) => (r.machines.find((m) => m.id === 'lab')!.adjacent = 'weaver'),
    );
    invalid(
      (r) => (r.machines.find((m) => m.id === 'weaverSilo')!.adjacent = 'lab'),
    );
    invalid((r) => (r.presets[0].focus = 'unknown'));
    invalid((r) => (r.presets[0].plan.treasury.price = 0));
  });

  it('keeps raw gathering local while permitting independent supply and human shortages', () => {
    const d = plan.sites['pillars'];
    d.emptyHosts = { weaver: 1, processor: 2 };
    assertPlan(data, plan);
    for (const emptyHosts of [
      null,
      { lab: 1 },
      { weaver: -1 },
      { processor: 1.5 },
      { weaver: 10000 },
    ])
      reject({
        ...plan,
        sites: { ...plan.sites, pillars: { ...d, emptyHosts } },
      });
    d.supply['fruit'] = 1.001;
    d.plotEfficiency = { orchid: 80 };
    for (const plotEfficiency of [
      null,
      { orchid: 0 },
      { orchid: 100.1 },
      { fruit: 80 },
      { salve: 75 },
    ]) {
      reject({
        ...plan,
        sites: { ...plan.sites, pillars: { ...d, plotEfficiency } },
      });
    }
    d.reserved.echoling = 9999;
    d.machines['fruit'] = 0;
    assertPlan(data, plan);
    d.machines['fruit'] = 1;
    reject(plan);
    d.machines['fruit'] = 0;
    for (const n of [Infinity, NaN, -1, 1.0001, 1e6 + 1]) {
      d.supply['fruit'] = n;
      reject(plan);
    }
  });

  it('checks home identities and paused quantities and keeps opt-in limits local', () => {
    const d = plan.sites['pillars'];
    d.homes = { lodge: 2 };
    d.paused = { lodge: { attar: 2 } };
    d.facilityLimits = { planter: 0, mine: 2, lab: 1 };
    assertPlan(data, plan); // overbuilding a manual plan is allowed, but flagged in the ledger
    for (const field of [
      { homes: null },
      { homes: { unknown: 0 } },
      { homes: { lodge: -1 } },
      { homes: { lodge: 2.01 } },
      { homes: { lodge: 1 } },
      { paused: null },
      { paused: { unknown: {} } },
      { paused: { lodge: { wine: 0 } } },
      { paused: { lodge: { attar: 3 } } },
      { paused: { lodge: { attar: -1 } } },
      { paused: { starter: { attar: 1 } } },
      { facilityLimits: null },
      { facilityLimits: { weaver: 1 } },
      { facilityLimits: { constructor: 0 } },
      { facilityLimits: { planter: -1 } },
      { facilityLimits: { planter: 1.001 } },
      { facilityLimits: { lab: 10000 } },
    ])
      reject({
        ...plan,
        sites: { ...plan.sites, pillars: { ...d, ...field } },
      });
    plan.changes['attar'] = {
      seconds: 5,
      quantity: 1,
      jobs: 0,
      role: 'echoling',
      inputs: { orchid: 1 },
    };
    reject(plan);
  });

  it('only migrates old preview recipe edges and previously legal vacancies', () => {
    const old = '2.0-preview.20261226';
    const d = plan.sites['rift'];
    d.vacancies = { component: 1, harmonium: 3 };
    const original = {
      seconds: 15,
      quantity: 2,
      jobs: 4,
      role: 'echoling' as const,
      inputs: { harmonium: 3 },
    };
    plan.changes['gold'] = original;
    reject(plan);
    const fixed = restorePlan(data, plan, old);
    assertPlan(data, fixed);
    expect(fixed.changes['gold']).toEqual({
      ...original,
      inputs: { crystal: 3 },
    });
    expect(fixed.changes['harmonium'].jobs).toBe(3);
    expect(fixed.changes['component'].jobs).toBe(2);
    expect(fixed.sites['rift'].vacancies).toEqual({
      component: 1,
      harmonium: 3,
    });
    expect(plan.changes['gold'].inputs).toEqual({ harmonium: 3 });
    expect(restorePlan(data, plan, undefined)).toEqual(fixed);
    expect(() => restorePlan(data, plan, data.version)).toThrow();
    expect(() => restorePlan(data, plan, 'unknown')).toThrow();
    d.vacancies['harmonium'] = 4;
    expect(() => restorePlan(data, plan, old)).toThrow();
    d.vacancies = { component: 3 };
    expect(() => restorePlan(data, plan, old)).toThrow();
    d.vacancies = {};
    d.machines = {};
    const clean = restorePlan(data, plan, old);
    expect(clean.changes['gold'].inputs).toEqual({ crystal: 3 });
    expect(Object.keys(clean.changes)).toEqual(['gold']);
    plan.changes['gold'].inputs['crystal'] = 1;
    expect(() => restorePlan(data, plan, old)).toThrow();
  });

  it('allows only coefficient edits and caps vacancies by the edited jobs', () => {
    const f = data.recipes.find(
      (recipe) => Object.keys(recipe.inputs).length > 0,
    )!;
    const change = {
      inputs: { ...f.inputs },
      role: f.role,
      seconds: 7,
      quantity: 2,
      jobs: 2,
    };
    const d = plan.sites[data.sites[0].id];
    d.vacancies = { [f.item]: 1 };
    d.machines = {};
    reject(plan);
    plan.changes[f.item] = change;
    d.machines[f.item] = 3;
    d.vacancies[f.item] = 6;
    assertPlan(data, plan);
    for (const patch of [
      { seconds: 0 },
      { quantity: 1.2 },
      { jobs: 1 },
      { role: 'unknown' },
      { inputs: {} },
      { inputs: { [f.item]: 1 } },
      { machine: f.machine },
    ]) {
      reject({ ...plan, changes: { [f.item]: { ...change, ...patch } } });
    }
  });

  it('rejects missing, inherited, extra and unsafe keys even on sparse maps', () => {
    reject({ ...plan, sites: {} });
    reject({ ...plan, extra: true });
    reject(Object.create(plan));
    for (const key of ['__proto__', 'toString', 'constructor', 'unknown']) {
      plan.sites[data.sites[0].id].stock = { [key]: 1 };
      reject(plan);
    }
  });

  it('reserves one vehicle per route, with one cargo, valid endpoints and nonempty slots', () => {
    const [r, second] = plan.routes;
    for (const patch of [
      { truck: second.truck },
      { truck: 0 },
      { from: r.to },
      { to: 'unknown' },
      { item: data.items.find((i) => !i.freight)!.id },
      { slots: 0 },
      { slots: plan.fleet[r.truck - 1] + 1 },
      { seconds: 3601 },
    ]) {
      const routes = [{ ...r, ...patch }, second];
      reject({ ...plan, routes });
    }
    plan.routes = [];
    plan.fleet = [];
    assertPlan(data, plan);
    plan.fleet.push(7);
    reject(plan);
  });
});
