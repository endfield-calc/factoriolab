import { Model, Variable } from 'glpk-ts';

import { abs, gcd, Rational, rational } from '~/rational/rational';
import { modelDecimal } from '~/solver/model-extension';
import { releaseGlpkModel } from '~/solver/model-lifecycle';

import { dispatchBounds, minimumPlants } from './bounds';
import {
  available,
  Formula,
  formulas,
  Plan,
  planningWeights,
  planSize,
  productionOrder,
  Region,
  Route,
} from './model';
import {
  cycles,
  limitedOutput,
  localNeeds,
  researchMultiplier,
  target,
} from './rates';

export interface OptimizationResult {
  status: 'optimal' | 'feasible' | 'timeout' | 'infeasible' | 'error';
  plan?: Plan;
}

interface Production {
  site: string;
  formula: Formula;
  count: Variable;
  rounds: Rational;
}

interface Lane {
  route: Omit<Route, 'truck' | 'slots'>;
  slots: Variable;
  trucks: { capacity: number; count: Variable }[];
}

const roles = ['echoling', 'songseeker'] as const;

const { job: jobCost, truck: truckCost, slot: slotCost } = planningWeights;

function production(model: Model, data: Region, plan: Plan): Production[] {
  const research = researchMultiplier(data, plan);
  // With no residents a standalone lab cannot improve any balance. Omit
  // these columns before division in the bounds and balance lattice.
  const recipes = formulas(data, plan).filter(
    (f) => !f.research || research.nonzero(),
  );
  const attached = new Map(data.machines.map((m) => [m.id, m.adjacent]));
  const result: Production[] = [];
  for (const site of data.sites) {
    const district = plan.sites[site.id];
    // The only zero-job recipe is independent research. Its product cannot
    // travel, feed another recipe or unlock an annex. Bound free columns at
    // the minimum needed locally, including external supply and speed.
    const upper = (f: Formula, rounds: Rational): number => {
      if (f.jobs) return Math.floor(district.population[f.role] / f.jobs);
      const needed = target(data, district, f.item)
        .sub(modelDecimal(district.supply[f.item] ?? 0))
        .max(rational.zero);
      const rate = rounds.mul(rational(f.quantity));
      return needed.div(rate).ceil().min(rational(9999)).toNumber();
    };
    const local = recipes
      .filter((f) => available(data, site, f))
      .map((formula) => {
        const rounds = cycles(formula, district, research);
        return {
          site: site.id,
          formula,
          count: model.addVar({
            type: 'int',
            obj: formula.jobs * jobCost,
            lb: 0,
            ub: upper(formula, rounds),
          }),
          rounds,
        };
      });
    for (const role of roles) {
      model.addConstr({
        ub: district.population[role] - district.reserved[role],
        coeffs: local
          .filter((p) => p.formula.role === role)
          .map((p) => [p.count, p.formula.jobs]),
      });
    }
    for (const [machine, limit] of Object.entries(
      district.facilityLimits ?? {},
    )) {
      model.addConstr({
        ub: limit - (district.emptyHosts?.[machine] ?? 0),
        coeffs: local
          .filter((p) => p.formula.machine === machine)
          .map((p) => [p.count, 1]),
      });
    }
    // A primary facility can host two annexes, irrespective of which of its
    // formulas is running. Several annex types may share this same budget.
    for (const host of new Set(attached.values())) {
      if (!host) continue;
      model.addConstr({
        ub: 2 * (district.emptyHosts?.[host] ?? 0),
        coeffs: local.map(({ count, formula: f }) => [
          count,
          f.machine === host ? -2 : attached.get(f.machine) === host ? 1 : 0,
        ]),
      });
    }
    result.push(...local);
  }
  return result;
}

function transport(model: Model, data: Region, plan: Plan): Lane[] {
  const sizes = [...new Set(plan.fleet)].map((capacity) => {
    const total = plan.fleet.filter((s) => s === capacity).length;
    return { capacity, total, limit: model.addConstr({ ub: total }) };
  });
  const lanes: Lane[] = [];
  const maxSlots = plan.fleet.reduce((sum, n) => sum + n, 0);
  for (const { id: item, freight } of data.items) {
    if (!freight) continue;
    for (const { id: from } of data.sites) {
      for (const { id: to } of data.sites) {
        if (from === to) continue;
        const slots = model.addVar({
          type: 'int',
          obj: slotCost,
          lb: 0,
          ub: maxSlots,
        });
        const min = model.addConstr({ lb: 0, coeffs: [[slots, 1]] });
        const max = model.addConstr({ ub: 0, coeffs: [[slots, 1]] });
        const trucks = sizes.map(({ capacity, total, limit }) => {
          const count = model.addVar({
            type: 'int',
            obj: truckCost,
            lb: 0,
            ub: total,
          });
          limit.add(count, 1);
          // Each truck carries at least one slot, up to its own capacity.
          min.add(count, -1);
          max.add(count, -capacity);
          return { capacity, count };
        });
        lanes.push({
          route: { from, to, item, seconds: data.trade.seconds },
          slots,
          trucks,
        });
      }
    }
  }
  return lanes;
}

function strengthenDispatch(
  model: Model,
  data: Region,
  plan: Plan,
  machines: Production[],
  lanes: Lane[],
): void {
  const { minimum, inbound } = dispatchBounds(data, plan, machines);
  for (const [item, count] of Object.entries(minimum)) {
    if (count.isZero()) continue;
    const vars = machines
      .filter((m) => m.formula.item === item)
      .map((m) => m.count);
    // Extreme edited coefficients can exceed safe integers. One above the
    // combined column limit is already enough to certify impossibility.
    const limit = vars.length * 9999;
    model.addConstr({
      lb: count.min(rational(limit + 1)).toNumber(),
      coeffs: vars.map((v) => [v, 1]),
    });
  }
  const reserved = new Set<Lane>();
  let required = 0;
  for (const { site, goods, trucks } of inbound) {
    const group = lanes.filter(
      (l) => l.route.to === site && goods.has(l.route.item),
    );
    model.addConstr({
      lb: trucks,
      coeffs: group.flatMap((l) =>
        l.trucks.map(({ count }): [Variable, number] => [count, 1]),
      ),
    });
    // A single shipment can satisfy overlapping material or job bounds.
    // Only add disjoint sets and never reserve a particular truck type.
    if (group.some((l) => reserved.has(l))) continue;
    for (const lane of group) reserved.add(lane);
    required += trucks;
  }
  if (required === plan.fleet.length) {
    for (const lane of lanes) {
      if (reserved.has(lane)) continue;
      lane.slots.ub = 0;
      for (const { count } of lane.trucks) count.ub = 0;
    }
  }
}

type Terms = [Variable, Rational][];
interface BalanceRow {
  terms: Terms;
  required: Rational;
}
interface RateGroup {
  coeffs: [Variable, number][];
  lower: number;
  upper: number;
  current: number;
}

// All columns are integers. The left side is an integer multiple of the
// greatest common divisor of the rates, so e.g. 12x >= 12.00001 needs x >= 2.
function balance(model: Model, terms: Terms, required: Rational): void {
  if (!terms.length) {
    if (required.p > 0n) model.addConstr({ lb: 1 });
    return;
  }
  let numerator = 0n;
  let denominator = 1n;
  for (const [, value] of terms) {
    numerator = gcd(numerator, value.p);
    denominator *= value.q / gcd(denominator, value.q);
  }
  const unit = new Rational(numerator, denominator);
  const bound = required.div(unit);
  // BigInt division already rounds negative numbers towards positive infinity.
  const ceil =
    bound.p / bound.q + (bound.p > 0n && !bound.isInteger() ? 1n : 0n);
  // Keep the original rates for GLPK. Scaling the whole row by 1/unit
  // creates large coefficients when user-specified cycle times are coprime.
  model.addConstr({
    lb: rational(ceil).mul(unit).toNumber(),
    coeffs: terms.map(([v, c]) => [v, c.toNumber()]),
  });
}

function balances(
  model: Model,
  data: Region,
  plan: Plan,
  machines: Production[],
  lanes: Lane[],
): BalanceRow[] {
  const rows: BalanceRow[] = [];
  const addRow = (terms: Terms, required: Rational): void => {
    rows.push({ terms, required });
    balance(model, terms, required);
  };
  const slotRate = rational(60 * data.trade.slotSize, data.trade.seconds);
  const needs = Object.fromEntries(
    data.sites.map(({ id }) => [id, localNeeds(data, plan, id)]),
  );
  if (!lanes.length) {
    // When all transfers are fixed, reverse the recipe graph separately at
    // each site. A zero-production column with a coprime cycle must not blur
    // a true shortage through GLPK's feasibility tolerance.
    const order = productionOrder(formulas(data, plan));
    for (const { id } of data.sites) {
      const sources = machines.filter((m) => m.site === id);
      const { counts: minimum, missing } = minimumPlants(
        order,
        sources,
        needs[id],
      );
      if (missing) {
        // Certify the contradiction even when GLPK would tolerate the tiny
        // residual of a large row near an external supply boundary.
        model.addConstr({ lb: 1 });
      }
      for (const { formula, count } of sources) {
        const n = minimum[formula.item];
        if (n.p > 0n)
          model.addConstr({
            lb: n.min(rational(10000)).toNumber(),
            coeffs: [[count, 1]],
          });
      }
    }
  }
  for (const { id: item } of data.items) {
    let total = rational.zero;
    const regional: Terms = [];
    for (const { id } of data.sites) {
      const required = needs[id][item];
      const terms: Terms = [];
      let producer: Variable | undefined;
      for (const { site, formula: f, count, rounds } of machines) {
        if (site !== id) continue;
        if (f.item === item) producer = count;
        const net = (f.item === item ? f.quantity : 0) - (f.inputs[item] ?? 0);
        if (net) terms.push([count, rounds.mul(rational(net))]);
      }
      // Summing local balances cancels transport. Rounding this aggregate
      // gives a stronger production bound before branching on truck types.
      total = total.add(required);
      regional.push(...terms);
      for (const { route, slots } of lanes) {
        if (route.item !== item) continue;
        if (route.from === id) terms.push([slots, slotRate.inverse()]);
        if (route.to === id) terms.push([slots, slotRate]);
      }
      addRow(terms, required);
      // min(output, limit) covers the residual need iff both bounds do.
      // Only the local raw producer drops out of the second exact row.
      const limit = plan.sites[id].resourceLimits?.[item];
      if (limit !== undefined)
        addRow(
          terms.filter(([variable]) => variable !== producer),
          required.sub(modelDecimal(limit)),
        );
    }
    if (lanes.length) balance(model, regional, total);
  }
  return rows;
}

/** Every machine, vehicle and cargo column has a finite integer bound. */
function solution(variable: Variable): { value: number; limit: number } {
  const value = variable.valueMIP;
  const limit = variable.ub;
  if (
    limit === undefined ||
    !Number.isSafeInteger(limit) ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > limit
  )
    throw new Error('Invalid integer solution');
  return { value, limit };
}
function integer(variable: Variable): number {
  return solution(variable).value;
}

/** A floating-point solution can miss a small deficit even after rounding the
 * RHS to the output lattice. For any violated exact row a·z < b, every feasible
 * integer x has a·(x-z) > 0. After grouping equal absolute rates, at least
 * one signed group total must increase by one. In particular, sending equal
 * loads both ways cannot improve net imports. Use small integer column
 * bounds instead of scaling the rates by large common denominators. */
function separateDeficit(
  model: Model,
  rows: BalanceRow[],
  seen: Set<string>,
): 'retry' | 'infeasible' | 'error' {
  for (const [i, { terms, required }] of rows.entries()) {
    // Read all incumbent values before changing the model.
    const values = terms.map(([v]) => solution(v));
    const sum = terms.reduce(
      (n, [, a], j) => n.add(a.mul(rational(values[j].value))),
      rational.zero,
    );
    if (!required.gt(sum)) continue;
    const groups = new Map<string, RateGroup>();
    for (const [j, [x, a]] of terms.entries()) {
      const rate = `${abs(a.p)}/${a.q}`;
      const group: RateGroup = groups.get(rate) ?? {
        coeffs: [],
        lower: 0,
        upper: 0,
        current: 0,
      };
      const sign = a.p > 0n ? 1 : -1;
      group.coeffs.push([x, sign]);
      const { value, limit } = values[j];
      group.current += sign * value;
      if (sign > 0) group.upper += limit;
      else group.lower -= limit;
      groups.set(rate, group);
    }
    const key = `${i}:${[...groups.values()].map((g) => g.current).join(',')}`;
    if (seen.has(key)) return 'error';
    seen.add(key);
    const choices: Variable[] = [];
    for (const { coeffs, current, lower, upper } of groups.values()) {
      if (current === upper) continue;
      const y = model.addVar({ type: 'int', lb: 0, ub: 1 });
      choices.push(y);
      model.addConstr({
        lb: lower,
        coeffs: [...coeffs, [y, lower - current - 1]],
      });
    }
    if (!choices.length) return 'infeasible';
    model.addConstr({ lb: 1, coeffs: choices.map((y) => [y, 1]) });
    return 'retry';
  }
  // Rejected for a reason other than material balance.
  return 'error';
}

function assignTrucks(plan: Plan, lanes: Lane[]): void {
  const free = plan.fleet.map((capacity, i) => ({ capacity, truck: i + 1 }));
  for (const lane of lanes) {
    let remaining = integer(lane.slots);
    const loads = lane.trucks.flatMap(({ capacity, count }) =>
      Array.from({ length: integer(count) }, () => capacity),
    );
    for (const [index, capacity] of loads.entries()) {
      const i = free.findIndex((t) => t.capacity === capacity);
      if (i < 0) throw new Error('Truck unavailable');
      const [vehicle] = free.splice(i, 1);
      // Leave at least one slot for each subsequent truck on this lane.
      const slots = Math.min(capacity, remaining - (loads.length - index - 1));
      if (slots < 1) throw new Error('Empty truck');
      remaining -= slots;
      plan.routes.push({ ...lane.route, truck: vehicle.truck, slots });
    }
    if (remaining) throw new Error('Unallocated cargo');
  }
  plan.routes.sort((a, b) => a.truck - b.truck);
}

/** Recompute from actual integer machines and trucks, independent of GLPK's tolerances. */
function verified(data: Region, plan: Plan): boolean {
  const recipes = formulas(data, plan);
  const research = researchMultiplier(data, plan);
  for (const { id } of data.sites) {
    const district = plan.sites[id];
    const used = { ...district.reserved };
    const facilities: Record<string, number> = { ...district.emptyHosts };
    const net: Record<string, Rational> = {};
    for (const { id: item } of data.items) {
      net[item] = modelDecimal(district.supply[item] ?? 0).sub(
        target(data, district, item),
      );
    }
    for (const f of recipes) {
      const count = district.machines[f.item] ?? 0;
      if (!count) continue;
      used[f.role] += count * f.jobs;
      facilities[f.machine] = (facilities[f.machine] ?? 0) + count;
      const rounds = cycles(f, district, research).mul(rational(count));
      const output = limitedOutput(
        district,
        f.item,
        rounds.mul(rational(f.quantity)),
      );
      net[f.item] = net[f.item].add(output);
      for (const [input, quantity] of Object.entries(f.inputs)) {
        net[input] = net[input].sub(rounds.mul(rational(quantity)));
      }
    }
    if (roles.some((role) => used[role] > district.population[role]))
      return false;
    for (const [machine, limit] of Object.entries(
      district.facilityLimits ?? {},
    ))
      if ((facilities[machine] ?? 0) > limit) return false;
    for (const machine of data.machines) {
      const annexes = data.machines
        .filter((other) => other.adjacent === machine.id)
        .reduce((sum, other) => sum + (facilities[other.id] ?? 0), 0);
      if (annexes > 2 * (facilities[machine.id] ?? 0)) return false;
    }
    for (const r of plan.routes) {
      const amount = rational(60 * r.slots * data.trade.slotSize, r.seconds);
      if (r.from === id) net[r.item] = net[r.item].sub(amount);
      if (r.to === id) net[r.item] = net[r.item].add(amount);
    }
    if (Object.values(net).some((n) => n.p < 0n)) return false;
  }
  return true;
}

function solve(
  data: Region,
  input: Plan,
  autoRoutes: boolean,
  deadline: number,
): OptimizationResult {
  if (deadline <= performance.now()) return { status: 'timeout' };
  const model = new Model({ sense: 'min' });
  try {
    const base = autoRoutes ? { ...input, routes: [] } : input;
    const machines = production(model, data, base);
    const lanes = autoRoutes ? transport(model, data, base) : [];
    const rows = balances(model, data, base, machines, lanes);
    if (lanes.length) strengthenDispatch(model, data, base, machines, lanes);
    const seen = new Set<string>();
    for (;;) {
      const limitTime = Math.floor(deadline - performance.now());
      if (limitTime < 1) return { status: 'timeout' };
      const code = model.intopt({
        msgLevel: 'off',
        presolve: true,
        tolInt: 1e-9,
        tolObj: 1e-9,
        limitTime,
        cutsMIR: true,
      });
      const status = model.statusMIP;
      if (
        code === 'time_limit' &&
        status !== 'feasible' &&
        status !== 'optimal'
      )
        return { status: 'timeout' };
      if (
        code === 'no_primal_feasible' ||
        (code === 'ok' && status === 'no_feasible')
      )
        return { status: 'infeasible' };
      if (
        (code !== 'ok' && code !== 'time_limit') ||
        (status !== 'feasible' && status !== 'optimal')
      )
        return { status: 'error' };

      const plan = structuredClone(base);
      for (const district of Object.values(plan.sites)) {
        district.machines = {};
        district.vacancies = {};
        delete district.idle;
      }
      for (const { site, formula, count } of machines) {
        const n = integer(count);
        if (n) plan.sites[site].machines[formula.item] = n;
      }
      assignTrucks(plan, lanes);
      if (verified(data, plan))
        return { status: code === 'ok' ? status : 'feasible', plan };
      const action = separateDeficit(model, rows, seen);
      if (action !== 'retry') return { status: action };
    }
  } catch {
    return { status: 'error' };
  } finally {
    releaseGlpkModel(model);
  }
}

/** Find a fully staffed plan within local limits without consuming stocks. */
export function optimize(
  data: Region,
  input: Plan,
  autoRoutes: boolean,
  timeMs = 3000,
): OptimizationResult {
  const start = performance.now();
  const deadline = start + timeMs;
  if (!autoRoutes || !input.fleet.length)
    return solve(data, input, false, deadline);

  // A fixed dispatch is cheap to check and gives us a verified fallback
  // if the full search runs out of time. Use the same travel time as in
  // the automatic model, even if the player edited a truck's duration.
  const fixed = {
    ...input,
    routes: input.routes.map((r) => ({ ...r, seconds: data.trade.seconds })),
  };
  const fallback = solve(data, fixed, false, start + Math.min(timeMs / 5, 100));
  const result = solve(data, input, true, deadline);
  if (
    fallback.plan &&
    (!result.plan ||
      planSize(data, fallback.plan).score < planSize(data, result.plan).score)
  )
    return { status: 'feasible', plan: fallback.plan };
  return result;
}
