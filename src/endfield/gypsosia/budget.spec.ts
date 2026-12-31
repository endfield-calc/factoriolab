import sample from '/public/data/aef/gypsosia.json';

import { budget, type DistrictBudget } from './budget';
import { housingCapacity, type Plan, type Region } from './model';
import { assertRegion } from './validate';

describe('Gypsosia production budgets', () => {
  let data: Region;

  beforeEach(() => {
    const raw: unknown = structuredClone(sample);
    assertRegion(raw);
    data = raw;
  });

  function example(id = 'empty'): Plan {
    return structuredClone(data.presets.find((p) => p.id === id)!.plan);
  }

  it('reproduces the five trucks, worker counts and displayed regional income', () => {
    const plan = example('five');
    const result = budget(data, plan);
    const { rift, pillars, citadel } = result.sites;
    expect(plan).toEqual(example('five'));
    expect([result.slots, result.capacity, result.freight]).toEqual([
      25, 34, 150,
    ]);
    expect([
      rift.income,
      pillars.income,
      citadel.income,
      result.income,
    ]).toEqual([618, 870, 804, 2292]);
    expect(pillars.free).toEqual({ echoling: 0, songseeker: 70 });
    expect(citadel.free).toEqual({ echoling: 6, songseeker: 8 });
    expect(result.shortfalls).toEqual([]);
    expect(rift.balances['fruit'].net).toBe(6);
    expect(pillars.balances['fruit'].net).toBe(6);
    expect(
      ['attar', 'robe', 'salve', 'inlaid', 'wine'].map(
        (id) => pillars.balances[id].net,
      ),
    ).toEqual([0, 0, 0, 18, 0]);
    for (const { item: id } of data.recipes) {
      const rows = [rift, pillars, citadel].map((site) => site.balances[id]);
      expect(rows.reduce((n, b) => n + b.received - b.sent, 0))
        .withContext(id)
        .toBe(0);
    }
  });

  it('accounts for V51 homes, a partial pause and extra targets without modifying residents', () => {
    const plan = example('settled');
    const result = budget(data, plan);
    const { rift, pillars, citadel } = result.sites;
    expect(result.income).toBe(2292);
    expect(result.shortfalls).toEqual([]);
    expect(pillars.free).toEqual({ echoling: 0, songseeker: 70 });
    expect(citadel.free).toEqual({ echoling: 6, songseeker: 8 });
    expect(
      [rift, pillars, citadel].map((s) =>
        ['attar', 'robe', 'salve', 'inlaid', 'wine'].map(
          (id) => s.balances[id].demand,
        ),
      ),
    ).toEqual([
      [54, 54, 54, 12, 12],
      [60, 60, 60, 30, 30],
      [60, 60, 60, 24, 24],
    ]);
    expect(pillars.balances['inlaid'].net).toBe(18);
    expect(pillars.balances['wine'].net).toBe(0);
    const d = plan.sites['pillars'];
    d.homes = { starter: 1, lodge: 2, wanderer: 3 };
    d.paused = { lodge: { salve: 1 }, wanderer: { wine: 2 } };
    d.demand = { salve: 0.001, wine: 0.3 };
    const updated = budget(data, plan);
    const b = updated.sites['pillars'].balances;
    expect(b['attar'].housing).toBe(36);
    expect(b['salve'].housing).toBe(24);
    expect(b['salve'].demand).toBe(24.001);
    expect(b['wine'].demand).toBe(6.3);
    expect(b['wine'].net).toBe(23.7);
    expect(housingCapacity(data, d)).toEqual({ echoling: 30, songseeker: 52 });
    expect(updated.income).toBe(result.income);
    expect(d.demand).toEqual({ salve: 0.001, wine: 0.3 });
  });

  it('uses full-staff ingredient rates for the theoretical HUD and excludes unconnected annexes', () => {
    const plan = example('annex');
    const here = (): ReturnType<typeof budget>['sites'][string] =>
      budget(data, plan).sites['pillars'];
    const b = here();
    expect(b.shortage.songseeker).toBe(1);
    expect(b.lines['wine'].staff).toBe(2);
    expect(b.balances['wine'].net).toBe(10);
    expect(b.balances['wine'].theoreticalNet).toBe(18);
    for (const id of ['herb', 'flask']) {
      expect(b.balances[id].net).toBe(4);
      expect(b.balances[id].theoreticalNet).toBe(0);
    }
    delete plan.sites['pillars'].emptyHosts;
    expect(here().balances['wine'].theoreticalNet).toBe(-6);
    expect(here().balances['wine'].net).toBe(-6);
    expect(here().disconnected).toBe(1);
  });

  it('uses one lab for each regional example and shares its rate across manual labs', () => {
    for (const id of ['settled', 'five', 'double']) {
      const p = example(id);
      expect(p.researchLevel).toBe(3);
      const b = budget(data, p);
      expect(b.gearPerHour).toBe(60);
      expect(
        ['rift', 'pillars', 'citadel'].map(
          (site) => b.sites[site].lines['component'].count,
        ),
      ).toEqual([0, 1, 0]);
    }
    const p = example();
    const { rift, pillars, citadel } = p.sites;
    rift.population = { echoling: 0, songseeker: 0 };
    pillars.population = { echoling: 100, songseeker: 17 };
    citadel.population = { echoling: 80, songseeker: 120 };
    rift.machines = { component: 1 };
    rift.supply = { component: 0.001 };
    rift.demand = { component: 0.998 };
    p.researchLevel = 2;
    expect(budget(data, p).gearPerHour).toBe(45);
    p.researchLevel = 3;
    const b = budget(data, p);
    expect(b.gearPerHour).toBe(59.775);
    const balance = b.sites['rift'].balances['component'];
    expect(balance.made).toBe(0.99625);
    expect(balance.net).toBe(-0.00075);
    expect(balance.demandLimit).toBe(0.99725);
    expect(balance.labTarget).toBe(0.997);
    pillars.machines = { component: 1 };
    expect(budget(data, p).gearPerHour).toBe(119.55);
    for (const d of Object.values(p.sites))
      d.population = { echoling: 0, songseeker: 0 };
    const zero = budget(data, p);
    expect(zero.gearPerHour).toBe(0);
    expect(zero.sites['rift'].lines['component'].full).toBe(0);
    expect(zero.sites['rift'].balances['component'].demandLimit).toBe(0.001);
  });

  it('matches the V51 lab tutorial without a dedicated job and treats opt-in limits as warnings for manual counts', () => {
    const p = example('research');
    expect(p.researchLevel).toBe(1);
    const b = budget(data, p);
    expect(b.sites['pillars'].free).toEqual({ echoling: 14, songseeker: 0 });
    expect(b.sites['pillars'].shortage.songseeker).toBe(0);
    expect(b.income).toBe(18);
    expect(b.gearPerHour).toBe(30);
    const d = p.sites['pillars'];
    d.machines = { orchid: 2, thorns: 1, component: 2 };
    d.facilityLimits = { planter: 1, lab: 1 };
    const manual = budget(data, p);
    expect(manual.sites['pillars'].overLimit).toBe(3);
    expect(manual.sites['pillars'].facilities['planter']).toBe(3);
    expect(manual.gearPerHour).toBe(60);
  });

  it('reproduces the two supplied needs of a 10/15 home and shows both allocation orders', () => {
    const plan = example('partialHome');
    const d = plan.sites['pillars'];
    const site = (): DistrictBudget => budget(data, plan).sites['pillars'];
    const before = site();
    expect(before.income).toBe(36);
    expect(before.places.echoling).toEqual({ echoling: 10, songseeker: 0 });
    expect(before.places.songseeker).toEqual(before.places.echoling);
    expect(before.balances['salve'].housingSupply).toBe(0);
    d.supply['salve'] = 6;
    expect(site().places.echoling.echoling).toBe(15);
    expect(site().income).toBe(36);
    d.homes = { lodge: 1, wanderer: 1 };
    d.supply = { attar: 6 };
    expect(site().places).toEqual({
      echoling: { echoling: 5, songseeker: 0 },
      songseeker: { echoling: 0, songseeker: 4 },
    });
    d.paused = { lodge: { attar: 1 } };
    expect(site().places.echoling).toEqual({ echoling: 0, songseeker: 4 });
    expect(site().places.echoling).toEqual(site().places.songseeker);
    d.paused = {};
    d.homes['starter'] = 1;
    d.supply['attar'] = 12;
    expect(site().places).toEqual({
      echoling: { echoling: 10, songseeker: 0 },
      songseeker: { echoling: 5, songseeker: 4 },
    });
  });

  it('reserves manual targets and shipments exactly before assigning whole home needs', () => {
    const p = example();
    const d = p.sites['rift'];
    d.homes = { starter: 1 };
    d.demand = { attar: 0.001 };
    d.supply = { attar: 6 };
    d.stock = { attar: 60000 };
    const seats = (): number =>
      budget(data, p).sites['rift'].places.echoling.echoling;
    expect(seats()).toBe(0);
    d.supply['attar'] = 6.001;
    expect(seats()).toBe(5);
    d.demand = {};
    d.homes = { starter: 100 };
    d.supply = { attar: 600 };
    // Net export = 360 * 4! / (3500*...*3504). 600 minus this residual
    // rounds to 600 in doubles, but one house misses its last fraction.
    p.routes = [1, 4, 6, 4, 1].map((slots, i) => ({
      from: i % 2 ? 'pillars' : 'rift',
      to: i % 2 ? 'rift' : 'pillars',
      truck: i + 1,
      slots,
      seconds: 3500 + i,
      item: 'attar',
    }));
    expect(seats()).toBe(495);
    expect(budget(data, p).sites['rift'].balances['attar'].housingUpper).toBe(
      600,
    );
    const route = { ...p.routes[0], truck: 6, seconds: 1 };
    p.fleet.push(6);
    const before = budget(data, p).sites;
    p.routes.push(route);
    const withTruck = budget(data, p).sites;
    expect(before['rift'].balances['attar'].net).toBeLessThan(0);
    for (const site of ['rift', 'pillars']) {
      expect(withTruck[site].balances['attar'].withoutTruck[6]).toBe(
        before[site].balances['attar'].net,
      );
    }
    p.routes.pop();
    for (const r of p.routes) [r.to, r.from] = [r.from, r.to];
    expect(seats()).toBe(500);
    p.routes = [];
    d.homes = { starter: 3 };
    data.housing.levels[0].demand['attar'] = 0.1;
    d.supply = { attar: 0.3 };
    expect(seats()).toBe(15);
  });

  it('keeps V51 sleep separate from the theoretical panel and reserved staff', () => {
    const p = example('sleeping');
    const d = p.sites['pillars'];
    const site = (): DistrictBudget => budget(data, p).sites['pillars'];
    const b = site();
    expect(b.free.echoling).toBe(1);
    expect(b.shortage.songseeker).toBe(5);
    expect(b.lines['attar']).toEqual(
      jasmine.objectContaining({
        count: 3,
        idle: 2,
        staff: 9,
        full: 36,
        output: 12,
      }),
    );
    expect(b.balances['attar'].theoreticalNet).toBe(6);
    expect(b.balances['attar'].net).toBe(-18);
    expect(b.balances['orchid'].used).toBe(12);
    expect(b.balances['orchid'].theoreticalNet).toBe(0);
    expect(budget(data, p).income).toBe(165);
    d.vacancies = { attar: 2 };
    expect(site().balances['orchid'].used).toBeCloseTo(28 / 3, 10);
    expect(site().lines['attar'].output).toBeCloseTo(28 / 3, 10);
    d.idle = { attar: 3 };
    d.demand = { attar: 30, orchid: 50 };
    expect(site().balances['attar'].exposed).toBeFalse();
    expect(site().balances['orchid'].used).toBe(0);
    expect(site().lines['attar'].staff).toBe(7);
  });

  it('applies stops only to connected lines, including independent labs and occupied hosts', () => {
    const p = example();
    const d = p.sites['citadel'];
    const site = (): DistrictBudget => budget(data, p).sites['citadel'];
    d.machines = { wine: 3, salve: 1, component: 2 };
    d.idle = { wine: 1, salve: 1, component: 1 };
    d.population.songseeker = 3;
    p.researchLevel = 3;
    const b = site();
    expect(b.lines['salve'].staff).toBe(3);
    expect(b.lines['salve'].output).toBe(0);
    expect(b.lines['wine']).toEqual(
      jasmine.objectContaining({
        staff: 3,
        idle: 1,
        disconnected: 1,
        full: 48,
        output: 12,
      }),
    );
    expect(b.balances['flask'].used).toBe(6);
    expect(b.balances['herb'].used).toBe(6);
    expect(budget(data, p).gearPerHour).toBe(60);
    expect(b.lines['component'].full).toBe(2);
    d.idle['wine'] = 3;
    expect(site().lines['wine'].idle).toBe(2);
    expect(site().lines['wine'].output).toBe(0);
    d.emptyHosts = { processor: 1 };
    expect(site().lines['wine'].idle).toBe(3);
  });

  it('charges two mining jobs and requires a smelted intermediate for the second ingot', () => {
    const plan = example();
    const d = plan.sites['rift'];
    d.machines = { harmonium: 1, gold: 1 };
    d.population.songseeker = 0;
    const totals = budget(data, plan);
    expect(totals.sites['rift'].shortage.songseeker).toBe(2);
    expect(totals.sites['rift'].balances['gold'].productionLimit).toBe(0);
    expect(totals.shortfalls.map((s) => [s.item, s.balance.net])).toEqual([
      ['crystal', -6],
    ]);
    d.machines['crystal'] = 1;
    d.population.songseeker = 5;
    expect(budget(data, plan).shortfalls).toEqual([]);
  });

  it('distinguishes the two trial hypotheses after removing an annex', () => {
    for (const [id, expected] of [
      ['five', 6],
      ['double', -6],
    ] as const) {
      const plan = example(id);
      const balance = (): number =>
        budget(data, plan).sites['pillars'].balances['inlaid'].net;
      expect(balance()).toBe(18);
      plan.sites['pillars'].machines['inlaid'] = 1;
      expect(balance()).withContext(id).toBe(expected);
    }
  });

  it('reconstructs the shortage screenshot with 54 Echoling and 5 Songseeker jobs', () => {
    const plan = example('shortage');
    const result = budget(data, plan);
    const { lines, shortage, jobs, free } = result.sites['pillars'];
    expect(jobs).toEqual({ echoling: 54, songseeker: 5 });
    expect(shortage).toEqual({ echoling: 9, songseeker: 5 });
    expect(free).toEqual({ echoling: 0, songseeker: 0 });
    expect(lines['salve'].output).toBe(16);
    expect(lines['ingot'].staff).toBe(2);
    expect(lines['ingot'].output).toBe(4);
    expect(lines['robe'].staff).toBe(2);
    expect(lines['component'].output).toBe(0);
    expect(result.income).toBe(108);
    expect(result.shortfalls.map((s) => s.item)).toEqual(['fruit']);
  });

  it('accounts for every incremental processor and every slot on truck 3 exactly once', () => {
    const plan = example('salve');
    const d = plan.sites['pillars'];
    for (let count = 2; count <= 5; count++) {
      d.machines['salve'] = count;
      const site = budget(data, plan).sites['pillars'];
      expect(site.free.echoling).toBe(15 - 3 * count);
      expect(site.balances['salve'].net).toBe(12 * count - 60);
      expect(site.balances['fruit'].used).toBe(12 * count);
    }
    for (let slots = 1; slots <= 8; slots++) {
      plan.routes.find((r) => r.truck === 3)!.slots = slots;
      const { rift, pillars } = budget(data, plan).sites;
      expect(rift.balances['fruit'].net).toBe(54 - 6 * slots);
      expect(pillars.balances['fruit'].net).toBe(-42 + 6 * slots);
    }
    d.population.echoling--;
    const site = budget(data, plan).sites['pillars'];
    expect(site.shortage.echoling).toBe(1);
    expect(site.lines['salve'].staff).toBe(14);
    expect(site.balances['fruit'].net).toBe(10);
    expect(site.balances['salve'].net).toBe(-4);
  });

  it('uses one-way travel time and distinguishes a stock buffer from permanent production', () => {
    const plan = example('salve');
    plan.routes.find((r) => r.truck === 5)!.seconds = 90;
    expect(budget(data, plan).freight).toBe(60);
    plan.routes = plan.routes.filter((r) => r.truck !== 5);
    plan.sites['pillars'].stock = { fruit: 720 };
    const result = budget(data, plan);
    const { rift, pillars } = result.sites;
    expect(result.shortfalls.map((s) => [s.site, s.item])).toEqual([
      ['pillars', 'fruit'],
    ]);
    expect(rift.balances['fruit'].net).toBe(24);
    expect(pillars.balances['fruit'].net).toBe(-12);
    expect(pillars.balances['fruit'].minutes).toBe(60);
    expect(pillars.balances['salve'].net).toBe(0);
    expect(pillars.balances['salve'].exposed).toBeTrue();
    expect(pillars.balances['salve'].minutes).toBeUndefined();
    expect(pillars.balances['salve'].productionLimit).toBe(48);
    expect(pillars.balances['salve'].demandLimit).toBe(48);
    expect(pillars.balances['fruit'].productionLimit).toBeUndefined();
  });

  it('excludes phantom imports from a truck cycle and propagates fractional input yields', () => {
    const p = example();
    const { rift, pillars, citadel } = p.sites;
    p.routes = [
      {
        truck: 1,
        from: 'rift',
        to: 'pillars',
        item: 'fruit',
        slots: 6,
        seconds: 60,
      },
      {
        truck: 2,
        from: 'pillars',
        to: 'citadel',
        item: 'fruit',
        slots: 6,
        seconds: 60,
      },
      {
        truck: 3,
        from: 'citadel',
        to: 'rift',
        item: 'fruit',
        slots: 6,
        seconds: 60,
      },
    ];
    pillars.demand = { salve: 12 };
    pillars.machines = { salve: 1 };
    citadel.stock = { fruit: 100000 };
    p.changes['salve'] = {
      seconds: 5,
      quantity: 2,
      inputs: { fruit: 3 },
      role: 'echoling',
      jobs: 3,
    };
    const limits = (): number[] => {
      const b = budget(data, p).sites['pillars'].balances['salve'];
      return [b.demandLimit!, b.productionLimit!];
    };
    expect(limits()).toEqual([0, 0]);
    rift.supply = { fruit: 4.125 };
    expect(limits()).toEqual([2.75, 2.75]);
    pillars.supply = { salve: 0.005 };
    expect(limits()).toEqual([2.755, 2.75]);
  });

  it('does not count the same small harvest at two processors delivering to a third site', () => {
    const p = example();
    const { rift, pillars, citadel } = p.sites;
    rift.supply = { fruit: 6 };
    rift.machines = { salve: 1 };
    pillars.machines = { salve: 1 };
    citadel.demand = { salve: 20 };
    p.routes = [
      {
        truck: 1,
        from: 'rift',
        to: 'pillars',
        item: 'fruit',
        slots: 1,
        seconds: 60,
      },
      {
        truck: 2,
        from: 'pillars',
        to: 'citadel',
        item: 'salve',
        slots: 2,
        seconds: 60,
      },
      {
        truck: 3,
        from: 'rift',
        to: 'citadel',
        item: 'salve',
        slots: 2,
        seconds: 60,
      },
    ];
    const b = budget(data, p);
    expect(b.sites['citadel'].balances['salve'].demandLimit).toBe(6);
    expect(b.sites['rift'].balances['salve'].productionLimit).toBe(6);
    expect(b.sites['pillars'].balances['salve'].productionLimit).toBe(6);
  });

  it('bounds multi-input production by the three pair capacities', () => {
    const p = example();
    for (const site of Object.values(p.sites))
      site.machines = { wine: 1, flask: 1, salve: 1 };
    const { rift, pillars, citadel } = p.sites;
    rift.supply = { crystal: 6, cube: 6, herb: 6 };
    pillars.supply = { cube: 6, herb: 6 };
    citadel.supply = { crystal: 6 };
    rift.demand = { wine: 25 };
    p.routes = [
      {
        truck: 1,
        from: 'rift',
        to: 'pillars',
        item: 'crystal',
        slots: 1,
        seconds: 60,
      },
      {
        truck: 2,
        from: 'rift',
        to: 'citadel',
        item: 'cube',
        slots: 1,
        seconds: 60,
      },
      {
        truck: 3,
        from: 'pillars',
        to: 'citadel',
        item: 'herb',
        slots: 1,
        seconds: 60,
      },
      {
        truck: 4,
        from: 'pillars',
        to: 'rift',
        item: 'wine',
        slots: 1,
        seconds: 60,
      },
      {
        truck: 5,
        from: 'citadel',
        to: 'rift',
        item: 'wine',
        slots: 1,
        seconds: 60,
      },
    ];
    data.recipes.reverse();
    const preview = budget(data, p).sites['rift'].balances['wine'];
    expect(preview.productionLimit).toBe(12);
    expect(preview.demandLimit).toBe(18);
    p.changes['wine'] = example('five').changes['wine'];
    const b = budget(data, p).sites['rift'].balances['wine'];
    expect(b.productionLimit).toBe(6);
    expect(b.demandLimit).toBe(9);
  });

  it('does not flag floating-point noise as a limit on high-volume production', () => {
    const p = example();
    const site = p.sites['rift'];
    site.population = { echoling: 9999, songseeker: 9999 };
    site.supply = { harmonium: 52.608, cube: 5260.8, herb: 526080 };
    site.machines = { crystal: 1, flask: 88, wine: 8768, salve: 4384 };
    for (const f of data.recipes) {
      if (['crystal', 'flask', 'wine', 'salve'].includes(f.item)) {
        f.jobs = 1;
        f.seconds = 1;
        f.quantity = 100;
      }
    }
    const b = budget(data, p).sites['rift'].balances;
    expect(b['wine'].made).toBe(52608000);
    expect(b['wine'].productionLimit).toBeUndefined();
    expect(b['salve'].productionLimit).toBe(0);
  });

  it('propagates an upstream shortage through a truck cycle and both uses of the same intermediate', () => {
    const plan = example();
    const d = plan.sites['citadel'];
    d.machines = {
      crystal: 1,
      flask: 1,
      wine: 1,
      attar: 1,
      inlaid: 1,
      robe: 1,
    };
    d.supply = {
      crystal: 12,
      cube: 12,
      herb: 12,
      orchid: 24,
      thorns: 12,
      fiber: 12,
    };
    plan.routes = [
      {
        truck: 1,
        from: 'rift',
        to: 'pillars',
        item: 'harmonium',
        slots: 3,
        seconds: 60,
      },
      {
        truck: 2,
        from: 'pillars',
        to: 'citadel',
        item: 'harmonium',
        slots: 3,
        seconds: 60,
      },
      {
        truck: 3,
        from: 'citadel',
        to: 'rift',
        item: 'harmonium',
        slots: 1,
        seconds: 60,
      },
    ];
    const result = budget(data, plan);
    expect(result.shortfalls.map((s) => [s.site, s.item])).toEqual([
      ['rift', 'harmonium'],
    ]);
    const b = result.sites['citadel'].balances;
    expect(b['crystal'].used).toBe(24);
    for (const id of ['harmonium', 'crystal', 'flask', 'wine', 'inlaid'])
      expect(b[id].exposed).withContext(id).toBeTrue();
    expect(b['robe'].exposed).toBeFalse();
    plan.sites['rift'].supply['harmonium'] = 12;
    expect(
      Object.values(budget(data, plan).sites['citadel'].balances).some(
        (row) => row.exposed,
      ),
    ).toBeFalse();
  });

  it('shares two ports per local host, without using up ordinary clothes or counting disconnected production', () => {
    const plan = example();
    const d = plan.sites['rift'];
    d.machines = { robe: 1, inlaid: 3, wine: 1 };
    plan.sites['pillars'].machines = { robe: 1, salve: 1 };
    const b = budget(data, plan).sites['rift'];
    expect(b.disconnected).toBe(2);
    expect(b.balances['robe'].used).toBe(0);
    expect(b.lines['inlaid'].disconnected).toBe(1);
    expect(b.lines['inlaid'].staff).toBe(6);
    expect(b.balances['fiber'].used).toBe(24);
    expect(b.lines['wine'].staff).toBe(0);
    expect(b.balances['flask'].used).toBe(0);
    d.machines['salve'] = 1;
    expect(budget(data, plan).sites['rift'].lines['wine'].staff).toBe(3);
  });

  it('uses actual staff fractions for both input and output, including manual vacancies and custom recipes', () => {
    const plan = example();
    const d = plan.sites['pillars'];
    d.machines = { ingot: 1 };
    d.vacancies = { ingot: 1 };
    const site = budget(data, plan).sites['pillars'];
    expect(site.lines['ingot'].full).toBe(6);
    expect(site.lines['ingot'].output).toBe(4);
    expect(site.balances['orchid'].used).toBe(4);
    expect(site.free.echoling).toBe(88);
    plan.changes['ingot'] = {
      role: 'songseeker',
      jobs: 2,
      seconds: 7,
      quantity: 3,
      inputs: { orchid: 2 },
    };
    const changed = budget(data, plan).sites['pillars'];
    expect(changed.free).toEqual({ echoling: 90, songseeker: 99 });
    expect(changed.balances['ingot'].made).toBeCloseTo(90 / 7, 10);
    expect(changed.balances['orchid'].used).toBeCloseTo(60 / 7, 10);
    d.reserved.songseeker = 101;
    const none = budget(data, plan).sites['pillars'];
    expect(none.balances['orchid'].used).toBe(0);
    expect(none.lines['ingot'].output).toBe(0);
    expect(none.free.songseeker).toBe(0);
    expect(none.shortage.songseeker).toBe(3);
  });

  it('matches independently sorted Webster seats over the entire population range, with stable tie breaks', () => {
    const plan = example();
    const d = plan.sites['pillars'];
    d.machines = { attar: 1, robe: 3, salve: 3 };
    // Order every potential seat once, independently of the iterative dispatcher.
    const caps = { attar: 3, robe: 9, salve: 9 };
    const order = Object.entries(caps)
      .flatMap(([id, n]) =>
        Array.from({ length: n }, (_, i) => ({
          id,
          priority: (2 * i + 1) / n,
        })),
      )
      .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
    data.recipes.reverse();
    for (let n = 0; n <= 22; n++) {
      d.population.echoling = n;
      const b = budget(data, plan).sites['pillars'];
      for (const id of Object.keys(caps)) {
        const expected = order
          .slice(0, n)
          .filter((seat) => seat.id === id).length;
        expect(b.lines[id].staff).withContext(`${id} at ${n}`).toBe(expected);
      }
      expect(b.free.echoling).toBe(Math.max(0, n - 21));
      expect(b.shortage.echoling).toBe(Math.max(0, 21 - n));
    }
  });

  it('applies plot and staffing ratios once to the chosen harvest without changing other sites or fixed supply', () => {
    const plan = example();
    plan.changes['fruit'] = {
      quantity: 4,
      seconds: 10,
      role: 'echoling',
      jobs: 3,
      inputs: {},
    };
    const rift = plan.sites['rift'];
    rift.machines = { fruit: 1 };
    rift.plotEfficiency = { fruit: 80 };
    rift.vacancies = { fruit: 1 };
    rift.supply = { fruit: 1.2 };
    rift.demand = { fruit: 14 };
    plan.sites['citadel'].machines = { fruit: 1 };
    const result = budget(data, plan);
    const line = result.sites['rift'].lines['fruit'];
    expect(line.full).toBeCloseTo(19.2, 10);
    expect(line.output).toBeCloseTo(12.8, 10);
    expect(result.sites['rift'].balances['fruit'].net).toBe(0);
    expect(result.sites['citadel'].balances['fruit'].net).toBe(24);
    expect(result.shortfalls).toEqual([]);
  });

  it('reports a small but real deficit at a coprime cycle boundary', () => {
    const p = example();
    p.sites['rift'].demand = { orchid: 0.478, attar: 0.001 };
    p.sites['rift'].machines = { orchid: 1, attar: 1 };
    p.changes['orchid'] = {
      seconds: 121,
      quantity: 1,
      jobs: 3,
      inputs: {},
      role: 'echoling',
    };
    p.changes['attar'] = {
      seconds: 3358,
      quantity: 1,
      jobs: 3,
      inputs: { orchid: 1 },
      role: 'echoling',
    };
    const result = budget(data, p);
    expect(result.shortfalls.map((r) => r.item)).toEqual(['orchid']);
    expect(result.shortfalls[0].balance.net).toBeCloseTo(
      60 / 121 - 60 / 3358 - 0.478,
      14,
    );
  });

  it('adds local fractional incomes before truncation and does not charge currency for research', () => {
    const plan = example('tutorial');
    expect(budget(data, plan).income).toBe(10);
    for (const site of Object.values(plan.sites)) site.population.echoling = 16;
    expect(budget(data, plan).income).toBe(10);
    const d = plan.sites['rift'];
    d.population.songseeker = 2;
    d.machines = { component: 1 };
    for (const [level, output] of [
      [1, 30],
      [2, 34.5],
      [3, 34.5],
    ]) {
      plan.researchLevel = level;
      const b = budget(data, plan);
      expect(b.income).toBe(22);
      expect(b.gearPerHour).toBe(output);
      expect(b.after).toBe(plan.treasury.balance);
    }
    d.population.songseeker = 1;
    expect(budget(data, plan).gearPerHour).toBe(34.35);
    plan.changes['component'] = {
      seconds: 120,
      quantity: 1,
      jobs: 2,
      role: 'songseeker',
      inputs: {},
    };
    expect(budget(data, plan).gearPerHour).toBe(17.175);
  });

  it('keeps the excess balance, purchase batches and wait for funding separate', () => {
    const plan = example();
    plan.treasury.purchase = 8;
    expect(budget(data, plan).overflow).toBe(40000);
    plan.treasury.purchase = 9;
    expect(budget(data, plan).overflow).toBe(0);
    plan.treasury.purchase = 100;
    plan.treasury.balance = 0;
    const b = budget(data, plan);
    expect([b.batches, b.cost, b.after]).toEqual([2, 5000000, -5000000]);
    expect(b.wait).toBeCloseTo(5000000 / 2292, 8);
    for (const site of Object.values(plan.sites))
      site.population = { echoling: 0, songseeker: 0 };
    expect(budget(data, plan).wait).toBeUndefined();
  });
});
