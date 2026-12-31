import { Model, type Variable } from 'glpk-ts';

import { releaseGlpkModel } from '~/solver/model-lifecycle';

import { allocateDeliveries, checkGoals } from './check-goals';
import {
  type ActiveLimits,
  activeLimits,
  baseEcholings,
  freeKeys,
  goalBase,
  goalRecipes,
  goalRole,
  type Goals,
  homeKeys,
  inhabitants,
  isFreeGoal,
  isHomeGoal,
  limitCount,
  plannedHome,
  type Requirements,
  requirements,
  validGoals,
} from './goals';
import {
  available,
  type Counts,
  type Formula,
  hostMachines,
  type Plan,
  planningWeights,
  type Region,
  type Role,
} from './model';
import type { OptimizationResult } from './optimizer';

type Terms = [Variable, number][];
interface Settlement extends ActiveLimits {
  id: string;
  residents: Record<Role, Variable>;
  free: Record<Role, Terms>;
  plants: { f: Formula; count: Variable }[];
  homes: Record<string, Variable>;
  hosts: Record<string, Variable>;
  flow: Record<string, Terms>;
}

interface Lane {
  from: string;
  to: string;
  item: string;
  slots: Variable;
  trucks: Variable;
}

function count(model: Model, cost: number, ub = 9999, lb = 0): Variable {
  return model.addVar({ type: 'int', lb, ub, obj: cost });
}

function numberOf(x: Variable): number {
  const n = Math.round(x.valueMIP);
  if (!Number.isSafeInteger(n) || Math.abs(n - x.valueMIP) > 1e-6)
    throw new Error('Non-integer solution');
  return n;
}

function addMinimum(model: Model, coeffs: Terms, minimum: number): void {
  // Full machine runs, houses and truck slots use an integer lattice.
  // Round each *combined* bound once. In particular a local and a regional
  // request can share the excess from a single batch.
  let unit = 0;
  for (const [, value] of coeffs) {
    if (!Number.isSafeInteger(value)) throw new Error('Invalid rate precision');
    let b = Math.abs(value);
    while (b) [unit, b] = [b, unit % b];
  }
  if (!unit) {
    if (minimum > 0) model.addConstr({ lb: minimum, coeffs: [] });
    return;
  }
  model.addConstr({
    lb: Math.ceil(minimum / unit),
    coeffs: coeffs.map(([v, n]) => [v, n / unit]),
  });
}

/** Only the final whole machine can run into the local harvest ceiling.
 * Keep the same integer count for staffing and shared facility limits. */
function addPlant(
  model: Model,
  flow: Terms,
  cost: number,
  rate: number,
  limit: number | undefined,
): Variable {
  const cap = limit === undefined ? Infinity : Math.round(1000 * limit);
  const n = Math.min(9999, Math.ceil(cap / rate));
  const x = count(model, cost, n);
  if (!n) return x;
  if (n === 1) {
    flow.push([x, cap]);
    return x;
  }
  flow.push([x, rate]);
  if (n * rate > cap) {
    // last = 1 iff x = n. The clipped amount is in thousandths/minute.
    const last = count(model, 0, 1);
    model.addConstr({
      ub: n - 1,
      coeffs: [
        [x, 1],
        [last, -1],
      ],
    });
    model.addConstr({
      lb: 0,
      coeffs: [
        [x, 1],
        [last, -n],
      ],
    });
    flow.push([last, cap - n * rate]);
  }
  return x;
}

function production(
  model: Model,
  data: Region,
  goals: Goals,
  recipes: Formula[],
): Settlement[] {
  const levels = inhabitants.map((role) => plannedHome(data, goals, role));
  const adjacent = new Map(data.machines.map((m) => [m.id, m.adjacent]));
  const settlements: Settlement[] = [];
  for (const site of data.sites.filter((s) => goals.sites.includes(s.id))) {
    const { resourceLimits, facilityLimits } = activeLimits(goals, site.id);
    const residents = {
      echoling: count(model, 0.01, 9999, baseEcholings),
      songseeker: count(model, 0.01),
    };
    const flow: Record<string, Terms> = Object.fromEntries(
      recipes.map((f) => [f.item, []]),
    );
    const plants = recipes
      .filter((f) => available(data, site, f))
      .map((f) => {
        const rounds = 60000 / f.seconds;
        const variable = addPlant(
          model,
          flow[f.item],
          f.jobs * planningWeights.job,
          rounds * f.quantity,
          resourceLimits?.[f.item],
        );
        for (const [item, n] of Object.entries(f.inputs))
          flow[item].push([variable, -rounds * n]);
        return { f, count: variable };
      });
    const homes: Record<string, Variable> = {};
    for (const h of levels) {
      const n = (homes[h.id] = count(model, 1, Math.ceil(9999 / h.cap)));
      for (const [item, amount] of Object.entries(h.demand))
        flow[item].push([n, -Math.round(1000 * amount)]);
      const additional: Terms = [
        [n, h.cap],
        [residents[h.role], -1],
      ];
      addMinimum(model, additional, h.role === 'echoling' ? -baseEcholings : 0);
    }
    const free: Record<Role, Terms> = {
      echoling: [[residents.echoling, 1]],
      songseeker: [[residents.songseeker, 1]],
    };
    for (const x of plants) free[x.f.role].push([x.count, -x.f.jobs]);
    for (const role of inhabitants) addMinimum(model, free[role], 0);
    // Inactive primary machines are distinct from fully staffed production.
    const hosts: Record<string, Variable> = {};
    for (const id of hostMachines(data)) {
      const ports: Terms = [[(hosts[id] = count(model, 1)), 2]];
      for (const x of plants) {
        if (x.f.machine === id) ports.push([x.count, 2]);
        if (adjacent.get(x.f.machine) === id) ports.push([x.count, -1]);
      }
      addMinimum(model, ports, 0);
    }
    for (const [machine, limit] of Object.entries(facilityLimits ?? {})) {
      const coeffs: Terms = plants
        .filter(({ f }) => f.machine === machine)
        .map(({ count }) => [count, 1]);
      if (hosts[machine]) coeffs.push([hosts[machine], 1]);
      model.addConstr({ ub: limit, coeffs });
    }
    settlements.push({
      id: site.id,
      resourceLimits,
      facilityLimits,
      residents,
      free,
      plants,
      homes,
      hosts,
      flow,
    });
  }
  return settlements;
}

/** A regional home target needs integer counts per site. Summing only the
 * population could turn two half-occupied houses into a full one. */
function occupiedHomes(
  model: Model,
  data: Region,
  goals: Goals,
  sites: Settlement[],
  req: Requirements,
): boolean {
  for (const [i, role] of inhabitants.entries()) {
    const item = homeKeys[i];
    const regional = req.people[''][item] ?? 0;
    const local = sites.map((s) => req.people[s.id][item] ?? 0);
    const total = local.reduce((a, b) => a + b, 0);
    if (!regional && !total) continue;
    const { cap } = plannedHome(data, goals, role);
    const base = role === 'echoling' ? baseEcholings : 0;
    const limit = Math.floor((9999 - base) / cap);
    if (local.some((n) => n > limit) || regional > sites.length * limit)
      return false;
    const occupied: Terms = [];
    for (const [index, s] of sites.entries()) {
      const residents: Terms = [[s.residents[role], 1]];
      if (regional > total) {
        const full = count(model, 0, limit, local[index]);
        occupied.push([full, 1]);
        addMinimum(model, [...residents, [full, -cap]], base);
      } else if (local[index]) {
        addMinimum(model, residents, base + local[index] * cap);
      }
    }
    if (occupied.length) addMinimum(model, occupied, regional);
  }
  return true;
}

function population(
  model: Model,
  data: Region,
  sites: Settlement[],
  req: Requirements,
): void {
  for (const [id, thresholds] of Object.entries(req.people)) {
    const matching = sites.filter((s) => !id || s.id === id);
    for (const [key, n] of Object.entries(thresholds)) {
      if (isHomeGoal(key)) continue;
      const role = goalRole(key);
      const terms: Terms = [];
      for (const s of matching) {
        if (!role) {
          for (const r of inhabitants) terms.push([s.residents[r], 1]);
        } else if (isFreeGoal(key)) terms.push(...s.free[role]);
        else terms.push([s.residents[role], 1]);
      }
      addMinimum(model, terms, n);
    }
  }
  if (req.dust) {
    const income: Terms = [];
    for (const s of sites)
      for (const role of inhabitants)
        income.push([s.residents[role], Math.round(10 * data.income[role])]);
    // Only the regional HUD is floored. Each enabled site has its starter population.
    addMinimum(
      model,
      income,
      10 * Math.ceil(req.dust / 1000) +
        sites.length *
          data.income.exempt *
          Math.round(10 * data.income.echoling),
    );
  }
}

type Strategy = 'local' | 'direct' | 'all';

/** Candidate cargo for a small, fast network. A failure here must still
 * be retried with all lanes, including intermediate goods and relays. */
function directCargo(
  from: Settlement,
  to: Settlement,
  goals: Goals,
  supplies: Set<string>,
): Set<string> {
  const items = new Set<string>();
  if (to.id === 'pillars') {
    items.add('salve');
    items.add('fruit');
  }
  const local = goals.targets.filter((t) => t.site === to.id);
  if (from.id === 'citadel') {
    items.add('wine');
    items.add('herb');
    for (const t of local) items.add(t.item);
  }
  // Try finished housing goods when a local harvest is capped. Prefer
  // the only site with all crops if it can serve this destination.
  if (
    local.length &&
    (to.resourceLimits || to.facilityLimits) &&
    (from.id === 'citadel' ||
      to.id === 'citadel' ||
      !goals.sites.includes('citadel'))
  ) {
    for (const item of supplies) items.add(item);
  }
  for (const { f } of from.plants) {
    // Importing a small local order can free a shared planter for a crop
    // that would otherwise take several slots to deliver.
    const shared =
      to.facilityLimits?.[f.machine] != null &&
      local.some((t) => t.item === f.item);
    if (
      (shared || to.resourceLimits?.[f.item] != null) &&
      from.resourceLimits?.[f.item] !== 0
    )
      items.add(f.item);
  }
  return items;
}

function shipping(
  model: Model,
  data: Region,
  goals: Goals,
  sites: Settlement[],
  strategy: Strategy,
): Lane[] {
  if (!goals.trucks || strategy === 'local') return [];
  const lanes: Lane[] = [];
  const slotSize = (data.trade.slotSize * 60000) / data.trade.seconds;
  const fleet: Terms = [];
  const supplies = new Set(
    inhabitants.flatMap((role) =>
      Object.keys(plannedHome(data, goals, role).demand),
    ),
  );
  for (const from of sites)
    for (const to of sites) {
      if (from === to) continue;
      const direct =
        strategy === 'direct'
          ? directCargo(from, to, goals, supplies)
          : undefined;
      for (const item of Object.keys(from.flow)) {
        if (direct && !direct.has(item)) continue;
        // Break otherwise equivalent choices in favour of shipping finished
        // goods and leaving the only herb-growing site free for later orders.
        const tie =
          (data.items.find((i) => i.id === item)?.kind === 'raw' ? 0.2 : 0) +
          (from.id === 'citadel' ? 0.1 : 0);
        const trucks = count(model, planningWeights.truck + tie, goals.trucks);
        const slots = count(
          model,
          planningWeights.slot,
          goals.trucks * goals.capacity,
        );
        addMinimum(
          model,
          [
            [trucks, goals.capacity],
            [slots, -1],
          ],
          0,
        );
        addMinimum(
          model,
          [
            [slots, 1],
            [trucks, -1],
          ],
          0,
        );
        fleet.push([trucks, 1]);
        from.flow[item].push([slots, -slotSize]);
        to.flow[item].push([slots, slotSize]);
        lanes.push({ from: from.id, to: to.id, item, trucks, slots });
      }
    }
  if (fleet.length) model.addConstr({ ub: goals.trucks, coeffs: fleet });
  return lanes;
}

/** Strengthen the transport relaxation when a settlement cannot gather
 * enough for its local orders and occupied homes. Only count residents of
 * a required role. A population goal can use either type of housing. */
function localFreightBounds(
  model: Model,
  data: Region,
  goals: Goals,
  req: Requirements,
  site: Settlement,
  lanes: Lane[],
): void {
  const { resourceLimits, facilityLimits } = site;
  if (!resourceLimits && !facilityLimits) return;
  const need = { ...req.goods[site.id] };
  const people = req.people[site.id];
  for (const [index, role] of inhabitants.entries()) {
    const home = plannedHome(data, goals, role);
    const base = role === 'echoling' ? baseEcholings : 0;
    const minimum = Math.max(people[role] ?? 0, people[freeKeys[index]] ?? 0);
    const homes = Math.max(
      people[homeKeys[index]] ?? 0,
      Math.ceil((minimum - base) / home.cap),
    );
    if (homes)
      for (const [item, n] of Object.entries(home.demand))
        need[item] = (need[item] ?? 0) + homes * Math.round(n * 1000);
  }

  const capacity =
    (goals.capacity * data.trade.slotSize * 60000) / data.trade.seconds;
  const incoming = lanes.filter((l) => l.to === site.id);
  for (const { f } of site.plants) {
    if (!need[f.item]) continue;
    for (const [raw, units] of Object.entries(f.inputs)) {
      if (!data.items.some((i) => i.id === raw && i.kind === 'raw')) continue;
      // Each incoming truck can carry the finished product OR its ingredient.
      // Count the more productive cargo and ignore other uses of this raw item.
      const trucks: Terms = incoming
        .filter((l) => l.item === raw || l.item === f.item)
        .map((l) => [l.trucks, 1]);
      const demand = need[f.item] * units;
      const perTruck = capacity * Math.max(units, f.quantity);
      const producer = site.plants.find((p) => p.f.item === raw);
      const limit = producer ? resourceLimits?.[raw] : 0;
      if (limit != null) {
        const remaining = demand - Math.round(1000 * limit) * f.quantity;
        if (remaining > 0)
          addMinimum(model, trucks, Math.ceil(remaining / perTruck));
      }
      if (producer && facilityLimits?.[producer.f.machine] != null) {
        // One local grower can replace at most its own output. The same
        // grower count also participates in the shared machine budget.
        const perMachine =
          (60000 * producer.f.quantity * f.quantity) / producer.f.seconds;
        addMinimum(
          model,
          [...trucks, [producer.count, 1]],
          Math.ceil(demand / Math.max(perTruck, perMachine)),
        );
      }
    }
  }
}

function balances(
  model: Model,
  data: Region,
  goals: Goals,
  sites: Settlement[],
  req: Requirements,
  strategy: Strategy,
): Lane[] {
  for (const item of Object.keys(sites[0].flow)) {
    const regional: Terms = sites.flatMap((s) => s.flow[item]);
    const local = sites.reduce((n, s) => n + (req.goods[s.id][item] ?? 0), 0);
    // Cross-site shipments cancel. Keep this constraint even with no trucks.
    addMinimum(model, regional, local + (req.goods[''][item] ?? 0));
  }
  const lanes = shipping(model, data, goals, sites, strategy);
  for (const s of sites) {
    if (strategy !== 'local')
      localFreightBounds(model, data, goals, req, s, lanes);
    for (const [item, terms] of Object.entries(s.flow))
      addMinimum(model, terms, req.goods[s.id][item] ?? 0);
  }
  return lanes;
}

function nonzero(vars: Record<string, Variable>): Counts {
  const result: Counts = {};
  for (const [id, v] of Object.entries(vars))
    if (numberOf(v)) result[id] = numberOf(v);
  return result;
}

function readPlan(
  data: Region,
  goals: Goals,
  sites: Settlement[],
  lanes: Lane[],
): Plan {
  const plan = goalBase(data, goals);
  for (const s of sites) {
    const d = plan.sites[s.id];
    for (const role of inhabitants)
      d.population[role] = numberOf(s.residents[role]);
    for (const { f, count } of s.plants)
      if (numberOf(count)) d.machines[f.item] = numberOf(count);
    d.homes = nonzero(s.homes);
    d.emptyHosts = nonzero(s.hosts);
  }
  for (const lane of lanes) {
    let left = numberOf(lane.slots);
    for (let n = numberOf(lane.trucks); n > 0; n--) {
      const slots = Math.min(goals.capacity, left - n + 1);
      const capacity = Math.min(
        ...data.trade.capacities.filter((c) => c >= slots),
      );
      const truck = plan.fleet.push(capacity);
      plan.routes.push({
        truck,
        from: lane.from,
        to: lane.to,
        item: lane.item,
        slots,
        seconds: data.trade.seconds,
      });
      left -= slots;
    }
    if (left) throw new Error('Unassigned cargo');
  }
  return plan;
}

function solve(
  data: Region,
  goals: Goals,
  req: Requirements,
  strategy: Strategy,
  deadline: number,
): OptimizationResult {
  if (deadline <= performance.now()) return { status: 'timeout' };
  const model = new Model({ sense: 'min' });
  try {
    const sites = production(model, data, goals, goalRecipes(data, goals));
    if (!occupiedHomes(model, data, goals, sites, req))
      return { status: 'infeasible' };
    population(model, data, sites, req);
    const lanes = balances(model, data, goals, sites, req, strategy);
    const limitTime = Math.floor(deadline - performance.now());
    if (limitTime < 1) return { status: 'timeout' };
    const code = model.intopt({
      msgLevel: 'off',
      presolve: true,
      limitTime,
      tolInt: 1e-9,
      tolObj: 1e-9,
      cutsMIR: true,
      heuristicFP: true,
      gapMIP: 0.001,
    });
    const status = model.statusMIP;
    if (
      code === 'no_primal_feasible' ||
      (code === 'ok' && status === 'no_feasible')
    )
      return { status: 'infeasible' };
    if (status !== 'optimal' && status !== 'feasible')
      return { status: code === 'time_limit' ? 'timeout' : 'error' };
    const plan = readPlan(data, goals, sites, lanes);
    if (
      !allocateDeliveries(data, goals, plan) ||
      !checkGoals(data, goals, plan)
    )
      return { status: 'error' };
    return { status: 'feasible', plan };
  } finally {
    releaseGlpkModel(model);
  }
}

/** Find a verified build, with no claim of global optimality. Expanding the
 * network is a fallback, not a reason to replace a fast working local plan. */
export function planGoals(
  data: Region,
  goals: Goals,
  timeMs = 3000,
): OptimizationResult {
  const start = performance.now();
  try {
    if (!validGoals(data, goals) || !goals.targets.length)
      return { status: 'error' };
    const req = requirements(data, goals);
    if (req.researchers === undefined) return { status: 'infeasible' };
    if (goals.trucks && goals.sites.length > 1) {
      const direct = goals.targets.some((t) => t.site);
      const small = solve(
        data,
        goals,
        req,
        direct ? 'direct' : 'local',
        start + Math.min(250, timeMs / 4),
      );
      if (small.plan) return small;
      const limited =
        goals.useResourceLimits !== false && limitCount(goals) > 0;
      if (!direct && (limited || small.status !== 'infeasible')) {
        // When local plots run out, a small number of direct deliveries
        // often suffices. Keep these trials inside the direct search budget.
        if (limited) {
          const slice = Math.min(200, timeMs / 6);
          for (const trucks of [1, 2]) {
            if (trucks >= goals.trucks) break;
            const trial = solve(
              data,
              { ...goals, trucks },
              req,
              'direct',
              start + slice * trucks,
            );
            if (trial.plan) return trial;
          }
        }
        const retry = solve(
          data,
          goals,
          req,
          'direct',
          start + Math.min(600, timeMs / 2),
        );
        if (retry.plan) return retry;
      }
    }
    return solve(data, goals, req, 'all', start + timeMs);
  } catch {
    return { status: 'error' };
  }
}
