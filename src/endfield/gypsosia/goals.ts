import {
  type Counts,
  type District,
  type Formula,
  type Home,
  type Plan,
  type Region,
  type Role,
} from './model';
import { researchPeople, researchPercent } from './research';
import { validResourceLimit } from './validate';

export interface Goal {
  item: string;
  /** Empty for a region-wide goal. */
  site: string;
  /** Goods/minute, components/hour, people or fully occupied homes. */
  amount: number;
}

export interface Goals {
  targets: Goal[];
  /** Already established settlements. A closed site contributes nothing. */
  sites: string[];
  /** Switching off keeps the saved limits for later use. */
  useResourceLimits?: boolean;
  /** Local harvest per minute, keyed by settlement then raw material. */
  resourceLimits?: Record<string, Counts>;
  /** Shared harvesting facilities, keyed by settlement then machine. */
  facilityLimits?: Record<string, Counts>;
  researchLevel: number;
  trucks: number;
  capacity: number;
  /** The one-good tutorial home and the later three-good home are alternatives. */
  housing: 'lodge' | 'starter';
  annexYield: 1 | 2;
}

export const peopleKeys = ['population', 'echoling', 'songseeker'] as const;
export const homeKeys = ['echolingHomes', 'songseekerHomes'] as const;
export const freeKeys = ['freeEcholing', 'freeSongseeker'] as const;
export const inhabitants = ['echoling', 'songseeker'] as const;
export const acrossRegion = ['component', 'dust'];
export function isPeople(item: string): boolean {
  return peopleKeys.some((key) => key === item);
}

export function isHomeGoal(item: string): boolean {
  return homeKeys.some((key) => key === item);
}

export function isFreeGoal(item: string): boolean {
  return freeKeys.some((key) => key === item);
}

export function isSettlementGoal(item: string): boolean {
  return isPeople(item) || isHomeGoal(item) || isFreeGoal(item);
}

export function goalRole(item: string): Role | undefined {
  return inhabitants.find(
    (role, i) => item === role || item === homeKeys[i] || item === freeKeys[i],
  );
}

export function plannedHome(data: Region, g: Goals, role: Role): Home {
  const id = role === 'echoling' ? g.housing : 'wanderer';
  const home = data.housing.levels.find((h) => h.id === id);
  if (!home) throw new Error('Missing housing level');
  return home;
}

export function initialGoals(data: Region): Goals {
  return {
    targets: [{ item: 'component', amount: 45, site: '' }],
    sites: data.sites.map(({ id }) => id),
    researchLevel: data.research.channels.length,
    trucks: data.trade.truckLimit,
    capacity: Math.max(...data.trade.capacities),
    housing: 'lodge',
    annexYield: 2,
  };
}

export function goalLimit(item: string): number {
  if (isHomeGoal(item)) return 5997;
  return isSettlementGoal(item) ? 59994 : 1e6;
}

export function validAmount(item: string, n: number): boolean {
  if (!Number.isFinite(n) || n <= 0 || n > goalLimit(item)) return false;
  return isSettlementGoal(item)
    ? Number.isInteger(n)
    : Math.round(n * 1000) / 1000 === n;
}

const limitKeys = ['resourceLimits', 'facilityLimits'] as const;
export type ActiveLimits = Pick<District, (typeof limitKeys)[number]>;

/** Number of configured fields on open sites, including explicit zeroes. */
export function limitCount(g: Goals): number {
  return g.sites.reduce(
    (sum, site) =>
      sum +
      Object.keys(g.resourceLimits?.[site] ?? {}).length +
      Object.keys(g.facilityLimits?.[site] ?? {}).length,
    0,
  );
}

export function activeLimits(goals: Goals, site: string): ActiveLimits {
  const limits: ActiveLimits = {};
  if (goals.useResourceLimits === false || !goals.sites.includes(site))
    return limits;
  for (const key of limitKeys) {
    const entries = goals[key]?.[site];
    if (entries && Object.keys(entries).length) limits[key] = { ...entries };
  }
  return limits;
}

function plain(
  value: unknown,
  keys?: string[],
  optional: readonly string[] = [],
): value is object {
  return (
    value != null &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype &&
    (!keys ||
      (keys.every((k) => Object.hasOwn(value, k)) &&
        Object.keys(value).every(
          (k) => keys.includes(k) || optional.includes(k),
        )))
  );
}

function validLimits(data: Region, g: Goals): boolean {
  if (
    Object.hasOwn(g, 'useResourceLimits') &&
    typeof g.useResourceLimits !== 'boolean'
  )
    return false;
  for (const key of limitKeys) {
    if (!Object.hasOwn(g, key)) continue;
    const bySite = g[key];
    if (!plain(bySite)) return false;
    for (const [id, entries] of Object.entries(bySite)) {
      const site = data.sites.find((s) => s.id === id);
      if (!site || !plain(entries)) return false;
      for (const [name, n] of Object.entries(entries)) {
        if (key === 'resourceLimits') {
          if (!site.resources.includes(name) || !validResourceLimit(n))
            return false;
        } else if (
          !Number.isInteger(n) ||
          n < 0 ||
          n > 9999 ||
          !data.recipes.some(
            (f) =>
              !f.research &&
              f.machine === name &&
              site.resources.includes(f.item),
          )
        )
          return false;
      }
    }
  }
  return true;
}

/** A shared goal list never provides recipes, derived machinery or URLs. */
export function validGoals(data: Region, value: unknown): value is Goals {
  if (
    !plain(
      value,
      [
        'targets',
        'sites',
        'researchLevel',
        'trucks',
        'capacity',
        'housing',
        'annexYield',
      ],
      [...limitKeys, 'useResourceLimits'],
    )
  )
    return false;
  const g = value as Goals;
  const ids = data.sites.map(({ id }) => id);
  const items = data.items.filter((i) => i.freight).map((i) => i.id);
  return (
    Array.isArray(g.sites) &&
    g.sites.length > 0 &&
    g.sites.length <= ids.length &&
    new Set(g.sites).size === g.sites.length &&
    g.sites.every((id) => ids.includes(id)) &&
    validLimits(data, g) &&
    Number.isInteger(g.researchLevel) &&
    g.researchLevel >= 1 &&
    g.researchLevel <= data.research.channels.length &&
    Number.isInteger(g.trucks) &&
    g.trucks >= 0 &&
    g.trucks <= data.trade.truckLimit &&
    data.trade.capacities.includes(g.capacity) &&
    (g.housing === 'lodge' || g.housing === 'starter') &&
    (g.annexYield === 1 || g.annexYield === 2) &&
    Array.isArray(g.targets) &&
    g.targets.length <= 64 &&
    g.targets.every(
      (t) =>
        plain(t, ['amount', 'item', 'site']) &&
        validAmount(t.item, t.amount) &&
        (acrossRegion.includes(t.item)
          ? t.site === ''
          : (isSettlementGoal(t.item) || items.includes(t.item)) &&
            (t.site === '' || g.sites.includes(t.site))),
    )
  );
}

// The planner uses the same tentative starter allowance as the three-site
// reconstruction. This is independent of the confirmed per-house income.
export const baseEcholings = 15;

export function labRate(data: Region, people: number, level: number): number {
  const f = data.recipes.find((r) => r.research);
  if (!f) throw new Error('Missing research recipe');
  return (
    Math.round(
      (36000 * f.quantity * researchPercent(data, people, level)) / f.seconds,
    ) / 1000
  );
}

/** The manual ledger accepts thousandths per minute. Preserve a nonzero
 * hourly order, but never ask the manual solver for more than the working lab.
 * Each person adds at least 75 thousandths/h, larger than the rounding gap. */
export function manualLabTarget(gear: number, actualPerHour: number): number {
  return (
    Math.min(
      Math.ceil(gear / 60),
      Math.floor(Math.round(actualPerHour * 1000) / 60),
    ) / 1000
  );
}

export interface Requirements {
  /** Integer thousandths. Local and additional regional deliveries are additive. */
  goods: Record<string, Counts>;
  /** Residents, free staff and fully occupied homes count locally and regionally. */
  people: Record<string, Counts>;
  dust: number;
  gear: number;
  researchers: number | undefined;
}
export function requirements(data: Region, g: Goals): Requirements {
  const row = (): Record<string, Counts> =>
    Object.fromEntries(['', ...g.sites].map((id) => [id, {}]));
  const goods = row(),
    people = row();
  let dust = 0,
    gear = 0;
  for (const { site, item, amount } of g.targets) {
    const n = Math.round(amount * 1000);
    if (item === 'dust') dust += n;
    else if (item === 'component') gear += n;
    else if (isSettlementGoal(item))
      people[site][item] = (people[site][item] ?? 0) + amount;
    else goods[site][item] = (goods[site][item] ?? 0) + n;
  }
  const researchers = researchPeople(data, gear / 1000, g.researchLevel);
  if (researchers !== undefined)
    people['']['population'] = Math.max(
      people['']['population'] ?? 0,
      researchers,
    );
  return { goods, people, dust, gear, researchers };
}

export function goalRecipes(data: Region, g: Goals): Formula[] {
  return data.recipes
    .filter((f) => !f.research)
    .map((f) =>
      f.item === 'wine' || f.item === 'inlaid'
        ? { ...f, quantity: g.annexYield }
        : f,
    );
}

/** Generate only from requested targets. No stock, reservations, preconfigured
 * trucks or outside supplies from the video examples are implicit inputs. */
export function goalBase(data: Region, g: Goals): Plan {
  const plan: Plan = {
    sites: {},
    researchLevel: g.researchLevel,
    routes: [],
    fleet: [],
    changes: {},
    treasury: {
      balance: 0,
      threshold: 0,
      price: data.shop.discounted,
      purchase: 0,
    },
  };
  for (const { id } of data.sites) {
    plan.sites[id] = {
      ...activeLimits(g, id),
      population: {
        echoling: g.sites.includes(id) ? baseEcholings : 0,
        songseeker: 0,
      },
      reserved: { echoling: 0, songseeker: 0 },
      machines: {},
      demand: {},
      supply: {},
      stock: {},
      vacancies: {},
      homes: {},
      emptyHosts: {},
    };
  }
  for (const { item, quantity, seconds, jobs, role, inputs } of goalRecipes(
    data,
    g,
  )) {
    if (quantity !== data.recipes.find((f) => f.item === item)?.quantity)
      plan.changes[item] = {
        quantity,
        seconds,
        jobs,
        role,
        inputs: { ...inputs },
      };
  }
  if (g.targets.some((t) => t.item === 'component')) {
    const first = g.sites.includes('pillars') ? 'pillars' : g.sites[0];
    plan.sites[first].machines['component'] = 1;
  }
  return plan;
}

export function countResidents(
  plan: Plan,
  sites: string[],
  role?: Role,
): number {
  return sites.reduce((n, id) => {
    const p = plan.sites[id].population;
    return n + (role ? p[role] : p.echoling + p.songseeker);
  }, 0);
}

/** The starting population contributes to research but earns no dust. */
export function earningResidents(
  data: Region,
  plan: Plan,
  sites: string[],
): number {
  return sites.reduce((n, id) => {
    const p = plan.sites[id].population;
    return n + Math.max(0, p.echoling - data.income.exempt) + p.songseeker;
  }, 0);
}
