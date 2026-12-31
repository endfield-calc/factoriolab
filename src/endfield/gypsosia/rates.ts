import { Rational, rational } from '~/rational/rational';
import { modelDecimal } from '~/solver/model-extension';

import {
  type District,
  type Formula,
  housingDemand,
  type Plan,
  type Region,
  type Route,
} from './model';
import { researchPercent, researchPopulation } from './research';

/** Add the two components as decimals before any subtraction or rounding. */
export function target(data: Region, d: District, item: string): Rational {
  return modelDecimal(d.demand[item] ?? 0).add(
    modelDecimal(housingDemand(data, d, item)),
  );
}

export function researchMultiplier(data: Region, plan: Plan): Rational {
  const percent = researchPercent(
    data,
    researchPopulation(plan),
    plan.researchLevel,
  );
  return rational(percent * 100, 10000);
}

/** Exact batches per minute before staffing. */
export function cycles(f: Formula, d: District, research: Rational): Rational {
  return rational(60, f.seconds).mul(
    f.research ? research : rational(d.plotEfficiency?.[f.item] ?? 100, 100),
  );
}

/** Apply the cap once to the whole line, before outside supply or transfers. */
export function limitedOutput(
  d: District,
  item: string,
  output: Rational,
): Rational {
  const limit = d.resourceLimits?.[item];
  return limit === undefined ? output : output.min(modelDecimal(limit));
}

export function shipmentRate(data: Region, route: Route): Rational {
  return rational(60 * route.slots * data.trade.slotSize, route.seconds);
}

/** External demand net of extra supplies and already assigned vehicles.
 * Positive is a requirement. Inputs and outputs of machines come later. */
export function localNeeds(
  data: Region,
  plan: Plan,
  site: string,
): Record<string, Rational> {
  const d = plan.sites[site];
  const needs = Object.fromEntries(
    data.items.map(({ id }) => [
      id,
      target(data, d, id).sub(modelDecimal(d.supply[id] ?? 0)),
    ]),
  );
  for (const r of plan.routes) {
    const units = shipmentRate(data, r);
    if (r.from === site) needs[r.item] = needs[r.item].add(units);
    if (r.to === site) needs[r.item] = needs[r.item].sub(units);
  }
  return needs;
}
