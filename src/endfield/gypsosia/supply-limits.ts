import type { DistrictBudget } from './budget';
import {
  Formula,
  Plan,
  productionOrder,
  rateTolerance,
  Region,
  throughput,
} from './model';

/** Each subset is a bit mask of the three settlements. A partition of a
 * subset bounds its total by the sum of the bounds of both parts. */
function tighten(limits: number[], set: number): void {
  for (let part = (set - 1) & set; part; part = (part - 1) & set)
    limits[set] = Math.min(limits[set], limits[part] + limits[set ^ part]);
  // With three sites, adding all three pairs counts every site twice.
  if (set === 7)
    limits[set] = Math.min(
      limits[set],
      (limits[3] + limits[5] + limits[6]) / 2,
    );
}

/** Optimistic steady-state bounds for a single use. All competing uses can
 * yield and trucks may carry less. Do not sum the individual limits or use
 * them as a certificate of feasibility. The plan and its stock stay intact. */
export function supplyLimits(
  data: Region,
  plan: Plan,
  recipes: Formula[],
  sites: Record<string, DistrictBudget>,
): void {
  const bits = Object.fromEntries(data.sites.map(({ id }, i) => [id, 1 << i]));
  const sets = 1 << data.sites.length;
  const available: Record<string, number[]> = {};
  for (const f of productionOrder(recipes)) {
    const made = Array<number>(sets).fill(0);
    const delivered = Array<number>(sets).fill(0);
    const routes = plan.routes.filter((r) => r.item === f.item);
    for (let set = 1; set < sets; set++) {
      let supplied = 0;
      for (const { id } of data.sites) {
        if (!(set & bits[id])) continue;
        const balance = sites[id].balances[f.item];
        made[set] += balance.made;
        supplied += balance.supply;
      }
      for (const [input, amount] of Object.entries(f.inputs))
        made[set] = Math.min(
          made[set],
          (available[input][set] * f.quantity) / amount,
        );
      tighten(made, set);
      // Internal transfers cancel. Only production, outside supply and
      // shipments that cross into the set can feed its local uses.
      delivered[set] = made[set] + supplied;
      for (const r of routes)
        if (!(set & bits[r.from]) && set & bits[r.to])
          delivered[set] += throughput(data, r);
    }
    for (let set = 1; set < sets; set++) {
      for (let larger = set + 1; larger < sets; larger++)
        if ((larger & set) === set)
          delivered[set] = Math.min(delivered[set], delivered[larger]);
      tighten(delivered, set);
    }
    available[f.item] = delivered;
    for (const { id } of data.sites) {
      const balance = sites[id].balances[f.item];
      const site = bits[id];
      if (made[site] + rateTolerance(balance.made) < balance.made)
        balance.productionLimit = made[site];
      if (delivered[site] + rateTolerance(balance.demand) < balance.demand)
        balance.demandLimit = delivered[site];
    }
  }
}
