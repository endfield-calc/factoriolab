import type { Budget } from './budget';
import type { GoalFlow } from './goal-flow';
import {
  baseEcholings,
  earningResidents,
  type Goals,
  inhabitants,
  labRate,
  plannedHome,
} from './goals';
import type { Counts, Home, Plan, Region } from './model';
import { researchPercent } from './research';

interface DistrictSupply {
  id: string;
  income: number;
  homes: {
    type: Home;
    count: number;
    population: number;
    capacity: number;
    vacant: number;
    jobs: number;
    free: number;
    canFillNext: boolean;
    extra: number;
    missing: { item: string; amount: number }[];
  }[];
  goods: {
    item: string;
    consumers: number[];
    total: number;
    imported: number;
    local: number;
    left: number;
  }[];
}

export interface Settlements {
  sites: DistrictSupply[];
  population: number;
  employed: number;
  full: number;
  lab: boolean;
  level: number;
  limit: number;
  gear: number;
  fullGear: number;
  maxGear: number;
  percent: number;
  income: number;
  fullIncome: number;
  earning: number;
}

/** A snapshot of a verified, fully supplied steady state. The same stock of
 * spare goods can feed either type of new home, so never add the two counts. */
export function settlements(
  data: Region,
  goals: Goals,
  plan: Plan,
  ledger: Budget,
  graph: GoalFlow,
): Settlements {
  const levels = inhabitants.map((role) => plannedHome(data, goals, role));
  const items = Array.from(
    new Set(levels.flatMap((h) => Object.keys(h.demand))),
  );
  const sites = goals.sites.map((id) => {
    const d = plan.sites[id];
    const b = ledger.sites[id];
    // A shipment can serve factories, deliveries and homes simultaneously.
    // Use only its allocated housing edges, never the full incoming volume.
    const imported: Counts = {};
    for (const e of graph.edges) {
      if (e.to === 'home/' + id && e.from.startsWith('truck/'))
        imported[e.item] =
          (imported[e.item] ?? 0) + Math.round(1000 * e.amount);
    }
    const surplus = (item: string): number =>
      Math.round(1000 * b.balances[item].net);
    const homes = levels.map((h) => {
      const count = d.homes?.[h.id] ?? 0;
      const population = d.population[h.role];
      const base = h.role === 'echoling' ? baseEcholings : 0;
      // The planner cannot put more than 9,999 residents of one role in a
      // settlement, even if one last whole building provides extra places.
      const capacity = Math.min(9999, base + count * h.cap);
      const needs = Object.entries(h.demand).map(([item, rate]) => ({
        item,
        required: Math.round(rate * 1000),
        left: surplus(item),
      }));
      return {
        type: h,
        count,
        population,
        capacity,
        vacant: capacity - population,
        jobs: b.jobs[h.role],
        free: b.free[h.role],
        canFillNext: base + (count + 1) * h.cap <= 9999,
        extra: Math.min(...needs.map((x) => Math.floor(x.left / x.required))),
        missing: needs
          .filter((x) => x.left < x.required)
          .map((x) => ({ item: x.item, amount: (x.required - x.left) / 1000 })),
      };
    });
    const goods = items
      .map((item) => {
        const balance = b.balances[item];
        const received = imported[item] ?? 0;
        return {
          item,
          consumers: homes.map(
            ({ type, count }) => count * (type.demand[item] ?? 0),
          ),
          total: balance.housing,
          imported: received / 1000,
          local: (Math.round(1000 * balance.housing) - received) / 1000,
          left: surplus(item) / 1000,
        };
      })
      .filter((x) => x.total || x.left);
    return { id, homes, goods, income: b.income };
  });
  const residents = sites.flatMap((s) => s.homes);
  const population = residents.reduce((n, h) => n + h.population, 0);
  const employed = residents.reduce((n, h) => n + h.jobs, 0);
  // Each site already pays for whole homes. This second scenario changes
  // only occupancy, never the number of buildings, deliveries or workers.
  let full = 0,
    tenths = 0;
  for (const h of residents) {
    const n = h.capacity;
    full += n;
    const exempt = h.type.role === 'echoling' ? data.income.exempt : 0;
    tenths +=
      Math.max(0, n - exempt) * Math.round(10 * data.income[h.type.role]);
  }
  const level = goals.researchLevel;
  const limit = data.research.channels
    .slice(0, level)
    .reduce((n, c) => n + c.capacity, 0);
  const lab = ledger.gearPerHour > 0;
  return {
    sites,
    population,
    employed,
    full,
    lab,
    level,
    limit,
    gear: lab ? ledger.gearPerHour : labRate(data, population, level),
    fullGear: labRate(data, full, level),
    maxGear: labRate(data, limit, level),
    percent: researchPercent(data, population, level),
    income: ledger.income,
    earning: earningResidents(data, plan, goals.sites),
    fullIncome: Math.floor(tenths / 10),
  };
}
