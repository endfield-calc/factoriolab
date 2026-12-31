/** Separate from the belt-based dataset. All rates are per minute, times in seconds. */
export interface Name {
  zh: string;
  en: string;
}
export type Role = 'echoling' | 'songseeker';
export type Counts = Record<string, number>;
export type People = Record<Role, number>;
export interface Goods {
  id: string;
  name: Name;
  kind:
    | 'raw'
    | 'intermediate'
    | 'construction'
    | 'resident'
    | 'gear'
    | 'currency'
    | 'catalyst';
  freight: boolean;
  icon: number;
  provisional?: boolean;
}
export interface Facility {
  id: string;
  name: Name;
  icon: number;
  adjacent?: string;
  grid?: {
    width: number;
    depth: number;
    pitch?: number;
    source: string;
    terrain?: { count: number; width: number; depth: number; source: string };
  };
}
export interface Formula {
  item: string;
  machine: string;
  seconds: number;
  quantity: number;
  inputs: Counts;
  role: Role;
  jobs: number;
  research?: boolean;
  source: string;
  estimates: string[];
}
export interface Site {
  id: string;
  name: Name;
  resources: string[];
  plots?: Plot[];
}
export interface Plot {
  machine: string;
  area: number;
  used: number;
  limit: number;
  counts: Counts;
  source: string;
}
export interface Home {
  id: string;
  name: Name;
  role: Role;
  cap: number;
  step: number;
  demand: Counts;
  source: string;
  estimates: string[];
}
export interface District {
  population: People;
  reserved: People;
  /** Manual targets in addition to homes. Empty for housing-only plans. */
  demand: Counts;
  homes?: Counts;
  /** Count of homes at each level that have paused each product. */
  paused?: Record<string, Counts>;
  /** Shared facilities per site, by machine. Omitted means unspecified. */
  facilityLimits?: Counts;
  /** Total local extraction or harvest per minute, by raw item. Omitted means unlimited. */
  resourceLimits?: Counts;
  supply: Counts;
  stock: Counts;
  machines: Counts;
  vacancies: Counts;
  /** Manually stopped machines by product. Staff and connections stay assigned. */
  idle?: Counts;
  /** Extra primary facilities placed with no active recipe, keyed by machine. */
  emptyHosts?: Counts;
  plotEfficiency?: Counts;
}
export interface Route {
  truck: number;
  from: string;
  to: string;
  item: string;
  slots: number;
  seconds: number;
}
export interface FormulaChange {
  seconds: number;
  quantity: number;
  inputs: Counts;
  jobs: number;
  role: Role;
}
export interface Plan {
  sites: Record<string, District>;
  /** Research channels unlocked across all settlements. */
  researchLevel: number;
  /** One entry per truck, in truck number order starting with truck 1. */
  fleet: number[];
  routes: Route[];
  changes: Record<string, FormulaChange>;
  treasury: {
    balance: number;
    threshold: number;
    price: number;
    purchase: number;
  };
}
interface ObservedPeople {
  echoling: number;
  songseeker: number | null;
}

/** A local HUD reading plus the displayed regional currency. Unit suffixes
 * are preserved so rounded K/M figures are never used as exact amounts. */
export interface Reading {
  source: string;
  site: string;
  /** Multiplier visible on the lab in this frame. Missing means unobserved. */
  researchSpeed?: number;
  balance: string | null;
  income: string | null;
  population: ObservedPeople;
  free: ObservedPeople;
  shortage: ObservedPeople;
  products?: { net: Counts; triangles: string[]; partial?: true };
}
export interface Region {
  schemaVersion: 3;
  version: string;
  name: Name;
  sites: Site[];
  items: Goods[];
  machines: Facility[];
  recipes: Formula[];
  housing: {
    name: Name;
    icon: number;
    levels: Home[];
  };
  income: { exempt: number; echoling: number; songseeker: number };
  trade: {
    source: string;
    colors: string[];
    truckLimit: number;
    capacities: number[];
    slotSize: number;
    seconds: number;
  };
  /** Historical HUD readings only. */
  researchSpeeds: number[];
  research: {
    channels: { capacity: number; percent: number }[];
    source: string;
    populationSource: string;
  };
  shop: {
    source: string;
    balance: number;
    price: number;
    discounted: number;
    stock: number;
    batch: number;
  };
  presets: { id: string; name: Name; note: Name; focus: string; plan: Plan }[];
  sources: Record<string, string>;
  references: string[];
  readings?: Reading[];
  observations: { item: string; source: string; text: Name }[];
}

export function activeHomes(d: District, level: Home, item: string): number {
  return (d.homes?.[level.id] ?? 0) - (d.paused?.[level.id]?.[item] ?? 0);
}

/** Combine in thousandths so housing never changes the precision of hand-entered targets. */
export function housingDemand(data: Region, d: District, item: string): number {
  return (
    data.housing.levels.reduce(
      (sum, level) =>
        sum +
        activeHomes(d, level, item) *
          Math.round((level.demand[item] ?? 0) * 1000),
      0,
    ) / 1000
  );
}

/** Potential housing places with all enabled goods supplied. Actual residents
 * and the 15 base Echolings (an income assumption) are kept separate. */
export function housingCapacity(data: Region, d: District): People {
  const result = { echoling: 0, songseeker: 0 };
  for (const level of data.housing.levels) {
    for (const item of Object.keys(level.demand))
      result[level.role] += activeHomes(d, level, item) * level.step;
  }
  return result;
}

export function limitedMachines(data: Region, site: Site): string[] {
  return [
    ...new Set(
      data.recipes
        .filter((f) => f.research || site.resources.includes(f.item))
        .map((f) => f.machine),
    ),
  ];
}

/** Sum only the plots visible in this site's sample. Other machines remain unspecified. */
export function observedLimits(site: Site): Counts {
  const limits: Counts = {};
  for (const { machine, limit } of site.plots ?? [])
    limits[machine] = (limits[machine] ?? 0) + limit;
  return limits;
}

export function formulas(data: Region, plan: Plan): Formula[] {
  return data.recipes.map((f) => {
    const change = plan.changes[f.item];
    // Only staffing remains editable for the observed research recipe.
    if (f.research && change)
      return { ...f, jobs: change.jobs, role: change.role };
    return { ...f, ...change };
  });
}

/** Validated recipes form a DAG, but the display order need not be topological. */
export function productionOrder(recipes: Formula[]): Formula[] {
  const index = Object.fromEntries(recipes.map((f) => [f.item, f]));
  const ordered = new Set<Formula>();
  function visit(f: Formula): void {
    if (ordered.has(f)) return;
    for (const id of Object.keys(f.inputs)) visit(index[id]);
    ordered.add(f);
  }
  recipes.forEach(visit);
  return [...ordered];
}

export function available(data: Region, site: Site, formula: Formula): boolean {
  return (
    data.items.find((i) => i.id === formula.item)?.kind !== 'raw' ||
    site.resources.includes(formula.item)
  );
}

export function hostMachines(data: Region): string[] {
  return [
    ...new Set(data.machines.flatMap((m) => (m.adjacent ? [m.adjacent] : []))),
  ];
}

/** Ignore arithmetic noise, including at unusually high custom rates. */
export function rateTolerance(scale: number): number {
  return 64 * Number.EPSILON * Math.max(1, scale);
}

export function throughput(data: Region, route: Route): number {
  return (route.slots * data.trade.slotSize * 60) / route.seconds;
}

// Tenths of a job. These are planner preferences, not in-game prices.
export const planningWeights = { job: 10, truck: 30, slot: 1 };

export function planSize(
  data: Region,
  plan: Plan,
): { jobs: number; trucks: number; slots: number; score: number } {
  let jobs = 0;
  for (const f of formulas(data, plan)) {
    for (const site of Object.values(plan.sites))
      jobs += (site.machines[f.item] ?? 0) * f.jobs;
  }
  const trucks = plan.routes.length;
  const slots = plan.routes.reduce((total, route) => total + route.slots, 0);
  const score =
    jobs * planningWeights.job +
    trucks * planningWeights.truck +
    slots * planningWeights.slot;
  return { jobs, trucks, slots, score };
}
