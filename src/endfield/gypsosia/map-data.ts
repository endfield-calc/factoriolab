import type { Budget } from './budget';
import { settlementTotal } from './check-goals';
import type { FlowEdge, FlowNode, GoalFlow } from './goal-flow';
import {
  countResidents,
  type Goals,
  isSettlementGoal,
  requirements,
} from './goals';
import { type Plan, type Region, type Route, throughput } from './model';

export interface MapAmount {
  item: string;
  amount: number;
}

export interface MapSite {
  id: string;
  open: boolean;
  population: number;
  income: number;
  nodes: FlowNode[];
  edges: FlowEdge[];
  local: MapAmount[];
  contribution: MapAmount[];
}

export interface MapTruck extends Route {
  capacity: number;
  rate: number;
  color: string;
  stops: string[];
}

export interface MapData {
  sites: MapSite[];
  trucks: MapTruck[];
  outputs: MapAmount[];
}

/** Project a verified automatic plan onto the transport map. */
export function mapData(
  data: Region,
  goals: Goals,
  plan: Plan,
  ledger: Budget,
  graph: GoalFlow,
): MapData {
  const { goods } = requirements(data, goals);
  const orders = (site: string): MapAmount[] => {
    const items = new Set<string>();
    if (!site) {
      if (ledger.gearPerHour) items.add('component');
      items.add('dust');
      items.add('population');
    }
    for (const t of goals.targets) if (t.site === site) items.add(t.item);
    return [...items].map((item) => {
      if (item === 'component') return { item, amount: ledger.gearPerHour };
      if (item === 'dust') return { item, amount: ledger.income };
      const amount = isSettlementGoal(item)
        ? settlementTotal(data, goals, plan, ledger, item, site)
        : goods[site][item] / 1000;
      return { item, amount };
    });
  };
  const outputs = orders('');
  const sites = data.sites.map(({ id }): MapSite => {
    const open = goals.sites.includes(id);
    const site: MapSite = {
      id,
      open,
      population: 0,
      income: 0,
      nodes: [],
      edges: [],
      local: [],
      contribution: [],
    };
    if (!open) return site;
    site.population = countResidents(plan, [id]);
    site.income = ledger.sites[id].income;
    site.nodes = graph.nodes.filter(
      (n) =>
        n.site === id &&
        (n.kind === 'plant' || n.kind === 'housing' || n.kind === 'freight'),
    );
    const ids = new Set(site.nodes.map((n) => n.id));
    site.edges = graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
    site.local = orders(id);
    for (const { item } of outputs) {
      let amount: number;
      if (item === 'component') {
        if (!plan.sites[id].machines[item]) continue;
        amount = ledger.gearPerHour;
      } else if (item === 'dust') amount = site.income;
      else if (isSettlementGoal(item))
        amount = settlementTotal(data, goals, plan, ledger, item, id);
      else {
        // The plan combines local and regional deliveries. Split them in
        // thousandths before converting to display units.
        const total = Math.round((plan.sites[id].demand[item] ?? 0) * 1000);
        amount = (total - (goods[id][item] ?? 0)) / 1000;
      }
      if (amount || item === 'dust') site.contribution.push({ item, amount });
    }
    return site;
  });
  const trucks = plan.routes.map((r) => {
    // Multiple trucks can feed one receiving node. Follow its actual sources
    // so the highlighted origin also works for forwarded cargo.
    const inbound = graph.nodes.find(
      (n) => n.freight?.from === r.from && n.site === r.to && n.item === r.item,
    );
    const stops = inbound
      ? [
          inbound.id,
          ...graph.edges.filter((e) => e.to === inbound.id).map((e) => e.from),
        ]
      : [];
    return {
      ...r,
      capacity: plan.fleet[r.truck - 1],
      rate: throughput(data, r),
      color: data.trade.colors[r.truck - 1] ?? 'neutral',
      stops,
    };
  });
  return { sites, trucks, outputs };
}
