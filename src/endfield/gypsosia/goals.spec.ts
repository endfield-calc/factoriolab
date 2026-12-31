import { loadModule } from 'glpk-ts';

import sample from '/public/data/aef/gypsosia.json';

import type { Budget } from './budget';
import { allocateDeliveries, checkGoals } from './check-goals';
import { flowBranches, linearLayout, networkLayout } from './flow-layout';
import { type GoalFlow, goalFlow } from './goal-flow';
import { planGoals } from './goal-solver';
import {
  countResidents,
  type Goal,
  goalBase,
  type Goals,
  initialGoals,
  labRate,
  manualLabTarget,
  requirements,
  validAmount,
  validGoals,
} from './goals';
import { mapData } from './map-data';
import { type Plan, planSize, type Region } from './model';
import { optimize } from './optimizer';
import { assertRegion } from './validate';

function request(item: string, amount: number, site = ''): Goal {
  return { item, amount, site };
}

describe('Gypsosia goal planner', () => {
  let data: Region;
  beforeAll(async () => {
    await loadModule(
      typeof window === 'undefined'
        ? 'node_modules/glpk-wasm/dist/glpk.all.wasm'
        : 'glpk.all.wasm',
    );
    const raw: unknown = structuredClone(sample);
    assertRegion(raw);
    data = raw;
  });
  function goals(targets: Goal[], options: Partial<Goals> = {}): Goals {
    return { ...initialGoals(data), targets, ...options };
  }
  function build(g: Goals): { plan: Plan; ledger: Budget; graph: GoalFlow } {
    const result = planGoals(data, g);
    expect(result.status).toBe('feasible');
    const plan = result.plan!;
    const ledger = checkGoals(data, g, plan)!;
    expect(ledger.shortfalls).toEqual([]);
    const graph = goalFlow(data, g, plan, ledger);
    return { plan, ledger, graph };
  }
  it('delivers 24 Salve to the Pillars in one truck without free supplies', () => {
    const g = goals([request('salve', 24, 'pillars')]);
    const { plan, graph, ledger } = build(g);
    expect(planSize(data, plan)).toEqual({
      jobs: 9,
      trucks: 1,
      slots: 4,
      score: 124,
    });
    expect(plan.fleet).toEqual([4]);
    expect(plan.routes).toEqual([
      {
        truck: 1,
        from: 'rift',
        to: 'pillars',
        item: 'salve',
        slots: 4,
        seconds: 60,
      },
    ]);
    expect(plan.sites['rift'].machines).toEqual({ fruit: 1, salve: 2 });
    expect(plan.sites['pillars'].demand).toEqual({ salve: 24 });
    expect(ledger.sites['pillars'].balances['salve'].net).toBe(0);
    expect(ledger.gearPerHour).toBe(0);
    expect(graph.loads[0].rate).toBe(24);
    for (const vertical of [false, true]) {
      const line = linearLayout(graph, vertical)!;
      expect(line.nodes.map((n) => n.node.id)).toEqual([
        'rift/fruit',
        'rift/salve',
        'goal/pillars/salve',
      ]);
      expect(line.wires.map((w) => w.edge.amount)).toEqual([24, 24]);
      expect(line.transport.map((t) => t.freight.slots)).toEqual([4]);
      expect(line.width > line.height).toBe(!vertical);
    }
  });

  it('limits harvest before imports and reserves a full truck slot before regional delivery', () => {
    const g = goals([request('orchid', 6, 'rift'), request('orchid', 0.001)], {
      sites: ['rift', 'pillars'],
      trucks: 1,
      resourceLimits: { rift: { orchid: 0 }, pillars: { orchid: 6.001 } },
    });
    const { plan, ledger, graph } = build(g);
    expect(ledger.sites['rift'].balances['orchid'].made).toBe(0);
    expect(ledger.sites['rift'].balances['orchid'].received).toBe(6);
    expect(ledger.sites['pillars'].balances['orchid'].made).toBe(6.001);
    expect(plan.sites['pillars'].machines['orchid']).toBe(1);
    expect(plan.routes.map((r) => r.slots)).toEqual([1]);
    const map = mapData(data, g, plan, ledger, graph);
    expect(map.sites.find((s) => s.id === 'citadel')?.open).toBeFalse();
    expect(map.sites.find((s) => s.id === 'rift')?.local).toEqual([
      { item: 'orchid', amount: 6 },
    ]);
    expect(map.outputs).toContain({ item: 'orchid', amount: 0.001 });
    expect(planGoals(data, { ...g, trucks: 0 }).status).toBe('infeasible');
    expect(build({ ...g, useResourceLimits: false }).plan.routes).toEqual([]);

    const origin = plan.sites['pillars'];
    origin.resourceLimits = { orchid: 6 };
    expect(checkGoals(data, g, plan)).toBeUndefined();
    expect(optimize(data, plan, false).status).toBe('infeasible');
    origin.supply = { orchid: 0.001 };
    expect(optimize(data, plan, false).status).toBe('optimal');
  });

  it('shares planters across crops and falls back to transporting the missing input', () => {
    const g = goals([request('robe', 12, 'pillars')], {
      sites: ['rift', 'pillars'],
      trucks: 1,
      facilityLimits: { rift: { planter: 1 }, pillars: { planter: 1 } },
      resourceLimits: { rift: { thorns: 0 } },
    });
    const { plan, graph } = build(g);
    expect(graph.loads).toEqual([
      {
        from: 'rift',
        to: 'pillars',
        item: 'orchid',
        slots: 2,
        trucks: 1,
        rate: 12,
      },
    ]);
    expect(planGoals(data, { ...g, trucks: 0 }).status).toBe('infeasible');
    delete plan.sites['pillars'].facilityLimits;
    expect(checkGoals(data, g, plan)).toBeUndefined();
  });

  it('allows mixed housing when the fleet cannot support an all-Echoling settlement', () => {
    const g = goals([request('echoling', 270, 'pillars')], {
      facilityLimits: { pillars: { planter: 0 } },
    });
    // 17 lodges require three independent supplies of 17 slots each.
    expect(planGoals(data, g).status).toBe('infeasible');
    const mixed = build({
      ...g,
      targets: [request('population', 270, 'pillars')],
    });
    expect(mixed.plan.sites['pillars'].population.songseeker).toBeGreaterThan(
      0,
    );
    expect(mixed.ledger.sites['pillars'].facilities['planter']).toBe(0);
  });

  it('counts a combined regional and local delivery once, at thousandth precision', () => {
    const g = goals([
      request('salve', 0.001, 'pillars'),
      request('salve', 5),
      request('salve', 6.999),
    ]);
    const { plan, graph, ledger } = build(g);
    expect(requirements(data, g).goods['']).toEqual({ salve: 11999 });
    const shares = mapData(data, g, plan, ledger, graph)
      .sites.flatMap((s) => s.contribution)
      .filter((a) => a.item === 'salve');
    expect(shares.reduce((n, a) => n + Math.round(a.amount * 1000), 0)).toBe(
      11999,
    );
    expect(planSize(data, plan).jobs).toBe(6);
    expect(
      graph.nodes
        .filter((n) => n.kind === 'delivery')
        .reduce((sum, n) => sum + Math.round(n.amount * 1000), 0),
    ).toBe(12000);
    expect(plan.sites['pillars'].demand['salve']).toBeGreaterThanOrEqual(0.001);
    expect(
      checkGoals(data, goals([...g.targets, request('salve', 0.001)]), plan),
    ).toBeUndefined();
    expect(
      allocateDeliveries(
        data,
        goals([request('salve', 12.001)]),
        goalBase(data, g),
      ),
    ).toBeFalse();
    const partial = build(goals([request('fruit', 5.125, 'pillars')]));
    expect(partial.graph.edges.map((e) => e.amount)).toEqual([6, 5.125]);
    expect(linearLayout(partial.graph, false)).toBeUndefined();
    expect(flowBranches(partial.graph)[0].inputs.map((n) => n.amount)).toEqual([
      5.125, 6,
    ]);
  });

  it('builds housing and produces household goods in addition to the net target', () => {
    const { plan, ledger, graph } = build(
      goals([request('salve', 60, 'citadel')], { sites: ['citadel'] }),
    );
    expect(plan.sites['citadel'].homes).toEqual({ lodge: 2 });
    expect(plan.sites['citadel'].population).toEqual({
      echoling: 39,
      songseeker: 0,
    });
    expect(ledger.sites['citadel'].balances['salve']).toEqual(
      jasmine.objectContaining({ made: 72, housing: 12, demand: 72, net: 0 }),
    );
    expect(ledger.income).toBe(86);
    expect(countResidents(plan, ['rift', 'pillars'])).toBe(0);
    expect(
      graph.edges
        .filter((e) => e.from === 'citadel/salve')
        .map((e) => e.amount)
        .sort((a, b) => a - b),
    ).toEqual([12, 60]);
  });

  it('cannot supply a full lodge at the Pillars without a fruit source', () => {
    const g = goals([request('population', 16, 'pillars')], {
      sites: ['pillars'],
      trucks: 0,
    });
    expect(planGoals(data, g).status).toBe('infeasible');
    const { plan } = build({ ...g, housing: 'starter' });
    expect(plan.sites['pillars'].homes).toEqual({ starter: 1 });
    expect(plan.sites['pillars'].machines).toEqual({ orchid: 1, attar: 1 });
    expect(countResidents(plan, ['pillars'])).toBe(16);
    expect(
      planGoals(
        data,
        goals([request('songseeker', 1, 'rift')], {
          sites: ['rift', 'pillars'],
        }),
      ).status,
    ).toBe('infeasible');
  });

  it('requires separate deliveries of the two missing supply chains for a Songseeker at the Pillars', () => {
    const g = goals([request('songseeker', 1, 'pillars')]);
    expect(planGoals(data, { ...g, trucks: 1 })).toEqual({
      status: 'infeasible',
    });
    const { plan } = build({ ...g, trucks: 2 });
    const cargo = plan.routes
      .filter((r) => r.to === 'pillars')
      .map((r) => r.item);
    expect(cargo.some((k) => k === 'fruit' || k === 'salve')).toBeTrue();
    expect(cargo.some((k) => k === 'herb' || k === 'wine')).toBeTrue();
  });

  it('splits local and two imported supplies across consumers without spending a batch twice', () => {
    const g = goals([request('orchid', 17.999, 'pillars')]);
    const plan = goalBase(data, g);
    for (const d of Object.values(plan.sites)) d.machines = { orchid: 1 };
    const dest = plan.sites['pillars'];
    dest.machines = { orchid: 1, fiber: 1, attar: 1 };
    dest.demand = { orchid: 17.999 };
    plan.fleet = [4, 4];
    plan.routes = ['rift', 'citadel'].map((from, i) => ({
      from,
      to: 'pillars',
      truck: i + 1,
      item: 'orchid',
      slots: 2 - i,
      seconds: 60,
    }));
    const ledger = checkGoals(data, g, plan)!;
    expect(ledger.sites['pillars'].balances['orchid'].net).toBe(0.001);
    const graph = goalFlow(data, g, plan, ledger);
    const used = graph.edges.filter((e) => e.to === 'goal/pillars/orchid');
    expect(used.map((e) => [e.from, e.amount])).toEqual([
      ['truck/rift/pillars/orchid', 12],
      ['truck/citadel/pillars/orchid', 5.999],
    ]);
    expect(
      graph.edges
        .filter((e) => e.from === 'pillars/orchid')
        .map((e) => e.amount),
    ).toEqual([12, 12]);
    expect(checkGoals(data, { ...g, trucks: 1 }, plan)).toBeUndefined();
  });

  it('satisfies overlapping population thresholds with the same actual residents', () => {
    const { plan, graph } = build(
      goals([
        request('echoling', 10, 'rift'),
        request('echoling', 5, 'rift'),
        request('population', 45),
        request('echoling', 45),
      ]),
    );
    expect(countResidents(plan, ['rift', 'pillars', 'citadel'])).toBe(45);
    expect(graph.rows).toEqual([]);
    expect(
      graph.nodes
        .filter((n) => n.kind === 'people')
        .map((n) => n.amount)
        .sort((a, b) => a - b),
    ).toEqual([15, 45, 45]);
  });

  it('draws only the people housed by new homes for both local and regional goals', () => {
    const { graph } = build(
      goals([request('echoling', 16, 'rift'), request('population', 46)]),
    );
    const housing = graph.edges.filter((e) => e.from === 'home/rift');
    expect(housing.map((e) => [e.to, e.amount])).toEqual([
      ['population', 3],
      ['goal/rift/echoling', 3],
    ]);
    expect(graph.nodes.find((n) => n.id === 'goal/rift/echoling')?.amount).toBe(
      18,
    );
    expect(graph.nodes.find((n) => n.id === 'population')?.amount).toBe(48);
    expect(
      flowBranches(graph)
        .flatMap((b) => b.inputs)
        .filter((r) => r.node.kind === 'housing')
        .map((r) => r.amount),
    ).toEqual([3, 3]);
  });

  it('preserves the need for a single lab when rebalancing a converted hourly order', () => {
    for (const [rate, expected] of [
      [0.001, 0.001],
      [0.059, 0.001],
      [33.749, 0.562],
      [45.001, 0.751],
      [59.775, 0.996],
      [60, 1],
    ]) {
      const g = goals([request('component', rate)]);
      const { plan, ledger } = build(g);
      const target = manualLabTarget(
        requirements(data, g).gear,
        ledger.gearPerHour,
      );
      expect(target).withContext(String(rate)).toBe(expected);
      plan.sites['pillars'].demand['component'] = target;
      const next = optimize(data, plan, false);
      expect(next.status).withContext(String(rate)).toBe('optimal');
      expect(next.plan?.sites['pillars'].machines['component']).toBe(1);
    }
  });

  it('uses actual residents and unlocked channels for the single lab', () => {
    expect(labRate(data, 317, 2)).toBe(45);
    expect(labRate(data, 317, 3)).toBe(59.775);
    for (const [rate, level, people] of [
      [45, 2, 120],
      [45.075, 3, 121],
      [59.775, 3, 317],
      [60, 3, 320],
    ]) {
      const g = goals([request('component', rate)], { researchLevel: level });
      const { ledger, graph, plan } = build(g);
      expect(countResidents(plan, g.sites)).toBe(people);
      expect(ledger.gearPerHour).toBe(rate);
      expect(
        graph.rows.filter((r) => r.machine === 'lab').map((r) => r.amount),
      ).toEqual([1]);
      expect(graph.edges.find((e) => e.to === 'goal/component')?.amount).toBe(
        rate,
      );
      expect(graph.nodes.filter((n) => n.kind === 'people').length).toBe(0);
    }
    for (const [rate, level] of [
      [30.001, 1],
      [45.001, 2],
      [60.001, 3],
    ]) {
      expect(
        planGoals(
          data,
          goals([request('component', rate)], { researchLevel: level }),
        ).status,
      ).toBe('infeasible');
    }
    const { ledger, graph } = build(
      goals([request('component', 0.001)], { sites: ['rift'] }),
    );
    expect(ledger.gearPerHour).toBe(22.5);
    expect(graph.nodes.find((n) => n.id === 'goal/component')?.amount).toBe(
      0.001,
    );
  });

  it('rounds the combined HUD income down, then compares it to the target', () => {
    const g = goals([request('dust', 3)], {
      sites: ['rift'],
      housing: 'starter',
    });
    const low = build(g);
    expect(low.ledger.income).toBe(3);
    const higher = {
      ...g,
      targets: [request('dust', 3), request('dust', 0.001)],
    };
    expect(checkGoals(data, higher, low.plan)).toBeUndefined();
    const { plan, ledger, graph } = build(higher);
    expect(countResidents(plan, g.sites)).toBe(17);
    expect(ledger.income).toBe(7);
    expect(graph.nodes.find((n) => n.id === 'dust')?.amount).toBe(7);
    expect(graph.edges.find((e) => e.to === 'dust')?.amount).toBe(2);
  });

  it('packs real vehicle capacities and reports impossible or timed-out orders distinctly', () => {
    const g = goals([request('fruit', 36, 'pillars')], {
      trucks: 2,
      capacity: 4,
    });
    const { graph, plan, ledger } = build(g);
    expect(plan.fleet).toEqual([4, 4]);
    expect(plan.routes.map((r) => r.slots)).toEqual([4, 2]);
    const { trucks } = mapData(data, g, plan, ledger, graph);
    expect(trucks.map((t) => [t.capacity, t.rate])).toEqual([
      [4, 24],
      [4, 12],
    ]);
    expect(trucks[0].stops).toEqual(['truck/rift/pillars/fruit', 'rift/fruit']);
    expect(trucks[1].stops).toEqual(trucks[0].stops);
    expect(graph.loads).toEqual([
      {
        from: 'rift',
        to: 'pillars',
        item: 'fruit',
        trucks: 2,
        slots: 6,
        rate: 36,
      },
    ]);
    expect(build({ ...g, capacity: 6 }).plan.fleet).toEqual([6]);
    expect(planGoals(data, { ...g, trucks: 1 }).status).toBe('infeasible');
    expect(planGoals(data, { ...g, trucks: 0 }).status).toBe('infeasible');
    expect(planGoals(data, g, 0).status).toBe('timeout');
    expect(planGoals(data, goals([])).status).toBe('error');
  });

  it('keeps optional annex yields isolated and rejects a missing host', () => {
    const g = goals([request('wine', 24, 'citadel')]);
    const normal = build(g);
    const reduced = build({ ...g, annexYield: 1 });
    expect(normal.plan.changes).toEqual({});
    expect(reduced.plan.changes['wine'].quantity).toBe(1);
    expect(reduced.plan.changes['inlaid'].quantity).toBe(1);
    expect(reduced.plan.sites['citadel'].machines['wine']).toBeGreaterThan(
      normal.plan.sites['citadel'].machines['wine'],
    );
    expect(checkGoals(data, g, reduced.plan)).toBeUndefined();
    const inlaid = goals([request('inlaid', 60, 'citadel')], {
      sites: ['citadel'],
      housing: 'starter',
    });
    const { plan, graph } = build(inlaid);
    const hosts = plan.sites['citadel'].emptyHosts!;
    expect(hosts).toEqual({ weaver: 1 });
    expect(graph.rows.filter((r) => !r.line).length).toBeGreaterThan(0);
    plan.sites['citadel'].emptyHosts = {};
    expect(checkGoals(data, inlaid, plan)).toBeUndefined();
  });

  it('routes every graph edge once and shares upstream facilities across mobile branches', async () => {
    const { graph } = build(
      goals([
        request('wine', 24, 'pillars'),
        request('component', 60),
        request('songseeker', 80, 'rift'),
      ]),
    );
    const branches = flowBranches(graph);
    const seen = new Set(
      branches.flatMap((b) => [b.node.id, ...b.inputs.map((n) => n.node.id)]),
    );
    expect(seen.size).toBe(graph.nodes.length);
    const rows = branches.flatMap((b) => b.inputs);
    expect(rows.some((n) => n.repeated)).toBeTrue();
    expect(rows.length).toBe(graph.edges.length);
    for (const n of graph.nodes.filter(
      (n) => n.kind === 'plant' || n.kind === 'freight',
    )) {
      const used = graph.edges
        .filter((e) => e.from === n.id)
        .reduce((total, e) => total + Math.round(1000 * e.amount), 0);
      expect(used).toBeLessThanOrEqual(Math.round(n.amount * 1000));
    }
    const layout = await networkLayout(graph, false);
    expect(layout.nodes.length).toBe(graph.nodes.length);
    expect(layout.wires.length).toBe(graph.edges.length);
    expect(
      layout.wires.every(
        (w) => w.path.startsWith('M') && !w.path.includes('NaN'),
      ),
    ).toBeTrue();
  });

  it('refuses workers that smuggle inventory, switch settlements or make a shortage', () => {
    const g = goals([request('salve', 24, 'pillars')]);
    const { plan } = build(g);
    function invalid(change: (p: Plan) => void): void {
      const copy = structuredClone(plan);
      change(copy);
      expect(checkGoals(data, g, copy)).toBeUndefined();
    }
    invalid((p) => (p.sites['rift'].supply = { fruit: 24 }));
    invalid((p) => (p.sites['rift'].stock = { salve: 1 }));
    invalid((p) => (p.sites['rift'].population.echoling = 16));
    invalid((p) => (p.sites['rift'].reserved.echoling = 15));
    invalid((p) => (p.sites['rift'].machines['fruit'] = 0));
    invalid((p) => (p.sites['pillars'].demand = { salve: 23.999 }));
    invalid((p) => (p.sites['pillars'].machines['component'] = 1));
    invalid((p) => (p.researchLevel = 1));
    invalid((p) => (p.routes[0].seconds = 59));
    invalid((p) => (p.routes[0].slots = 3));
    invalid((p) => (p.routes[0].from = 'citadel'));
    invalid((p) => p.fleet.push(4));
  });

  it('rejects invalid, oversized and non-production inputs before solving', () => {
    const base = goals([request('salve', 24, 'pillars')]);
    expect(validGoals(data, base)).toBeTrue();
    expect(validGoals(data, goals([]))).toBeTrue();
    expect(validAmount('population', 0.5)).toBeFalse();
    expect(validAmount('salve', 0.0001)).toBeFalse();
    for (const patch of [
      { sites: [] },
      { sites: ['rift'] },
      { sites: ['pillars', 'pillars'] },
      { sites: ['unknown'] },
      { researchLevel: 0 },
      { capacity: 5 },
      { trucks: -1 },
      { trucks: 9 },
      { housing: 'wanderer' },
      { annexYield: 3 },
      { supply: {} },
      { targets: Array(65).fill(base.targets[0]) },
      ...[
        request('salve', 0),
        request('salve', NaN),
        request('salve', Infinity),
        request('catalyst', 1),
        request('dust', 1, 'rift'),
        request('component', 1, 'rift'),
        request('constructor', 1),
        request('songseeker', 1.001),
        request('population', 59995),
      ].map((t) => ({ targets: [t] })),
    ])
      expect(validGoals(data, { ...base, ...patch })).toBeFalse();
  });
});
