import { type Budget, budget } from './budget';
import {
  baseEcholings,
  countResidents,
  goalBase,
  goalRole,
  type Goals,
  inhabitants,
  isFreeGoal,
  isHomeGoal,
  plannedHome,
  requirements,
  validGoals,
} from './goals';
import { type Counts, housingCapacity, type Plan, type Region } from './model';
import { assertPlan } from './validate';

const milli = (n: number): number => Math.round(n * 1000);

/** Count only complete houses at each settlement. Existing Echolings stay
 * outside the new housing stock, even when more than one site is open. */
export function settlementTotal(
  data: Region,
  g: Goals,
  plan: Plan,
  ledger: Budget,
  item: string,
  site: string,
): number {
  if (site && !g.sites.includes(site)) return 0;
  const sites = site ? [site] : g.sites;
  const role = goalRole(item);
  if (role && isFreeGoal(item))
    return sites.reduce((n, id) => n + ledger.sites[id].free[role], 0);
  if (role && isHomeGoal(item)) {
    const { cap } = plannedHome(data, g, role);
    const base = role === 'echoling' ? baseEcholings : 0;
    return sites.reduce(
      (n, id) => n + Math.floor((plan.sites[id].population[role] - base) / cap),
      0,
    );
  }
  return countResidents(plan, sites, role);
}

/** The search may choose any settlement for a regional order. Reserve the
 * specified local deliveries first, then assign only unclaimed net surplus.
 * Quantities are in thousandths and are never rounded to whole truckloads. */
export function allocateDeliveries(
  data: Region,
  goals: Goals,
  plan: Plan,
): boolean {
  const { goods } = requirements(data, goals);
  for (const site of goals.sites) {
    const d = plan.sites[site];
    for (const [item, n] of Object.entries(goods[site]))
      d.demand[item] = n / 1000;
  }
  const { sites } = budget(data, plan);
  for (const [item, n] of Object.entries(goods[''])) {
    let remaining = n;
    for (const site of goals.sites) {
      const assigned = Math.min(
        remaining,
        Math.max(0, milli(sites[site].balances[item].net)),
      );
      if (!assigned) continue;
      const demand = plan.sites[site].demand;
      demand[item] = (milli(demand[item] ?? 0) + assigned) / 1000;
      remaining -= assigned;
    }
    if (remaining) return false;
  }
  return true;
}

function matchesLimits(
  expected: Counts | undefined,
  actual: Counts | undefined,
  used: (key: string) => number,
): boolean {
  if (!expected || !actual) return expected === actual;
  return (
    Object.keys(expected).length === Object.keys(actual).length &&
    Object.entries(expected).every(
      ([key, limit]) => actual[key] === limit && used(key) <= limit,
    )
  );
}

/** Replay on the same exact-rational ledger as the manual editor. No worker
 * solution is presented on screen without checking the original requests. */
export function checkGoals(
  data: Region,
  goals: Goals,
  plan: Plan,
): Budget | undefined {
  try {
    if (!validGoals(data, goals)) return;
    assertPlan(data, plan);
    const base = goalBase(data, goals);
    if (
      plan.researchLevel !== goals.researchLevel ||
      JSON.stringify(plan.changes) !== JSON.stringify(base.changes) ||
      plan.routes.length !== plan.fleet.length ||
      plan.fleet.length > goals.trucks ||
      plan.fleet.some((n) => n > goals.capacity) ||
      plan.routes.some(
        (r) =>
          r.seconds !== data.trade.seconds ||
          !goals.sites.includes(r.from) ||
          !goals.sites.includes(r.to),
      )
    )
      return;
    const { goods, people, gear, dust } = requirements(data, goals);
    const ledger = budget(data, plan);
    if (
      ledger.shortfalls.length ||
      milli(ledger.gearPerHour) < gear ||
      ledger.income * 1000 < dust
    )
      return;
    for (const { id } of data.sites) {
      const d = plan.sites[id];
      const b = ledger.sites[id];
      const open = goals.sites.includes(id);
      if (
        b.disconnected ||
        b.overLimit ||
        Object.keys(d.supply).length ||
        Object.keys(d.stock).length ||
        Object.keys(d.vacancies).length ||
        d.paused ||
        d.idle ||
        d.plotEfficiency ||
        !matchesLimits(
          base.sites[id].resourceLimits,
          d.resourceLimits,
          (item) => b.balances[item].made,
        ) ||
        !matchesLimits(
          base.sites[id].facilityLimits,
          d.facilityLimits,
          (machine) => b.facilities[machine],
        ) ||
        Object.values(d.reserved).some(Boolean) ||
        (d.machines['component'] ?? 0) !==
          (base.sites[id].machines['component'] ?? 0) ||
        Object.keys(d.homes ?? {}).some(
          (h) => h !== goals.housing && h !== 'wanderer',
        ) ||
        (!open &&
          [d.homes, d.machines, d.demand, d.emptyHosts].some(
            (c) => Object.keys(c ?? {}).length,
          ))
      )
        return;
      const cap = housingCapacity(data, d);
      for (const role of inhabitants) {
        const free = open && role === 'echoling' ? baseEcholings : 0;
        if (
          b.shortage[role] ||
          d.population[role] < free ||
          d.population[role] > cap[role] + free
        )
          return;
      }
    }
    for (const [id, targets] of Object.entries(people))
      for (const [item, n] of Object.entries(targets))
        if (settlementTotal(data, goals, plan, ledger, item, id) < n) return;
    for (const { id } of data.items) {
      let regional = 0;
      for (const site of goals.sites) {
        const extra =
          milli(plan.sites[site].demand[id] ?? 0) - (goods[site][id] ?? 0);
        if (extra < 0) return;
        regional += extra;
      }
      if (regional !== (goods[''][id] ?? 0)) return;
    }
    return ledger;
  } catch {
    return;
  }
}
