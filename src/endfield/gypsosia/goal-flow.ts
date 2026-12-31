import type { Budget, Line } from './budget';
import { settlementTotal } from './check-goals';
import {
  baseEcholings,
  countResidents,
  earningResidents,
  goalRole,
  type Goals,
  isHomeGoal,
  isPeople,
  peopleKeys,
  plannedHome,
  requirements,
} from './goals';
import {
  type Counts,
  formulas,
  type Plan,
  productionOrder,
  type Region,
  throughput,
} from './model';

export interface FacilityRow {
  site: string;
  machine: string;
  amount: number;
  line?: Line;
}

export interface Freight {
  from: string;
  to: string;
  item: string;
  trucks: number;
  slots: number;
  rate: number;
}

export interface FlowNode {
  id: string;
  kind:
    | 'plant'
    | 'freight'
    | 'delivery'
    | 'housing'
    | 'homes'
    | 'residents'
    | 'income'
    | 'people';
  site: string;
  item: string;
  /** Flow per minute, research per hour, or a count of residents or homes. */
  amount: number;
  line?: Line;
  freight?: Freight;
}

export interface FlowEdge {
  from: string;
  to: string;
  item: string;
  amount: number;
}

export interface GoalFlow {
  nodes: FlowNode[];
  edges: FlowEdge[];
  rows: FacilityRow[];
  loads: Freight[];
}

export function freightRows(data: Region, plan: Plan): Freight[] {
  const groups = new Map<string, Freight>();
  for (const r of plan.routes) {
    const key = [r.from, r.to, r.item].join('/');
    const f = groups.get(key) ?? {
      from: r.from,
      to: r.to,
      item: r.item,
      trucks: 0,
      slots: 0,
      rate: 0,
    };
    f.trucks++;
    f.slots += r.slots;
    f.rate += throughput(data, r);
    groups.set(key, f);
  }
  return [...groups.values()];
}

export function homeCount(homes: Counts | undefined): number {
  return Object.values(homes ?? {}).reduce((total, n) => total + n, 0);
}

/** Split each warehouse's actual production and incoming trucks between
 * consumers exactly once. This is a steady flow, not a build sequence. */
export function goalFlow(
  data: Region,
  goals: Goals,
  plan: Plan,
  budget: Budget,
): GoalFlow {
  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const rows: FacilityRow[] = [];
  const loads = freightRows(data, plan);
  interface Endpoint {
    node: string;
    units: number;
  }
  type Ports = Map<string, Endpoint[]>;
  const sources: Ports = new Map(),
    uses: Ports = new Map();
  function port(
    ports: Ports,
    site: string,
    item: string,
    node: string,
    amount: number,
  ): void {
    const key = site + '/' + item;
    const list = ports.get(key) ?? [];
    list.push({ node, units: Math.round(1000 * amount) });
    ports.set(key, list);
  }
  const { people, dust, gear } = requirements(data, goals);
  const regional = !!(
    gear ||
    dust ||
    peopleKeys.some((key) => people[''][key])
  );
  for (const f of productionOrder(formulas(data, plan))) {
    for (const site of goals.sites) {
      const line = budget.sites[site].lines[f.item];
      if (!line.count) continue;
      const id = site + '/' + f.item;
      const amount = f.research ? budget.gearPerHour : line.output;
      nodes.push({ id, kind: 'plant', site, item: f.item, amount, line });
      rows.push({ site, machine: f.machine, amount: line.count, line });
      port(sources, site, f.item, id, amount);
      for (const [input, n] of Object.entries(f.inputs))
        port(uses, site, input, id, (line.count * 60 * n) / f.seconds);
      if (f.research)
        edges.push({
          from: 'population',
          to: id,
          item: 'population',
          amount: countResidents(plan, goals.sites),
        });
    }
  }
  for (const freight of loads) {
    const { item, from, to, rate } = freight;
    const id = 'truck/' + from + '/' + to + '/' + item;
    nodes.push({ id, kind: 'freight', item, site: to, amount: rate, freight });
    port(uses, from, item, id, rate);
    port(sources, to, item, id, rate);
  }
  for (const site of goals.sites) {
    const d = plan.sites[site];
    for (const [machine, amount] of Object.entries(d.emptyHosts ?? {}))
      rows.push({ site, machine, amount });
    for (const [item, amount] of Object.entries(d.demand)) {
      const id = 'goal/' + site + '/' + item;
      nodes.push({ kind: 'delivery', item, id, site, amount });
      port(uses, site, item, id, amount);
    }
    const n = homeCount(d.homes);
    if (n) {
      const id = 'home/' + site;
      nodes.push({ kind: 'housing', id, site, item: 'housing', amount: n });
      for (const [item, b] of Object.entries(budget.sites[site].balances))
        if (b.housing) port(uses, site, item, id, b.housing);
      const movedIn = countResidents(plan, [site]) - baseEcholings;
      if (regional && movedIn > 0)
        edges.push({
          from: id,
          to: 'population',
          item: 'population',
          amount: movedIn,
        });
    }
    if (d.machines['component']) {
      const id = 'goal/component';
      nodes.push({
        id,
        kind: 'delivery',
        item: 'component',
        site: '',
        amount: gear / 1000,
      });
      port(uses, site, 'component', id, gear / 1000);
    }
  }
  if (regional)
    nodes.push({
      kind: 'residents',
      id: 'population',
      site: '',
      item: 'population',
      amount: countResidents(plan, goals.sites),
    });
  if (dust) {
    nodes.push({
      kind: 'income',
      id: 'dust',
      site: '',
      item: 'dust',
      amount: budget.income,
    });
    edges.push({
      from: 'population',
      to: 'dust',
      item: 'earners',
      amount: earningResidents(data, plan, goals.sites),
    });
  }
  // The headcount implied by a research target does not create a second user order.
  for (const [site, targets] of Object.entries(people))
    for (const item of Object.keys(targets)) {
      if (!goals.targets.some((t) => t.site === site && t.item === item))
        continue;
      const amount = settlementTotal(data, goals, plan, budget, item, site);
      const id = 'goal/' + site + '/' + item;
      const homes = isHomeGoal(item);
      const role = goalRole(item);
      nodes.push({ kind: homes ? 'homes' : 'people', id, item, site, amount });
      if (role && !isPeople(item)) {
        // Count full homes before combining settlements. For spare workers,
        // assign the starting population to jobs before the new arrivals.
        for (const local of site ? [site] : goals.sites) {
          const value = settlementTotal(data, goals, plan, budget, item, local);
          const occupied =
            plan.sites[local].population[role] -
            (role === 'echoling' ? baseEcholings : 0);
          const contribution = homes
            ? value * plannedHome(data, goals, role).cap
            : Math.min(occupied, value);
          if (contribution > 0)
            edges.push({
              from: 'home/' + local,
              to: id,
              item: role,
              amount: contribution,
            });
        }
        continue;
      }
      // The destination includes existing residents, the housing branch
      // accounts only for people housed by the new construction.
      const housed =
        site && item !== 'songseeker' ? amount - baseEcholings : amount;
      if (housed > 0)
        edges.push({
          from: site ? 'home/' + site : 'population',
          to: id,
          item,
          amount: housed,
        });
    }
  for (const [key, consumers] of uses) {
    const item = key.split('/')[1];
    const pool = sources.get(key) ?? [];
    for (const consumer of consumers) {
      for (const source of pool) {
        if (!consumer.units) break;
        const units = Math.min(consumer.units, source.units);
        if (!units) continue;
        edges.push({
          from: source.node,
          to: consumer.node,
          item,
          amount: units / 1000,
        });
        source.units -= units;
        consumer.units -= units;
      }
      if (consumer.units) throw new Error('Unallocated demand for ' + key);
    }
  }
  return { nodes, edges, rows, loads };
}
