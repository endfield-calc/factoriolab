import { loadModule, Model, Variable } from 'glpk-ts';

import sample from '/public/data/aef/gypsosia.json';

import {
  District,
  Formula,
  formulas,
  Plan,
  planSize,
  Region,
  Route,
} from './model';
import { optimize } from './optimizer';
import { assertPlan, assertRegion } from './validate';

function fixture(): { data: Region; plan: Plan } {
  const name = { zh: '测试', en: 'Test' };
  const formula = (
    item: string,
    overrides: Partial<Formula> = {},
  ): Formula => ({
    item,
    machine: item,
    inputs: {},
    seconds: 5,
    quantity: 1,
    jobs: 3,
    role: 'echoling',
    source: '',
    estimates: [],
    ...overrides,
  });
  const recipes = [
    formula('fruit'),
    formula('flower'),
    formula('balm', { inputs: { fruit: 1 }, machine: 'food' }),
    formula('oil', { inputs: { flower: 1 }, machine: 'food' }),
    formula('bottle', { machine: 'annex', role: 'songseeker' }),
    formula('wine', { machine: 'annex', role: 'songseeker' }),
    formula('gear', {
      research: true,
      role: 'songseeker',
      seconds: 120,
      jobs: 2,
    }),
  ];
  const raw = ['fruit', 'flower'];
  const district = (): District => ({
    population: { echoling: 90, songseeker: 10 },
    reserved: { echoling: 75, songseeker: 0 },
    demand: {},
    supply: {},
    stock: {},
    machines: {},
    vacancies: {},
  });
  const plan: Plan = {
    sites: { west: district(), east: district() },
    researchLevel: 1,
    fleet: [8, 8],
    routes: [],
    changes: {},
    treasury: { balance: 0, threshold: 0, price: 50000, purchase: 0 },
  };
  const data: Region = {
    schemaVersion: 3,
    version: 'test',
    name,
    sites: [
      { id: 'west', name, resources: raw },
      { id: 'east', name, resources: [] },
    ],
    items: recipes.map(({ item }) => ({
      id: item,
      name,
      kind: raw.includes(item) ? 'raw' : 'resident',
      freight: item !== 'gear',
      icon: 0,
    })),
    machines: [...new Set(recipes.map((f) => f.machine))].map((id) => ({
      id,
      name,
      icon: 0,
      adjacent: id === 'annex' ? 'food' : undefined,
    })),
    recipes,
    housing: { name, icon: 0, levels: [] },
    trade: {
      source: 'V01 00:01',
      colors: [],
      truckLimit: 8,
      capacities: [4, 6, 8],
      slotSize: 6,
      seconds: 60,
    },
    income: { exempt: 15, echoling: 3.6, songseeker: 6 },
    shop: {
      source: 'V01 00:01',
      balance: 0,
      price: 5000000,
      discounted: 50000,
      stock: 100,
      batch: 99,
    },
    researchSpeeds: [1, 2, 3],
    research: structuredClone(sample.research),
    presets: [],
    sources: {},
    references: [],
    observations: [],
  };
  return { data, plan };
}

function shipment(truck: number, slots: number, seconds = 60): Route {
  return { from: 'west', to: 'east', item: 'fruit', truck, slots, seconds };
}

describe('Gypsosia full staffing recommendations', () => {
  beforeAll(async () => {
    await loadModule(
      typeof window === 'undefined'
        ? 'node_modules/glpk-wasm/dist/glpk.all.wasm'
        : 'glpk.all.wasm',
    );
  });

  it('matches independently enumerated dispatch costs for all three five-truck variants', () => {
    const data: unknown = structuredClone(sample);
    assertRegion(data);
    for (const [preset, expected] of [
      ['five', 3215],
      ['double', 3241],
      ['settled', 3338],
    ] as const) {
      const original = data.presets.find((p) => p.id === preset)!.plan;
      const result = optimize(data, original, true, 15000);
      expect(result.status).withContext(preset).toBe('optimal');
      const plan = result.plan!;
      assertPlan(data, plan);
      for (const [id, site] of Object.entries(plan.sites)) {
        expect(site.homes).toEqual(original.sites[id].homes);
        expect(site.demand).toEqual(original.sites[id].demand);
        expect(site.machines['component'] ?? 0).toBe(0);
      }
      let cost = 0;
      for (const site of Object.values(plan.sites)) {
        for (const f of formulas(data, plan))
          cost += 10 * f.jobs * (site.machines[f.item] ?? 0);
      }
      for (const r of plan.routes) cost += 30 + r.slots;
      expect(cost).withContext(preset).toBe(expected);
    }
  }, 40000);

  it('starts a new layout without retaining idle machines or empty jobs from the manual layout', () => {
    const { data, plan } = fixture();
    const d = plan.sites['west'];
    d.demand = { fruit: 12 };
    d.machines = { fruit: 2 };
    d.idle = { fruit: 2 };
    d.vacancies = { fruit: 4 };
    for (const automatic of [false, true]) {
      const result = optimize(data, plan, automatic);
      expect(result.status).toBe('optimal');
      const next = result.plan!.sites['west'];
      expect(next.machines).toEqual({ fruit: 1 });
      expect(next.vacancies).toEqual({});
      expect(next.idle).toBeUndefined();
    }
    expect(d.idle).toEqual({ fruit: 2 });
    expect(d.vacancies).toEqual({ fruit: 4 });
  });

  it('sizes independent zero-job labs exactly at and between batches, including the machine cap', () => {
    const data: unknown = structuredClone(sample);
    assertRegion(data);
    const plan = structuredClone(
      data.presets.find((p) => p.id === 'empty')!.plan,
    );
    const d = plan.sites['pillars'];
    d.population = { echoling: 0, songseeker: 0 };
    plan.researchLevel = 3;
    for (const [target, count] of [
      [0, 0],
      [0.001, 1],
      [1, 1],
      [1.001, 2],
      [9999, 9999],
    ]) {
      d.demand = { component: target };
      assertPlan(data, plan);
      for (const auto of [true, false]) {
        const result = optimize(data, plan, auto);
        expect(result.status).withContext(String(target)).toBe('optimal');
        expect(result.plan?.sites['pillars'].machines['component'] ?? 0).toBe(
          count,
        );
      }
    }
    d.demand = { component: 9999.001 };
    expect(optimize(data, plan, false).status).toBe('infeasible');
    d.demand = { component: 0.751 };
    d.facilityLimits = { lab: 1 };
    plan.researchLevel = 2;
    expect(optimize(data, plan, true).status).toBe('infeasible');
    d.supply = { component: 0.001 };
    expect(
      optimize(data, plan, true).plan?.sites['pillars'].machines['component'],
    ).toBe(1);
    d.supply = { component: 0.751 };
    expect(optimize(data, plan, false).plan?.sites['pillars'].machines).toEqual(
      {},
    );
    plan.changes['component'] = {
      seconds: 120,
      jobs: 2,
      role: 'songseeker',
      quantity: 1,
      inputs: {},
    };
    d.supply = {};
    d.demand = { component: 0.75 };
    assertPlan(data, plan);
    expect(optimize(data, plan, true).status).toBe('infeasible');
  });

  it('keeps exact fractional lab columns and handles zero population without division in either mode', () => {
    const data: unknown = structuredClone(sample);
    assertRegion(data);
    const plan = structuredClone(
      data.presets.find((p) => p.id === 'empty')!.plan,
    );
    const { rift, pillars } = plan.sites;
    plan.researchLevel = 3;
    plan.fleet = [4];
    for (const d of Object.values(plan.sites))
      d.population = { echoling: 0, songseeker: 0 };
    for (const auto of [false, true]) {
      // A local shortage cannot be covered by another site's excess gear.
      rift.supply = { component: 10 };
      pillars.demand = { component: 0.001 };
      pillars.supply = {};
      expect(optimize(data, plan, auto).status).toBe('infeasible');
      pillars.supply = { component: 0.001 };
      const zero = optimize(data, plan, auto);
      expect(zero.status).toBe('optimal');
      expect(zero.plan!.sites['pillars'].machines).toEqual({});
      rift.population.songseeker = 1;
      pillars.supply = {};
      pillars.demand = { component: 0.026 };
      expect(
        optimize(data, plan, auto).plan!.sites['pillars'].machines,
      ).toEqual({ component: 2 });
      rift.population = { echoling: 300, songseeker: 17 };
      pillars.demand = { component: 3.985 };
      assertPlan(data, plan);
      const exact = optimize(data, plan, auto);
      expect(exact.status).toBe('optimal');
      expect(exact.plan!.sites['pillars'].machines).toEqual({ component: 4 });
      pillars.demand = { component: 3.986 };
      expect(
        optimize(data, plan, auto).plan!.sites['pillars'].machines,
      ).toEqual({ component: 5 });
      rift.population = { echoling: 0, songseeker: 0 };
    }
  });

  it('shares a planter limit across crops and recomputes home targets in both modes', () => {
    const data: unknown = structuredClone(sample);
    assertRegion(data);
    const plan = structuredClone(
      data.presets.find((p) => p.id === 'empty')!.plan,
    );
    const d = plan.sites['rift'];
    d.facilityLimits = { planter: 2 };
    d.homes = { lodge: 2 };
    d.demand = { robe: 0.001 };
    plan.fleet = [6];
    expect(optimize(data, plan, false).status).toBe('infeasible');
    const dispatched = optimize(data, plan, true);
    expect(dispatched.status).toBe('optimal');
    expect(dispatched.plan?.routes.length).toBe(1);
    expect(dispatched.plan?.sites['rift'].facilityLimits).toEqual({
      planter: 2,
    });
    d.paused = { lodge: { salve: 2, robe: 1 } };
    const fixed = optimize(data, plan, false);
    expect(fixed.status).toBe('optimal');
    expect(fixed.plan?.sites['rift'].machines).toEqual({
      attar: 1,
      robe: 1,
      orchid: 1,
      thorns: 1,
    });
    d.facilityLimits = { planter: 0 };
    expect(optimize(data, plan, false).status).toBe('infeasible');
    d.supply = { orchid: 24, thorns: 12 };
    expect(optimize(data, plan, false).status).toBe('optimal');
  });

  it('counts one multi-input shipment only once even when it saves two imports and local jobs', () => {
    const { data, plan } = fixture();
    const balm = data.recipes.find((r) => r.item === 'balm')!;
    balm.inputs = { fruit: 3, flower: 2 };
    data.recipes.reverse();
    plan.fleet = [6, 8];
    plan.sites['west'].supply = { fruit: 144, flower: 96 };
    plan.sites['east'].demand = { balm: 47.999 };
    plan.sites['east'].reserved.echoling = 90;
    plan.sites['west'].demand = { gear: 0.5 };
    const result = optimize(data, plan, true);
    expect(result.status).toBe('optimal');
    expect(result.plan?.routes).toEqual([{ ...shipment(2, 8), item: 'balm' }]);
  });

  it('keeps exclusive supply local and never charges all sites for a shared resource', () => {
    const data: unknown = structuredClone(sample);
    assertRegion(data);
    const plan = structuredClone(
      data.presets.find((p) => p.id === 'empty')!.plan,
    );
    const rift = plan.sites['rift'];
    rift.reserved.echoling = rift.population.echoling;
    plan.sites['citadel'].demand = { attar: 12 };
    const result = optimize(data, plan, true);
    expect(result.status).toBe('optimal');
    expect(result.plan?.routes).toEqual([]);
    expect(result.plan?.sites['citadel'].machines).toEqual({
      orchid: 1,
      attar: 1,
    });
  });

  it('allows imports to bypass huge local input requirements and counts external products', () => {
    const data: unknown = structuredClone(sample);
    assertRegion(data);
    const plan = structuredClone(
      data.presets.find((p) => p.id === 'empty')!.plan,
    );
    plan.fleet = [6];
    plan.sites['rift'].demand = { wine: 6 };
    plan.sites['rift'].plotEfficiency = { harmonium: 1 };
    plan.sites['citadel'].supply = { wine: 6 };
    for (const f of data.recipes) {
      if (['wine', 'flask', 'crystal', 'harmonium'].includes(f.item)) {
        f.seconds = 3600;
        f.quantity = 1;
        for (const input of Object.keys(f.inputs)) f.inputs[input] = 100;
      }
    }
    assertPlan(data, plan);
    const result = optimize(data, plan, true);
    expect(result.status).toBe('optimal');
    expect(result.plan?.routes).toEqual([
      {
        truck: 1,
        from: 'citadel',
        to: 'rift',
        item: 'wine',
        slots: 1,
        seconds: 60,
      },
    ]);
    plan.sites['citadel'].supply = {};
    expect(optimize(data, plan, true).status).toBe('infeasible');
  });

  it('keeps two shipments, charges 15 workers for 60 balm and ignores stock', () => {
    const { data, plan } = fixture();
    plan.sites['west'].supply = { fruit: 72 };
    const east = plan.sites['east'];
    east.machines = { oil: 2 };
    east.vacancies = { oil: 1 };
    east.stock = { balm: 50000 };
    east.demand = { balm: 60 };
    plan.routes = [shipment(1, 8), shipment(2, 3)];
    const before = structuredClone(plan);
    const result = optimize(data, plan, false);
    expect(plan).toEqual(before);
    expect(result.status).toBe('optimal');
    expect(result.plan?.sites['east'].machines).toEqual({ balm: 5 });
    expect(result.plan?.sites['east'].vacancies).toEqual({});
    expect(result.plan?.routes).toEqual(plan.routes);
    east.reserved.echoling++;
    expect(optimize(data, plan, false)).toEqual({ status: 'infeasible' });
    east.reserved.echoling--;
    plan.routes[1].seconds = 120;
    expect(optimize(data, plan, false)).toEqual({ status: 'infeasible' });
  });

  it('does not let the receiver harvest or draw from another warehouse', () => {
    const { data, plan } = fixture();
    plan.sites['east'].demand = { fruit: 60 };
    expect(optimize(data, plan, false).status).toBe('infeasible');
    const result = optimize(data, plan, true);
    expect(result.plan?.sites['west'].machines).toEqual({ fruit: 5 });
    expect(result.plan?.sites['east'].machines).toEqual({});
    expect(result.plan?.routes).toEqual([shipment(1, 8), shipment(2, 2)]);
    plan.fleet.pop();
    expect(optimize(data, plan, true).status).toBe('infeasible');
    plan.fleet.pop();
    expect(optimize(data, plan, true).status).toBe('infeasible');
  });

  it('rules out a required import even when no other column uses that resource', () => {
    const { data, plan } = fixture();
    data.recipes.find((r) => r.item === 'oil')!.inputs = { fruit: 2 };
    plan.sites['east'].demand = { flower: 0.001 };
    expect(optimize(data, plan, false)).toEqual({ status: 'infeasible' });
    expect(optimize(data, plan, true).plan?.routes).toEqual([
      { ...shipment(1, 1), item: 'flower' },
    ]);
  });

  it('does not split a truck between products needing seven slots each', () => {
    const { data, plan } = fixture();
    plan.sites['west'].supply = { fruit: 42, flower: 42 };
    plan.sites['east'].demand = { fruit: 42, flower: 42 };
    plan.fleet = [6, 8];
    expect(optimize(data, plan, true)).toEqual({ status: 'infeasible' });
    plan.sites['east'].demand['fruit'] = 36;
    const solution = optimize(data, plan, true);
    expect(solution.plan?.routes).toEqual([
      shipment(1, 6),
      { ...shipment(2, 7), item: 'flower' },
    ]);
  });

  it('can send materials out and bring finished goods back when labor is scarce', () => {
    const { data, plan } = fixture();
    plan.sites['west'].reserved.echoling = 90;
    plan.sites['west'].supply = { fruit: 12 };
    plan.sites['west'].demand = { balm: 12 };
    const result = optimize(data, plan, true);
    expect(result.plan?.routes).toEqual([
      shipment(1, 2),
      { ...shipment(2, 2), from: 'east', to: 'west', item: 'balm' },
    ]);
    expect(result.plan?.sites['east'].machines).toEqual({ balm: 1 });
  });

  it('counts each host once, aggregating attached recipes and allowing a shared host', () => {
    const { data, plan } = fixture();
    const east = plan.sites['east'];
    east.demand = { wine: 12, bottle: 12, balm: 12 };
    east.supply = { fruit: 12, flower: 12 };
    const solution = optimize(data, plan, false);
    expect(solution.plan?.sites['east'].machines).toEqual({
      wine: 1,
      bottle: 1,
      balm: 1,
    });
    east.demand['bottle'] = 24;
    expect(optimize(data, plan, false).plan?.sites['east'].machines).toEqual({
      wine: 1,
      bottle: 2,
      balm: 1,
      oil: 1,
    });
    east.population.songseeker = 8;
    expect(optimize(data, plan, false).status).toBe('infeasible');
  });

  it('only counts explicitly placed empty hosts, without producing or hiring', () => {
    const { data, plan } = fixture();
    const east = plan.sites['east'];
    east.demand = { wine: 12, bottle: 12 };
    east.reserved.echoling = east.population.echoling;
    expect(optimize(data, plan, false).status).toBe('infeasible');
    east.emptyHosts = { food: 1 };
    for (const auto of [false, true]) {
      const working = optimize(data, plan, auto);
      expect(working.status).toBe('optimal');
      expect(working.plan?.sites['east'].machines).toEqual({
        wine: 1,
        bottle: 1,
      });
      expect(working.plan?.sites['east'].emptyHosts).toEqual({ food: 1 });
    }
    east.demand['wine'] = 24;
    expect(optimize(data, plan, false).status).toBe('infeasible');
  });

  it('keeps a non-transportable research goal local and respects the two job pools', () => {
    const { data, plan } = fixture();
    const east = plan.sites['east'];
    east.demand = { gear: 0.85 };
    east.reserved.songseeker = 8;
    expect(optimize(data, plan, true).status).toBe('infeasible');
    plan.researchLevel = 3;
    expect(optimize(data, plan, true).plan?.sites['east'].machines).toEqual({
      gear: 1,
    });
    plan.sites['west'].population.echoling--;
    expect(optimize(data, plan, true).status).toBe('infeasible');
  });

  it('rounds a tiny extra demand up and the available input down', () => {
    const { data, plan } = fixture();
    const east = plan.sites['east'];
    east.demand = { balm: 12.00001 };
    east.supply = { fruit: 23.99999 };
    expect(optimize(data, plan, false).status).toBe('infeasible');
    east.supply = { fruit: 24 };
    expect(optimize(data, plan, false).plan?.sites['east'].machines).toEqual({
      balm: 2,
    });
    east.demand = { balm: 24.001 };
    expect(optimize(data, plan, false).status).toBe('infeasible');
  });

  it('scales raw output by the local plot efficiency before rounding up', () => {
    const { data, plan } = fixture();
    const west = plan.sites['west'];
    west.plotEfficiency = { fruit: 80 };
    west.demand = { fruit: 19.2 };
    expect(optimize(data, plan, false).plan?.sites['west'].machines).toEqual({
      fruit: 2,
    });
    west.demand['fruit'] = 19.201;
    expect(optimize(data, plan, false).plan?.sites['west'].machines).toEqual({
      fruit: 3,
    });
  });

  it('honors custom cycles, quantities and a nonintegral shipment rate exactly', () => {
    const { data, plan } = fixture();
    plan.sites['west'].supply = { fruit: 52 };
    plan.routes = [shipment(1, 1, 7)];
    plan.changes['balm'] = {
      seconds: 7,
      role: 'songseeker',
      jobs: 5,
      quantity: 2,
      inputs: { fruit: 3 },
    };
    plan.sites['east'].demand = { balm: 34 };
    expect(optimize(data, plan, false).plan?.sites['east'].machines).toEqual({
      balm: 2,
    });
    plan.sites['east'].demand = { balm: 35 };
    expect(optimize(data, plan, false).status).toBe('infeasible');
  });

  it('rounds fixed-route needs independently of an unused coprime consumer', () => {
    const data: unknown = structuredClone(sample);
    assertRegion(data);
    const plan = structuredClone(
      data.presets.find((p) => p.id === 'empty')!.plan,
    );
    plan.sites['rift'].demand = { orchid: 0.478, attar: 0.001 };
    for (const f of data.recipes) {
      if (f.item === 'orchid') {
        f.seconds = 121;
        f.quantity = 1;
      }
      if (f.item === 'attar') f.seconds = 3358;
      if (f.item === 'robe') f.seconds = 331;
    }
    const result = optimize(data, plan, false);
    expect(result.status).toBe('optimal');
    expect(result.plan?.sites['rift'].machines).toEqual({
      orchid: 2,
      attar: 1,
    });
  });

  // One orchid plant misses 0.478 + 60/3358 by exactly 1/101579500.
  // A coprime but unused processor makes the rate lattice very fine.
  function boundary(byWeaver = false): { data: Region; plan: Plan } {
    const data: unknown = structuredClone(sample);
    assertRegion(data);
    const plan = structuredClone(
      data.presets.find((p) => p.id === 'empty')!.plan,
    );
    plan.fleet = [];
    for (const f of data.recipes) {
      if (['orchid', 'robe', 'attar'].includes(f.item)) {
        const seconds =
          f.item === 'orchid'
            ? 121
            : (f.item === 'robe') === byWeaver
              ? 3358
              : 331;
        plan.changes[f.item] = {
          role: f.role,
          jobs: f.jobs,
          seconds,
          quantity: 1,
          inputs: { ...f.inputs },
        };
      }
    }
    const d = plan.sites['rift'];
    d.demand = { orchid: 0.478, [byWeaver ? 'inlaid' : 'attar']: 0.001 };
    if (byWeaver) d.supply = { thorns: 10, crystal: 12, fiber: 12 };
    assertPlan(data, plan);
    return { data, plan };
  }

  it('repairs a tiny residual when the host needs unrequested ingredients', () => {
    const { data, plan } = boundary(true);
    const d = plan.sites['rift'];
    expect(optimize(data, plan, false).plan?.sites['rift'].machines).toEqual({
      orchid: 2,
      robe: 1,
      inlaid: 1,
    });
    d.facilityLimits = { planter: 1 };
    plan.sites['citadel'].supply = { orchid: 6 };
    expect(optimize(data, plan, false).status).toBe('infeasible');
    plan.fleet = [6];
    const auto = optimize(data, plan, true);
    expect(auto.status).toBe('optimal');
    expect(auto.plan?.sites['rift'].machines).toEqual({ robe: 1, inlaid: 1 });
    expect(auto.plan?.routes).toEqual([
      {
        from: 'citadel',
        to: 'rift',
        item: 'orchid',
        truck: 1,
        slots: 1,
        seconds: 60,
      },
    ]);
    expect(plan.routes).toEqual([]);
  });

  it('permits reducing a consumer instead of forcing another supplier', () => {
    const { data, plan } = boundary();
    plan.sites['rift'].demand = { orchid: 0.478, wine: 0.001 };
    plan.sites['rift'].supply = { flask: 12, herb: 12, fruit: 12 };
    plan.changes['attar'].jobs = 1;
    const result = optimize(data, plan, false);
    expect(result.status).toBe('optimal');
    expect(result.plan?.sites['rift'].machines).toEqual({
      orchid: 1,
      salve: 1,
      wine: 1,
    });
  });

  it('handles precise local deficits with and without an unused vehicle', () => {
    const { data, plan } = boundary();
    plan.fleet = [6];
    plan.sites['pillars'].demand = { fruit: 6 };
    plan.sites['citadel'].supply = { fruit: 6, orchid: 72 };
    plan.sites['citadel'].population.echoling = 0;
    const result = optimize(data, plan, true);
    expect(result.status).toBe('optimal');
    expect(result.plan?.sites['rift'].machines).toEqual({
      orchid: 2,
      attar: 1,
    });
    expect(result.plan?.routes).toEqual([
      {
        from: 'citadel',
        to: 'pillars',
        item: 'fruit',
        truck: 1,
        slots: 1,
        seconds: 60,
      },
    ]);
    plan.sites['rift'].facilityLimits = { planter: 1 };
    expect(optimize(data, plan, true).status).toBe('infeasible');
    plan.fleet.push(6);
    plan.changes['robe'].seconds = 3593;
    const free = optimize(data, plan, true);
    expect(free.status).toBe('optimal');
    expect(free.plan?.sites['rift'].machines).toEqual({ attar: 1 });
    expect(
      free.plan?.routes.map((r) => [r.from, r.to, r.item, r.slots]).sort(),
    ).toEqual([
      ['citadel', 'pillars', 'fruit', 1],
      ['citadel', 'rift', 'orchid', 1],
    ]);
  });

  it('charges an additional idle host against its shared limit when a catalog permits both', () => {
    const data: unknown = structuredClone(sample);
    assertRegion(data);
    data.presets = data.presets.filter((p) => p.id === 'empty');
    data.machines.find((m) => m.id === 'weaverSilo')!.adjacent = 'planter';
    assertRegion(data);
    const plan = structuredClone(data.presets[0].plan);
    plan.fleet = [6];
    const d = plan.sites['rift'];
    d.facilityLimits = { planter: 1 };
    d.emptyHosts = { planter: 1 };
    d.demand = { orchid: 6 };
    plan.sites['citadel'].supply = { orchid: 6 };
    assertPlan(data, plan);
    const result = optimize(data, plan, true);
    expect(result.status).toBe('optimal');
    expect(result.plan?.routes).toEqual([
      {
        from: 'citadel',
        to: 'rift',
        item: 'orchid',
        truck: 1,
        slots: 1,
        seconds: 60,
      },
    ]);
  });

  it('rejects equal counterflow as a fix for a local residual without requiring any particular truck numbering', () => {
    for (const large of [false, true]) {
      const { data, plan } = boundary();
      plan.fleet = [6, 8];
      const { rift, pillars, citadel } = plan.sites;
      for (const d of Object.values(plan.sites)) d.population.songseeker = 0;
      rift.population.echoling = 9999;
      pillars.population.echoling = 6;
      citadel.population.echoling = large ? 6 : 0;
      citadel.supply = { orchid: large ? 0.001 : 0.25 };
      rift.supply = { orchid: 6 };
      rift.facilityLimits = { planter: large ? 9999 : 13 };
      pillars.demand = { orchid: 0.478, attar: 0.001 };
      rift.demand = large
        ? { orchid: 764.8, attar: 28.571 }
        : { orchid: 5.736, attar: 0.197, fruit: 0.478, salve: 0.001 };
      const use = large ? 1 : 100;
      plan.changes['robe'].seconds = large ? 3593 : 331;
      plan.changes['robe'].inputs['orchid'] = use;
      plan.changes['ingot'] = {
        quantity: 1,
        jobs: 3,
        role: 'echoling',
        seconds: large ? 3583 : 1117,
        inputs: { orchid: use },
      };
      plan.changes['fruit'] = { ...plan.changes['orchid'] };
      plan.changes['salve'] = {
        ...plan.changes['attar'],
        inputs: { fruit: 1 },
      };
      assertPlan(data, plan);
      const result = optimize(data, plan, true, 10000);
      expect(result.status).toBe(large ? 'optimal' : 'infeasible');
      if (large) {
        const p = result.plan!;
        expect(p.sites['rift'].machines).toEqual({ orchid: 1601, attar: 1600 });
        expect(p.sites['pillars'].machines).toEqual({ attar: 1 });
        expect(p.routes).toEqual([
          jasmine.objectContaining({
            from: 'rift',
            to: 'pillars',
            item: 'orchid',
            slots: 1,
          }),
        ]);
        expect(planSize(data, p).score).toBe(96091);
      }
    }
  }, 25000);

  it('checks a fully bounded contradiction even if a solver claims the zero solution', () => {
    const { data, plan } = fixture();
    plan.sites['east'].demand = { fruit: 1 };
    spyOn(Model.prototype, 'intopt').and.returnValue('ok');
    spyOnProperty(Model.prototype, 'statusMIP').and.returnValue('optimal');
    spyOnProperty(Variable.prototype, 'valueMIP').and.returnValue(0);
    expect(optimize(data, plan, false)).toEqual({ status: 'infeasible' });
  });

  it('discards a solver incumbent that violates an optional shared cap', () => {
    const { data, plan } = fixture();
    plan.sites['west'].facilityLimits = { fruit: 0 };
    // Keep the same incumbent when production and the balance cuts read
    // the columns independently. It covers every item but exceeds the cap.
    let first: number | undefined;
    spyOnProperty(Variable.prototype, 'valueMIP').and.callFake(function (
      this: Variable,
    ) {
      first ??= this.id;
      return this.id === first ? 1 : 0;
    });
    expect(optimize(data, plan, false)).toEqual({ status: 'error' });
  });

  it('does not accept an incumbent with a hidden shortage', () => {
    const { data, plan } = fixture();
    plan.sites['west'].demand = { fruit: 12.00001 };
    spyOnProperty(Variable.prototype, 'valueMIP').and.returnValue(0);
    expect(optimize(data, plan, false)).toEqual({ status: 'error' });
  });

  it('rejects malformed incumbents before attempting to construct a plan', () => {
    const { data, plan } = fixture();
    const value = spyOnProperty(Variable.prototype, 'valueMIP');
    for (const n of [0.5, -1, 1000, NaN]) {
      value.and.returnValue(n);
      expect(optimize(data, plan, false)).toEqual({ status: 'error' });
    }
    value.and.returnValue(0);
    spyOnProperty(Variable.prototype, 'ub').and.returnValue(undefined);
    expect(optimize(data, plan, false)).toEqual({ status: 'error' });
  });

  it('recomputes labor and attachment limits even for a seemingly optimal incumbent', () => {
    const { data, plan } = fixture();
    const value = spyOnProperty(Variable.prototype, 'valueMIP');
    // Six planters exceed the 15 free workers but fit the column bound.
    value.and.returnValues(6, ...Array(11).fill(0));
    expect(optimize(data, plan, false)).toEqual({ status: 'error' });
    // A lone annex cannot operate without the primary facility.
    value.and.returnValues(0, 0, 0, 0, 1, ...Array(7).fill(0));
    expect(optimize(data, plan, false)).toEqual({ status: 'error' });
  });

  it('never publishes a truck twice, an empty shipment or leftover slots', () => {
    const { data, plan } = fixture();
    plan.sites['east'].demand = { fruit: 12 };
    plan.fleet = [8, 8];
    const value = spyOnProperty(Variable.prototype, 'valueMIP');
    // All production columns precede the (slots, trucks) pairs.
    const machines = Array(12).fill(0);
    for (const lanes of [
      [2, 2, 1, 1],
      [0, 1],
      [1, 0],
    ]) {
      value.and.returnValues(...machines, ...lanes);
      expect(optimize(data, plan, true)).toEqual({ status: 'error' });
    }
    expect(plan.routes).toEqual([]);
  });

  it('does not start a search after the budget is spent constructing the model', () => {
    const { data, plan } = fixture();
    const solve = spyOn(Model.prototype, 'intopt');
    spyOn(performance, 'now').and.returnValues(0, 0, 150);
    expect(optimize(data, plan, false, 100)).toEqual({ status: 'timeout' });
    expect(solve).not.toHaveBeenCalled();
  });

  it('rounds demand at custom cycle boundaries without scaling by the common denominator', () => {
    const { data, plan } = fixture();
    const east = plan.sites['east'];
    const timings = [37, 7, 3593, 3583];
    for (const [i, f] of data.recipes.slice(2, 6).entries()) {
      f.seconds = timings[i];
      f.inputs = { fruit: 100 };
      east.demand[f.item] = Math.floor(60000 / f.seconds) / 1000;
    }
    const total = timings.reduce((sum, t) => sum + 6000 / t, 0);
    east.supply = { fruit: Math.ceil(total * 1000) / 1000 };
    expect(optimize(data, plan, false).plan?.sites['east'].machines).toEqual({
      balm: 1,
      oil: 1,
      bottle: 1,
      wine: 1,
    });
    east.supply['fruit'] = Math.floor(total * 1000) / 1000;
    expect(optimize(data, plan, false).status).toBe('infeasible');
  });

  it('returns only a rechecked dispatch if automatic routing times out', () => {
    const { data, plan } = fixture();
    plan.sites['east'].demand = { fruit: 12 };
    plan.routes = [shipment(1, 2, 30)];
    const solve = Model.prototype.intopt;
    spyOn(Model.prototype, 'intopt').and.callFake(function (
      this: Model,
      options,
    ) {
      return this.numVars > 20 ? 'time_limit' : solve.call(this, options);
    });
    const result = optimize(data, plan, true);
    expect(result.status).toBe('feasible');
    expect(result.plan?.routes).toEqual([shipment(1, 2)]);
    expect(result.plan?.sites['west'].machines).toEqual({ fruit: 1 });
    plan.sites['east'].demand = { fruit: 24 };
    expect(optimize(data, plan, true)).toEqual({ status: 'timeout' });
  });

  it('distinguishes no incumbent, a time-limited incumbent and a solver failure', () => {
    const { data, plan } = fixture();
    expect(optimize(data, plan, true, 0)).toEqual({ status: 'timeout' });
    const intopt = spyOn(Model.prototype, 'intopt').and.returnValue(
      'time_limit',
    );
    expect(optimize(data, plan, true)).toEqual({ status: 'timeout' });
    intopt.and.returnValue('failure');
    expect(optimize(data, plan, true)).toEqual({ status: 'error' });
    intopt.and.returnValue('time_limit');
    spyOnProperty(Model.prototype, 'statusMIP').and.returnValue('feasible');
    spyOnProperty(Variable.prototype, 'valueMIP').and.returnValue(0);
    expect(optimize(data, plan, true)).toEqual({ status: 'feasible', plan });
  });
});
