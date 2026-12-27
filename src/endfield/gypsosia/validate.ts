import {
  available,
  type FormulaChange,
  hostMachines,
  limitedMachines,
  type Name,
  type Plan,
  type Region,
} from './model';

function check(ok: boolean, field: string): asserts ok {
  if (!ok) throw new Error(`Invalid Gypsosia data: ${field}`);
}

function text(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function integer(n: number, max: number, min = 0): boolean {
  return Number.isInteger(n) && n >= min && n <= max;
}

function record(value: object, field: string, keys?: string[]): void {
  check(
    value != null &&
      typeof value === 'object' &&
      Object.getPrototypeOf(value) === Object.prototype,
    field,
  );
  if (keys)
    check(
      Object.keys(value).length === keys.length &&
        keys.every((k) => Object.hasOwn(value, k)),
      field,
    );
}

function formula(
  f: FormulaChange,
  allowed: string[],
  research: boolean,
  exact = false,
): void {
  check(
    integer(f.seconds, 3600, 1) && integer(f.quantity, 100, 1),
    'recipe rate',
  );
  check(
    integer(f.jobs, 100, research ? 0 : 1) &&
      (f.role === 'echoling' || f.role === 'songseeker'),
    'recipe staff',
  );
  record(f.inputs, 'recipe inputs', exact ? allowed : undefined);
  for (const [id, amount] of Object.entries(f.inputs))
    check(allowed.includes(id) && integer(amount, 100, 1), `ingredient ${id}`);
}

/** Shared plans can change coefficients, never the recipe graph or its metadata. */
export function assertPlan(
  data: Region,
  value: unknown,
): asserts value is Plan {
  const plan = value as Plan;
  record(plan, 'plan', ['sites', 'fleet', 'routes', 'changes', 'treasury']);
  const sites = data.sites.map((s) => s.id);
  const recipes = new Map(data.recipes.map((f) => [f.item, f]));
  record(plan.changes, 'changes');
  for (const [item, change] of Object.entries(plan.changes)) {
    const original = recipes.get(item);
    check(original != null, `recipe ${item}`);
    record(change, item, ['seconds', 'quantity', 'inputs', 'jobs', 'role']);
    formula(change, Object.keys(original.inputs), !!original.research, true);
  }

  record(plan.sites, 'sites', sites);
  for (const site of data.sites) {
    const d = plan.sites[site.id];
    record(d, site.id, [
      'population',
      'reserved',
      'demand',
      'supply',
      'stock',
      'machines',
      'vacancies',
      'researchSpeed',
      ...(Object.hasOwn(d, 'idle') ? ['idle'] : []),
      ...(Object.hasOwn(d, 'homes') ? ['homes'] : []),
      ...(Object.hasOwn(d, 'paused') ? ['paused'] : []),
      ...(Object.hasOwn(d, 'facilityLimits') ? ['facilityLimits'] : []),
      ...(Object.hasOwn(d, 'emptyHosts') ? ['emptyHosts'] : []),
      ...(Object.hasOwn(d, 'plotEfficiency') ? ['plotEfficiency'] : []),
    ]);
    if (Object.hasOwn(d, 'homes')) {
      check(d.homes != null, 'homes');
      record(d.homes, 'homes');
      for (const [id, n] of Object.entries(d.homes))
        check(
          data.housing.levels.some((l) => l.id === id) && integer(n, 9999),
          'homes',
        );
    }
    if (Object.hasOwn(d, 'paused')) {
      check(d.paused != null, 'paused');
      record(d.paused, 'paused');
      for (const [id, goods] of Object.entries(d.paused)) {
        const level = data.housing.levels.find((l) => l.id === id);
        check(level !== undefined, 'paused home');
        record(goods, 'paused goods');
        for (const [item, n] of Object.entries(goods))
          check(
            Object.hasOwn(level.demand, item) && integer(n, d.homes?.[id] ?? 0),
            'paused goods',
          );
      }
    }
    if (Object.hasOwn(d, 'facilityLimits')) {
      check(d.facilityLimits != null, 'facility limits');
      record(d.facilityLimits, 'facility limits');
      const allowed = limitedMachines(data, site);
      for (const [id, n] of Object.entries(d.facilityLimits))
        check(allowed.includes(id) && integer(n, 9999), 'facility limit');
    }
    if (Object.hasOwn(d, 'emptyHosts')) {
      check(d.emptyHosts != null, 'empty facilities');
      record(d.emptyHosts, 'empty facilities');
      const hosts = hostMachines(data);
      for (const [id, n] of Object.entries(d.emptyHosts))
        check(hosts.includes(id) && integer(n, 9999), 'empty facility');
    }
    if (Object.hasOwn(d, 'plotEfficiency')) {
      check(d.plotEfficiency != null, 'plot efficiency');
      record(d.plotEfficiency, 'plot efficiency');
      for (const [id, n] of Object.entries(d.plotEfficiency))
        check(
          site.resources.includes(id) && integer(n, 100, 1),
          'plot efficiency',
        );
    }
    check(data.researchSpeeds.includes(d.researchSpeed), 'research speed');
    for (const people of [d.population, d.reserved]) {
      record(people, 'people', ['echoling', 'songseeker']);
      check(
        Object.values(people).every((n) => integer(n, 9999)),
        'people',
      );
    }
    for (const key of [
      'supply',
      'demand',
      'stock',
      'machines',
      'vacancies',
    ] as const) {
      record(d[key], key);
      for (const [id, n] of Object.entries(d[key])) {
        const f = recipes.get(id);
        check(f != null, `${key} ${id}`);
        if (key === 'supply' || key === 'demand')
          check(n >= 0 && n <= 1e6 && Math.round(n * 1000) / 1000 === n, key);
        else if (key === 'stock') check(integer(n, 1e9), key);
        else if (key === 'machines')
          check(
            integer(n, 9999) && (!n || available(data, site, f)),
            `machine ${site.id}/${id}`,
          );
        else {
          const jobs = plan.changes[id]?.jobs ?? f.jobs;
          check(integer(n, (d.machines[id] ?? 0) * jobs), `vacancies ${id}`);
        }
      }
    }
    if (Object.hasOwn(d, 'idle')) {
      check(d.idle != null, 'idle');
      record(d.idle, 'idle');
      for (const [id, n] of Object.entries(d.idle))
        check(recipes.has(id) && integer(n, d.machines[id] ?? 0), `idle ${id}`);
    }
  }

  check(
    Array.isArray(plan.fleet) && plan.fleet.length <= data.trade.truckLimit,
    'fleet',
  );
  for (const capacity of plan.fleet)
    check(data.trade.capacities.includes(capacity), 'truck capacity');
  check(
    Array.isArray(plan.routes) && plan.routes.length <= plan.fleet.length,
    'routes',
  );
  const used = new Set<number>();
  for (const r of plan.routes) {
    record(r, 'route', ['truck', 'from', 'to', 'item', 'slots', 'seconds']);
    check(
      integer(r.truck, plan.fleet.length, 1) && !used.has(r.truck),
      'truck',
    );
    used.add(r.truck);
    check(
      sites.includes(r.from) && sites.includes(r.to) && r.from !== r.to,
      'route endpoints',
    );
    check(
      data.items.some((i) => i.id === r.item && i.freight),
      'freight',
    );
    check(
      integer(r.slots, plan.fleet[r.truck - 1], 1) &&
        integer(r.seconds, 3600, 1),
      'route load',
    );
  }

  const t = plan.treasury;
  record(t, 'treasury', ['balance', 'threshold', 'price', 'purchase']);
  check(integer(t.balance, 1e12) && integer(t.threshold, 1e12), 'balance');
  check(
    integer(t.price, 1e9, 1) && integer(t.purchase, data.shop.stock),
    'purchase',
  );
}

/** Only the known v1 graph is eligible for repair. First validate the whole
 * legacy plan so malformed quantities and excess vacancies are never clamped. */
export function restorePlan(
  data: Region,
  value: unknown,
  version: unknown,
): Plan {
  try {
    assertPlan(data, value);
    return value;
  } catch (error) {
    if (version !== undefined && version !== '2.0-preview.20261226')
      throw error;
  }
  const oldJobs: Record<string, number> = { harmonium: 3, component: 2 };
  const legacy = data.recipes.map((f) => ({
    ...f,
    jobs: oldJobs[f.item] ?? f.jobs,
    inputs: f.item === 'gold' ? { harmonium: 1 } : f.inputs,
  }));
  assertPlan({ ...data, recipes: legacy }, value);
  const plan = structuredClone(value);
  const gold = plan.changes['gold'];
  if (gold) gold.inputs = { crystal: gold.inputs['harmonium'] };
  for (const f of data.recipes) {
    const id = f.item;
    if (!oldJobs[id] || plan.changes[id]) continue;
    if (
      Object.values(plan.sites).some(
        (d) => (d.machines[id] ?? 0) * f.jobs < (d.vacancies[id] ?? 0),
      )
    ) {
      const { role, seconds, quantity, inputs } = f;
      plan.changes[id] = {
        role,
        seconds,
        quantity,
        inputs: { ...inputs },
        jobs: oldJobs[id],
      };
    }
  }
  assertPlan(data, plan);
  return plan;
}

function named(entries: { id: string; name: Name }[], field: string): string[] {
  check(Array.isArray(entries) && entries.length > 0, field);
  const ids = entries.map(({ id, name }) => {
    check(
      text(id) &&
        /^[a-zA-Z0-9_-]+$/.test(id) &&
        !Object.hasOwn(Object.prototype, id),
      field,
    );
    check(text(name.zh) && text(name.en), id);
    return id;
  });
  check(new Set(ids).size === ids.length, `duplicate ${field}`);
  return ids;
}

export function assertRegion(value: unknown): asserts value is Region {
  const data = value as Region;
  record(data, 'region');
  check(
    data.schemaVersion === 2 &&
      text(data.version) &&
      text(data.name.zh) &&
      text(data.name.en),
    'version',
  );
  const sites = named(data.sites, 'sites');
  check(sites.length === 3, 'sites');
  named(data.items, 'items');
  const machines = named(data.machines, 'machines');
  const icons = [...data.items, ...data.machines, data.housing].map(
    (i) => i.icon,
  );
  check(
    icons.every((n) => integer(n, 31)) && new Set(icons).size === icons.length,
    'icons',
  );
  for (const m of data.machines) {
    if (m.adjacent !== undefined)
      check(
        data.machines.some(
          (host) => host.id === m.adjacent && host.adjacent === undefined,
        ),
        `adjacency ${m.id}`,
      );
    if (m.grid !== undefined)
      check(
        integer(m.grid.width, 1000, 1) &&
          integer(m.grid.depth, 1000, 1) &&
          (m.grid.pitch === undefined ||
            integer(m.grid.pitch, 1000, Math.max(m.grid.width, m.grid.depth))),
        `grid ${m.id}`,
      );
  }

  const products: string[] = [];
  for (const i of data.items) {
    check(
      [
        'raw',
        'intermediate',
        'construction',
        'resident',
        'gear',
        'currency',
        'catalyst',
      ].includes(i.kind),
      i.id,
    );
    check(
      i.freight === !['gear', 'currency', 'catalyst'].includes(i.kind),
      `freight ${i.id}`,
    );
    check(
      i.provisional === undefined || typeof i.provisional === 'boolean',
      i.id,
    );
    if (i.kind !== 'currency' && i.kind !== 'catalyst') products.push(i.id);
  }
  // Stable keys used by the summary, shop, and default recipe inspector.
  for (const [id, kind] of Object.entries({
    dust: 'currency',
    catalyst: 'catalyst',
    component: 'gear',
    salve: 'resident',
  }))
    check(
      data.items.some((i) => i.id === id && i.kind === kind),
      id,
    );
  const raw = data.items.filter((i) => i.kind === 'raw').map((i) => i.id);
  for (const site of data.sites)
    check(
      Array.isArray(site.resources) &&
        site.resources.every((id) => raw.includes(id)) &&
        new Set(site.resources).size === site.resources.length,
      `resources ${site.id}`,
    );
  check(
    raw.every((id) => data.sites.some((s) => s.resources.includes(id))),
    'resource locations',
  );
  check(
    Array.isArray(data.recipes) && data.recipes.length === products.length,
    'recipes',
  );
  record(data.sources, 'sources');
  for (const url of Object.values(data.sources))
    check(
      text(url) && url.startsWith('https://') && URL.canParse(url),
      'source URL',
    );
  const sourced = (ref: string): boolean =>
    text(ref) &&
    /^V\d+ \d+:[0-5]\d(?:\.\d+)?$/.test(ref) &&
    Object.hasOwn(data.sources, ref.split(' ')[0]);
  check(
    Array.isArray(data.references) &&
      data.references.length > 0 &&
      data.references.every(sourced) &&
      new Set(data.references).size === data.references.length,
    'references',
  );
  if (data.readings !== undefined) {
    const residentIds = data.items
      .filter((i) => i.kind === 'resident')
      .map((i) => i.id);
    const times = new Set<string>();
    check(Array.isArray(data.readings), 'readings');
    for (const row of data.readings) {
      check(
        sites.includes(row.site) &&
          sourced(row.source) &&
          !times.has(row.source) &&
          (row.researchSpeed === undefined ||
            (Array.isArray(data.researchSpeeds) &&
              data.researchSpeeds.includes(row.researchSpeed))) &&
          ((row.income === null && row.balance === null) ||
            (text(row.income) && text(row.balance))),
        'reading',
      );
      times.add(row.source);
      const roles = ['echoling', 'songseeker'] as const;
      for (const people of [row.population, row.free, row.shortage])
        record(people, 'observed residents', [...roles]);
      for (const role of roles) {
        const population = row.population[role];
        const free = row.free[role];
        const shortage = row.shortage[role];
        if (
          role === 'songseeker' &&
          population === null &&
          free === null &&
          shortage === null
        )
          continue;
        check(
          population !== null &&
            free !== null &&
            shortage !== null &&
            integer(population, 9999) &&
            integer(free, population) &&
            integer(shortage, 9999) &&
            free * shortage === 0,
          'observed labor',
        );
      }
      if (row.products !== undefined) {
        const { net, triangles, partial } = row.products;
        check(
          partial === undefined || Object.is(partial, true),
          'partial reading',
        );
        record(net, 'observed goods', partial ? undefined : residentIds);
        const visible = Object.keys(net);
        check(
          !partial ||
            (visible.length > 0 &&
              visible.length < residentIds.length &&
              visible.every((id) => residentIds.includes(id))),
          'visible goods',
        );
        check(
          Object.values(net).every((n) => integer(n, 1e6, -1e6)) &&
            Array.isArray(triangles) &&
            triangles.every((id) => visible.includes(id)) &&
            new Set(triangles).size === triangles.length,
          'observed markers',
        );
      }
    }
  }
  check(sourced(data.shop.source), 'shop source');
  for (const m of data.machines) {
    if (m.grid) check(sourced(m.grid.source), 'grid source');
    const tiles = m.grid?.terrain;
    if (tiles !== undefined)
      check(
        integer(tiles.count, 1000, 1) &&
          integer(tiles.width, 1000, 1) &&
          integer(tiles.depth, 1000, 1) &&
          sourced(tiles.source),
        'terrain',
      );
  }
  check(Array.isArray(data.observations), 'observations');
  for (const obs of data.observations)
    check(
      products.includes(obs.item) &&
        sourced(obs.source) &&
        text(obs.text.zh) &&
        text(obs.text.en),
      'item evidence',
    );
  const { name, levels } = data.housing;
  check(
    text(name.zh) &&
      text(name.en) &&
      Array.isArray(levels) &&
      levels.length > 0,
    'housing',
  );
  named(levels, 'home types');
  for (const level of levels) {
    check(
      integer(level.cap, 9999, 1) && sourced(level.source),
      'housing level',
    );
    record(level.demand, 'housing demand');
    check(
      (level.role === 'echoling' || level.role === 'songseeker') &&
        integer(level.step, level.cap, 1) &&
        level.step * Object.keys(level.demand).length === level.cap &&
        Array.isArray(level.estimates) &&
        level.estimates.every((id) => Object.hasOwn(level.demand, id)) &&
        new Set(level.estimates).size === level.estimates.length,
      'housing steps',
    );
    for (const [id, n] of Object.entries(level.demand))
      check(
        data.items.some((i) => i.id === id && i.kind === 'resident') &&
          n > 0 &&
          n <= 1e6 &&
          Math.round(n * 1000) / 1000 === n,
        `housing demand ${id}`,
      );
  }
  const resolved = new Set<string>();
  for (const f of data.recipes) {
    check(
      products.includes(f.item) && machines.includes(f.machine),
      `recipe ${f.item}`,
    );
    formula(f, products, !!f.research);
    check(
      !Object.hasOwn(f.inputs, 'component'),
      'research cannot feed production',
    );
    if (f.research)
      check(
        !hostMachines(data).includes(f.machine) &&
          !data.machines.find((m) => m.id === f.machine)?.adjacent,
        'standalone research',
      );
    check(
      (f.research === true) === (f.item === 'component') &&
        (f.research === undefined || typeof f.research === 'boolean'),
      f.item,
    );
    check(
      (Object.keys(f.inputs).length === 0) ===
        (raw.includes(f.item) || f.item === 'component'),
      'recipe graph',
    );
    check(
      sourced(f.source) &&
        Array.isArray(f.estimates) &&
        f.estimates.every((key) =>
          [
            'seconds',
            'quantity',
            'jobs',
            'role',
            'machine',
            'inputs',
            'adjacent',
          ].includes(key),
        ) &&
        new Set(f.estimates).size === f.estimates.length,
      `source ${f.item}`,
    );
  }
  // Every output must be unique and ultimately reachable without circular inputs.
  while (resolved.size < products.length) {
    const before = resolved.size;
    for (const f of data.recipes)
      if (Object.keys(f.inputs).every((id) => resolved.has(id)))
        resolved.add(f.item);
    check(resolved.size > before, 'duplicate or cyclic recipes');
  }

  for (const site of data.sites) {
    if (site.plots === undefined) continue;
    check(Array.isArray(site.plots), 'plots');
    for (const plot of site.plots) {
      record(plot.counts, 'plot facilities');
      const crops = data.recipes.filter(
        (f) => f.machine === plot.machine && site.resources.includes(f.item),
      );
      check(
        crops.length > 0 &&
          sourced(plot.source) &&
          integer(plot.area, 1e6, 1) &&
          integer(plot.used, plot.area) &&
          integer(plot.limit, 9999, 1) &&
          Object.entries(plot.counts).every(
            ([id, n]) =>
              crops.some((f) => f.item === id) && integer(n, plot.limit),
          ) &&
          Object.values(plot.counts).reduce((a, b) => a + b, 0) <= plot.limit,
        'plot',
      );
    }
  }
  check(
    Array.isArray(data.researchCycles) &&
      data.researchCycles.some(
        (c) => c.seconds === data.recipes.find((f) => f.research)?.seconds,
      ) &&
      data.researchCycles.every(
        (c) => sourced(c.source) && integer(c.seconds, 3600, 1),
      ) &&
      new Set(data.researchCycles.map((c) => c.seconds)).size ===
        data.researchCycles.length,
    'research cycles',
  );
  const { trade, income, shop } = data;
  check(
    sourced(trade.source) &&
      Array.isArray(trade.colors) &&
      trade.colors.length <= trade.truckLimit &&
      trade.colors.every((c) =>
        ['green', 'yellow', 'red', 'purple', 'blue'].includes(c),
      ),
    'truck colors',
  );
  check(integer(shop.balance, 1e12), 'shop balance');
  check(
    integer(trade.truckLimit, 8, 1) &&
      integer(trade.seconds, 3600, 1) &&
      integer(trade.slotSize, 1e6, 1),
    'trade',
  );
  for (const options of [trade.capacities, data.researchSpeeds])
    check(
      Array.isArray(options) &&
        options.length > 0 &&
        options.every((n) => integer(n, 1e6, 1)),
      'options',
    );
  check(
    integer(income.exempt, 9999) &&
      [income.echoling, income.songseeker].every(
        (n) => Number.isFinite(n) && n > 0,
      ),
    'income',
  );
  check(
    integer(shop.price, 1e9, 1) && integer(shop.discounted, shop.price, 1),
    'price',
  );
  check(
    integer(shop.stock, 1e6, 1) && integer(shop.batch, shop.stock, 1),
    'shop stock',
  );
  named(data.presets, 'presets');
  for (const p of data.presets) {
    check(
      sites.includes(p.focus) && text(p.note.zh) && text(p.note.en),
      `preset ${p.id}`,
    );
    assertPlan(data, p.plan);
  }
}
