import { type Rational, rational } from '~/rational/rational';
import { modelDecimal } from '~/solver/model-extension';

import {
  activeHomes,
  type Counts,
  type District,
  type Formula,
  formulas,
  hostMachines,
  housingDemand,
  type People,
  type Plan,
  type Region,
  type Role,
  throughput,
} from './model';
import {
  cycles,
  limitedOutput,
  localNeeds,
  researchMultiplier,
  shipmentRate,
  target,
} from './rates';
import { supplyLimits } from './supply-limits';

export const roles: Role[] = ['echoling', 'songseeker'];

export interface Line {
  recipe: Formula;
  count: number;
  disconnected: number;
  /** Stopped machines among those with a connection. */
  idle: number;
  jobs: number;
  cap: number;
  staff: number;
  full: number;
  output: number;
}
export interface Balance {
  made: number;
  /** Current research output plus outside supply, at the target input precision. */
  labTarget?: number;
  supply: number;
  used: number;
  demand: number;
  housing: number;
  housingSupply: number;
  /** Strict upper bound only when three decimal places cannot show the rate. */
  housingUpper?: number;
  /** Local net if this truck stops, before rounding either part. */
  withoutTruck: Record<number, number>;
  sent: number;
  received: number;
  net: number;
  /** All connected facilities at full staff, including their ingredient use. */
  theoreticalNet: number;
  /** An input or transport source is drawing on stock. */
  exposed: boolean;
  minutes?: number;
  productionLimit?: number;
  demandLimit?: number;
}
export interface DistrictBudget {
  lines: Record<string, Line>;
  balances: Record<string, Balance>;
  facilities: Counts;
  /** Alternative allocation scenarios, indexed by the role served first. */
  places: Record<Role, People>;
  overLimit: number;
  income: number;
  jobs: People;
  free: People;
  shortage: People;
  disconnected: number;
}
export interface Budget {
  sites: Record<string, DistrictBudget>;
  shortfalls: { site: string; item: string; balance: Balance }[];
  slots: number;
  freight: number;
  capacity: number;
  income: number;
  cost: number;
  after: number;
  overflow: number;
  wait?: number;
  batches: number;
  gearPerHour: number;
}

// A deterministic approximation to automatic dispatch. Webster's method gives
// the next worker to the lowest (staff + 1/2) / available jobs. Adding workers
// never removes one from a line. Compare integer products, then stable item IDs.
function dispatch(lines: Line[], available: number): void {
  const total = lines.reduce((sum, l) => sum + l.cap, 0);
  if (available >= total) {
    for (const line of lines) line.staff = line.cap;
    return;
  }
  for (let n = 0; n < available; n++) {
    let next: Line | undefined;
    for (const line of lines) {
      if (line.staff === line.cap) continue;
      if (!next) next = line;
      else {
        const diff =
          (2 * line.staff + 1) * next.cap - (2 * next.staff + 1) * line.cap;
        if (diff < 0 || (diff === 0 && line.recipe.item < next.recipe.item))
          next = line;
      }
    }
    if (next) next.staff++;
  }
}

function staffing(
  data: Region,
  district: District,
  recipes: Formula[],
): Omit<DistrictBudget, 'places'> {
  const lines: Record<string, Line> = {};
  const balances: Record<string, Balance> = {};
  const ports: Record<string, number> = {};
  const facilities: Counts = { ...district.emptyHosts };
  const jobs = { ...district.reserved };
  const free = { echoling: 0, songseeker: 0 };
  const shortage = { ...free };
  let disconnected = 0;
  for (const id of hostMachines(data))
    ports[id] = 2 * (district.emptyHosts?.[id] ?? 0);
  for (const f of recipes)
    ports[f.machine] =
      (ports[f.machine] ?? 0) + 2 * (district.machines[f.item] ?? 0);

  for (const f of recipes) {
    const id = f.item;
    const count = district.machines[id] ?? 0;
    facilities[f.machine] = (facilities[f.machine] ?? 0) + count;
    const adjacent = data.machines.find((m) => m.id === f.machine)?.adjacent;
    const connected = adjacent ? Math.min(count, ports[adjacent]) : count;
    if (adjacent) ports[adjacent] -= connected;
    disconnected += count - connected;
    const seats = count * f.jobs;
    jobs[f.role] += seats;
    lines[id] = {
      recipe: f,
      count,
      disconnected: count - connected,
      idle: Math.min(connected, district.idle?.[id] ?? 0),
      jobs: seats,
      cap: Math.min(connected * f.jobs, seats - (district.vacancies[id] ?? 0)),
      staff: 0,
      full: 0,
      output: 0,
    };
    balances[id] = {
      made: 0,
      used: 0,
      sent: 0,
      received: 0,
      supply: district.supply[id] ?? 0,
      demand: target(data, district, id).toNumber(),
      housing: housingDemand(data, district, id),
      housingSupply: 0,
      withoutTruck: {},
      theoreticalNet: 0,
      net: 0,
      exposed: false,
    };
  }
  for (const role of roles) {
    const pool = Math.max(
      0,
      district.population[role] - district.reserved[role],
    );
    const group = Object.values(lines).filter(
      (l) => l.recipe.role === role && l.cap > 0,
    );
    dispatch(group, pool);
    free[role] = pool - group.reduce((n, l) => n + l.staff, 0);
    shortage[role] = Math.max(0, jobs[role] - district.population[role]);
  }
  const income =
    Math.max(0, district.population.echoling - data.income.exempt) *
      data.income.echoling +
    district.population.songseeker * data.income.songseeker;
  const overLimit = Object.entries(district.facilityLimits ?? {}).reduce(
    (sum, [machine, limit]) => sum + Math.max(0, facilities[machine] - limit),
    0,
  );
  return {
    lines,
    balances,
    income,
    jobs,
    free,
    shortage,
    disconnected,
    facilities,
    overLimit,
  };
}

/** Reserve planned shipments, ingredient use and manual targets first.
 * Each enabled good earns one step per fully supplied home. This is a
 * conditional estimate, never a population or a constraint on the solver. */
function housingPlaces(
  data: Region,
  district: District,
  balances: Record<string, Balance>,
  needs: Record<string, Rational>,
): Record<Role, People> {
  const supply: Record<string, Rational> = {};
  for (const [item, b] of Object.entries(balances)) {
    if (!b.housing) continue;
    const wanted = modelDecimal(b.housing);
    const offered = wanted.sub(needs[item]).max(rational.zero).min(wanted);
    supply[item] = offered;
    b.housingSupply = offered.toNumber();
    const milli = offered.mul(rational(1000));
    if (!milli.isInteger()) b.housingUpper = milli.ceil().toNumber() / 1000;
  }

  function assign(first: Role, other: Role): People {
    const available = { ...supply };
    const places = { echoling: 0, songseeker: 0 };
    for (const role of [first, other]) {
      for (const home of data.housing.levels) {
        if (home.role !== role) continue;
        for (const [item, rate] of Object.entries(home.demand)) {
          const count = activeHomes(district, home, item);
          if (!count) continue;
          const cost = modelDecimal(rate);
          const n = available[item].div(cost).floor().min(rational(count));
          places[role] += n.toNumber() * home.step;
          available[item] = available[item].sub(n.mul(cost));
        }
      }
    }
    return places;
  }
  return {
    echoling: assign('echoling', 'songseeker'),
    songseeker: assign('songseeker', 'echoling'),
  };
}

/** Planned rates. Keep stock buffers separate from perpetual supply. A negative
 * source tags its dependants, even across truck relays and multi-input chains. */
export function budget(data: Region, plan: Plan): Budget {
  const recipes = formulas(data, plan);
  const research = researchMultiplier(data, plan);
  let gear = rational.zero;
  const sites: Record<string, DistrictBudget> = {};
  const dependencies = new Map<Balance, Balance[]>();
  function depends(source: Balance, target: Balance): void {
    if (!dependencies.has(source)) dependencies.set(source, []);
    dependencies.get(source)?.push(target);
  }
  let tenths = 0;
  for (const site of data.sites) {
    const district = plan.sites[site.id];
    const b = staffing(data, district, recipes);
    tenths += Math.round(b.income * 10);
    // Keep signed balances exact until the last step. Otherwise a small real
    // shortage at a custom cycle boundary can be hidden by a display tolerance.
    const needs = localNeeds(data, plan, site.id);
    const theoretical = { ...needs };
    for (const f of recipes) {
      const line = b.lines[f.item];
      if (!line.count) continue;
      const speed = cycles(f, district, research);
      const connected = line.count - line.disconnected;
      const fullRounds = speed.mul(rational(connected));
      const fullOutput = limitedOutput(
        district,
        f.item,
        fullRounds.mul(rational(f.quantity)),
      );
      line.full = fullOutput.toNumber();
      theoretical[f.item] = theoretical[f.item].sub(fullOutput);
      for (const [id, quantity] of Object.entries(f.inputs))
        theoretical[id] = theoretical[id].add(
          fullRounds.mul(rational(quantity)),
        );
      // Estimate equal staffing across connected machines. Stopped machines
      // retain their share of workers but consume no ingredients.
      const running = connected - line.idle;
      if (!running || (f.jobs && !line.staff)) continue;
      const rounds = speed.mul(
        f.jobs
          ? rational(line.staff * running, f.jobs * connected)
          : rational(running),
      );
      const output = limitedOutput(
        district,
        f.item,
        rounds.mul(rational(f.quantity)),
      );
      b.balances[f.item].made = line.output = output.toNumber();
      if (f.research) {
        gear = gear.add(output);
        const balance = b.balances[f.item];
        // Rounding up even a fraction of a unit can require a whole extra lab.
        balance.labTarget = output
          .add(modelDecimal(balance.supply))
          .trunc(3)
          .toNumber();
      }
      needs[f.item] = needs[f.item].sub(output);
      for (const [id, quantity] of Object.entries(f.inputs)) {
        const use = rounds.mul(rational(quantity));
        needs[id] = needs[id].add(use);
        b.balances[id].used += use.toNumber();
        depends(b.balances[id], b.balances[f.item]);
      }
    }
    for (const [id, balance] of Object.entries(b.balances)) {
      balance.theoreticalNet = theoretical[id].inverse().toNumber();
      balance.net = needs[id].inverse().toNumber();
    }
    for (const route of plan.routes) {
      const { from, to, truck, item } = route;
      if (site.id !== from && site.id !== to) continue;
      const rate = shipmentRate(data, route);
      b.balances[item].withoutTruck[truck] = needs[item]
        .inverse()
        .add(site.id === from ? rate : rate.inverse())
        .toNumber();
    }
    sites[site.id] = {
      ...b,
      places: housingPlaces(data, district, b.balances, needs),
    };
  }
  let freight = 0;
  let slots = 0;
  for (const r of plan.routes) {
    const from = sites[r.from].balances[r.item];
    const to = sites[r.to].balances[r.item];
    const amount = throughput(data, r);
    from.sent += amount;
    to.received += amount;
    slots += r.slots;
    freight += amount;
    depends(from, to);
  }
  const shortfalls: Budget['shortfalls'] = [];
  for (const [site, b] of Object.entries(sites)) {
    for (const [item, balance] of Object.entries(b.balances)) {
      if (balance.net < 0) {
        balance.minutes = (plan.sites[site].stock[item] ?? 0) / -balance.net;
        shortfalls.push({ site, item, balance });
      }
    }
  }
  const pending = new Set(shortfalls.map((s) => s.balance));
  for (const source of pending) {
    for (const target of dependencies.get(source) ?? []) {
      target.exposed = true;
      pending.add(target);
    }
  }
  if (shortfalls.length) supplyLimits(data, plan, recipes, sites);
  const income = Math.floor(tenths / 10);
  const t = plan.treasury;
  const cost = t.purchase * t.price;
  const after = t.balance - cost;
  return {
    sites,
    shortfalls,
    slots,
    freight,
    capacity: plan.fleet.reduce((a, b) => a + b, 0),
    income,
    cost,
    after,
    overflow: Math.max(0, after - t.threshold),
    wait: after >= 0 ? 0 : income ? -after / income : undefined,
    batches: Math.ceil(t.purchase / data.shop.batch),
    gearPerHour: gear.mul(rational(60)).toNumber(),
  };
}
