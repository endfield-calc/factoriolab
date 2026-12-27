import { Rational, rational } from '~/rational/rational';
import { modelDecimal } from '~/solver/model-extension';

import {
  District,
  Formula,
  formulas,
  Plan,
  productionOrder,
  Region,
} from './model';
import { target } from './rates';

interface Source {
  site: string;
  formula: Formula;
  rounds: Rational;
}

interface Inbound {
  site: string;
  goods: Set<string>;
  trucks: number;
}

interface Bounds {
  minimum: Record<string, Rational>;
  inbound: Inbound[];
}

function net(data: Region, district: District, item: string): Rational {
  return target(data, district, item).sub(
    modelDecimal(district.supply[item] ?? 0),
  );
}

/** Work from finished goods towards resources. For a regional bound the
 * fastest site gives a lower bound on machines, and the slowest site gives
 * a lower bound on the inputs used per machine. Excess may be discarded. */
export function minimumPlants(
  order: Formula[],
  sources: Source[],
  required: Record<string, Rational>,
  local?: { site: string; regional: Record<string, Rational> },
): { counts: Record<string, Rational>; missing: boolean } {
  const needs = { ...required };
  const result: Record<string, Rational> = {};
  let missing = false;
  for (const f of order.toReversed()) {
    const all = sources.filter((s) => s.formula.item === f.item);
    const options = local ? all.filter((s) => s.site === local.site) : all;
    // A local deficit at a missing resource requires a shipment. This is
    // decisive only for fixed routes where incoming loads are already counted.
    if (!options.length) {
      if (needs[f.item].p > 0n) missing = true;
      continue;
    }
    const speeds = options.map((s) => s.rounds);
    const fastest = speeds.reduce((a, b) => a.max(b));
    const slowest = speeds.reduce((a, b) => a.min(b));
    let count = needs[f.item]
      .max(rational.zero)
      .div(fastest.mul(rational(f.quantity)))
      .ceil();
    if (local && all.length === 1) count = count.max(local.regional[f.item]);
    result[f.item] = count;
    for (const [item, amount] of Object.entries(f.inputs)) {
      const use = count.mul(slowest).mul(rational(amount));
      needs[item] = needs[item].add(use);
    }
  }
  return { counts: result, missing };
}

/** One unit of each product contains w units of the unavailable resource.
 * Weight and sum the local balances. Production cancels and exports can
 * only increase imports. Even if every slot carried the most concentrated
 * product, the largest k trucks must cover the remaining deficit. */
function requiredImports(
  data: Region,
  order: Formula[],
  plan: Plan,
  site: string,
  raw: string,
  slotRate: Rational,
): Inbound | undefined {
  const weights = new Map<string, Rational>();
  let deficit = rational.zero;
  let perUnit = rational.zero;
  for (const f of order) {
    let w = f.item === raw ? rational.one : rational.zero;
    for (const [input, quantity] of Object.entries(f.inputs)) {
      const weight = weights.get(input);
      if (weight) w = w.add(weight.mul(rational(quantity, f.quantity)));
    }
    if (w.isZero()) continue;
    weights.set(f.item, w);
    deficit = deficit.add(net(data, plan.sites[site], f.item).mul(w));
    perUnit = perUnit.max(w);
  }
  if (deficit.p <= 0n) return;
  let trucks = 0;
  for (const capacity of plan.fleet.toSorted((a, b) => b - a)) {
    trucks++;
    deficit = deficit.sub(slotRate.mul(perUnit).mul(rational(capacity)));
    if (deficit.p <= 0n) break;
  }
  // A deficit exceeding the entire fleet will be caught by the balances.
  return { site, goods: new Set(weights.keys()), trucks };
}

/** Only for free dispatch with a common travel time and no preassigned lanes. */
export function dispatchBounds(
  data: Region,
  plan: Plan,
  sources: Source[],
): Bounds {
  const order = productionOrder(formulas(data, plan));
  const total = (districts: District[]): Record<string, Rational> =>
    Object.fromEntries(
      order.map(({ item }) => [
        item,
        districts.reduce((n, d) => n.add(net(data, d, item)), rational.zero),
      ]),
    );
  const { counts: minimum } = minimumPlants(
    order,
    sources,
    total(Object.values(plan.sites)),
  );
  const inbound: Inbound[] = [];
  const slotRate = rational(60 * data.trade.slotSize, data.trade.seconds);
  for (const { id: site } of data.sites) {
    const district = plan.sites[site];
    const { counts: local } = minimumPlants(order, sources, total([district]), {
      site,
      regional: minimum,
    });
    for (const { id, kind } of data.items) {
      if (kind !== 'raw' || Object.hasOwn(local, id)) continue;
      const cut = requiredImports(data, order, plan, site, id, slotRate);
      if (cut) inbound.push(cut);
    }
    // If nothing made by this workforce or downstream of it is imported,
    // the local recursion bounds all of its jobs, regardless of other cargo.
    for (const role of ['echoling', 'songseeker'] as const) {
      const goods = new Set<string>();
      let jobs = rational.zero;
      for (const f of order) {
        const count = local[f.item];
        if (count && f.role === role) {
          jobs = jobs.add(count.mul(rational(f.jobs)));
          goods.add(f.item);
        } else if (Object.keys(f.inputs).some((id) => goods.has(id)))
          goods.add(f.item);
      }
      if (
        jobs.gt(rational(district.population[role] - district.reserved[role]))
      )
        inbound.push({ site, goods, trucks: 1 });
    }
  }
  return { minimum, inbound };
}
