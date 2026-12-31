// Offline enumeration of three specific snapshots. No planner or GLPK imports.
// See dispatch-check.md for the reduction and its limits.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const region = JSON.parse(
  readFileSync(
    new URL('../../public/data/aef/gypsosia.json', import.meta.url),
    'utf8',
  ),
);

const cases = {
  five: {
    hash: 'b34cb9eb6660ace4ec0f702e329338957cb945ce35ae7f4334a4a1b027181a44',
    visited: 12673024,
    score: 3215,
    tied: 14,
    jobs: 304,
    slots: 25,
  },
  double: {
    hash: 'ae755ee1ab68473d5c517f5979bcca111823e222e12b2b8e18f89731e08c8fad',
    visited: 12673024,
    score: 3241,
    tied: 8,
    jobs: 307,
    slots: 21,
  },
  settled: {
    hash: '6d90e59bf4243e76bf54886088b0d2617cf0c2b443d61d921952919216e1cf31',
    visited: 21886976,
    score: 3338,
    tied: 27,
    jobs: 317,
    slots: 18,
  },
};
const sites = ['rift', 'pillars', 'citadel'];
const [rift, pillars, citadel] = [0, 1, 2];
const roles = ['echoling', 'songseeker'];
const goods = region.items.filter((i) => i.freight).map((i) => i.id);
const raw = region.items.filter((i) => i.kind === 'raw').map((i) => i.id);
const links = Object.fromEntries(
  region.machines.map((m) => [m.id, m.adjacent]),
);
const size = goods.length;
const column = (site, item) => {
  const i = goods.indexOf(item);
  assert.ok(i >= 0, 'Not freight: ' + item);
  return site * size + i;
};

// Automatic dispatch replaces the hand layout and vehicles' initial routes.
// It keeps reserved jobs, housing, production overrides and the available fleet.
function fingerprint(id, plan) {
  const { sites: districts, routes, treasury, ...settings } = plan;
  const snapshot = {
    id,
    schema: region.schemaVersion,
    sites: region.sites.map(({ id, resources }) => [id, resources]),
    goods: region.items.map(({ id, kind, freight }) => [id, kind, freight]),
    links: Object.entries(links),
    formulas: region.recipes.map(({ source, estimates, ...f }) => f),
    housing: region.housing.levels.map(({ id, role, step, cap, demand }) => [
      id,
      role,
      step,
      cap,
      demand,
    ]),
    trade: [
      region.trade.slotSize,
      region.trade.seconds,
      region.trade.capacities,
      region.trade.truckLimit,
    ],
    channels: region.research.channels,
    settings,
    districts: sites.map((site) => {
      const { machines, stock, vacancies, ...fixed } = districts[site];
      return fixed;
    }),
  };
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

assert.equal(region.schemaVersion, 3);
assert.equal(region.version, '2.0-preview.20261231');
assert.deepEqual(region.research.channels, [
  { capacity: 20, percent: 5 },
  { capacity: 100, percent: 0.5 },
  { capacity: 200, percent: 0.25 },
]);
assert.ok(!Object.hasOwn(region, 'researchCycles'));
assert.deepEqual(
  region.sites.map((s) => s.id),
  sites,
);
assert.deepEqual([region.trade.slotSize, region.trade.seconds], [6, 60]);
assert.deepEqual(region.trade.capacities, [4, 6, 8]);
assert.ok(region.trade.truckLimit >= 5);
assert.equal(new Set(goods).size, 16);
assert.equal(
  new Set(region.machines.map((m) => m.id)).size,
  region.machines.length,
);
assert.equal(goods.length, 16);
assert.deepEqual(
  region.items.filter((i) => !i.freight).map((i) => [i.id, i.kind]),
  [
    ['component', 'gear'],
    ['dust', 'currency'],
    ['catalyst', 'catalyst'],
  ],
);
assert.deepEqual(
  Object.entries(links).filter(([, host]) => host),
  [
    ['weaverSilo', 'weaver'],
    ['processorSilo', 'processor'],
  ],
);
assert.ok(!region.sites[pillars].resources.includes('fruit'));
assert.deepEqual(
  region.sites.filter((s) => s.resources.includes('herb')).map((s) => s.id),
  ['citadel'],
);

function prepare(plan) {
  // The new four-slot option does not change the fleet in these three cases.
  assert.deepEqual([...plan.fleet].sort(), [6, 6, 6, 8, 8]);
  assert.deepEqual(Object.keys(plan.sites).sort(), [...sites].sort());
  const recipes = region.recipes.map((f) => ({
    ...f,
    ...plan.changes[f.item],
  }));
  const ids = recipes.map((f) => f.item);
  assert.deepEqual(ids.sort(), [...goods, 'component'].sort());
  for (const key of Object.keys(plan.changes)) assert.ok(ids.includes(key));
  const lab = recipes.find((f) => f.item === 'component');
  assert.ok(lab.research && lab.jobs === 0 && lab.machine === 'lab');
  assert.deepEqual(lab.inputs, {});
  assert.deepEqual([lab.quantity, lab.seconds], [1, 120]);

  // Each snapshot has enough residents to fill every unlocked channel.
  // No assumption about the ordering of partially filled channels is needed.
  assert.equal(plan.researchLevel, 3);
  const people = Object.values(plan.sites).reduce(
    (n, d) => n + d.population.echoling + d.population.songseeker,
    0,
  );
  assert.equal(people, 535);
  const channels = region.research.channels.slice(0, plan.researchLevel);
  assert.ok(people >= channels.reduce((n, c) => n + c.capacity, 0));
  const percent = channels.reduce((n, c) => n + c.capacity * c.percent, 0);
  assert.equal(percent, 200);
  assert.equal((3600 * lab.quantity * percent) / (lab.seconds * 100), 60);

  // Eliminate only the isolated laboratory. All remaining rates must be
  // integer multiples of the six units per minute carried in one slot.
  const pending = recipes.filter((f) => f !== lab);
  const order = [];
  while (pending.length) {
    const i = pending.findIndex(
      (f) => !pending.some((g) => Object.hasOwn(g.inputs, f.item)),
    );
    assert.ok(i >= 0, 'Cyclic production graph');
    const [f] = pending.splice(i, 1);
    assert.ok(
      !f.research && roles.includes(f.role) && Object.hasOwn(links, f.machine),
    );
    assert.ok(Number.isSafeInteger(f.jobs) && f.jobs > 0);
    assert.equal(raw.includes(f.item), Object.keys(f.inputs).length === 0);
    const rate = (q) => {
      const n = (10 * q) / f.seconds;
      assert.ok(Number.isSafeInteger(n) && n > 0);
      return n;
    };
    const inputs = Object.entries(f.inputs).map(([item, q]) => [item, rate(q)]);
    order.push({ ...f, output: rate(f.quantity), requirements: inputs });
  }

  return sites.map((id, s) => {
    const d = plan.sites[id];
    assert.deepEqual(d.supply, {});
    assert.deepEqual(d.emptyHosts ?? {}, {});
    assert.deepEqual(d.facilityLimits ?? {}, {});
    assert.deepEqual(d.paused ?? {}, {});
    assert.ok(Object.values(d.plotEfficiency ?? {}).every((q) => q === 100));
    assert.ok(!Object.hasOwn(d, 'researchSpeed'));
    const target = { ...d.demand };
    for (const [name, n] of Object.entries(d.homes ?? {})) {
      const level = region.housing.levels.find((l) => l.id === name);
      assert.ok(level && Number.isSafeInteger(n) && n >= 0);
      for (const [item, q] of Object.entries(level.demand))
        target[item] = (target[item] ?? 0) + n * q;
    }
    // With no component target, zero labs meet
    // the steady-state requirement regardless of the initial manual layout.
    assert.equal(target.component ?? 0, 0);
    const demand = new Int32Array(size);
    for (const [item, q] of Object.entries(target)) {
      assert.ok(q >= 0 && Number.isSafeInteger(q));
      if (item === 'component') continue;
      assert.equal(q % 6, 0);
      demand[column(0, item)] = q / 6;
    }
    const list = order.map((f) => {
      const allowed =
        !raw.includes(f.item) || region.sites[s].resources.includes(f.item);
      const capacity = (host) =>
        f.machine === host ? 2 : links[f.machine] === host ? -1 : 0;
      return {
        column: column(s, f.item),
        output: allowed ? f.output : 0,
        inputs: f.requirements.map(([item, q]) => [column(s, item), q]),
        e: f.role === 'echoling' ? f.jobs : 0,
        s: f.role === 'songseeker' ? f.jobs : 0,
        food: capacity('processor'),
        cloth: capacity('weaver'),
      };
    });
    const limits = roles.map((role) => d.population[role] - d.reserved[role]);
    assert.ok(limits.every((n) => Number.isSafeInteger(n) && n >= 0));
    return { list, limits, demand, order };
  });
}

function trips(to, minima) {
  const rows = [];
  for (const [id, min] of Object.entries(minima)) {
    for (let from = 0; from < 3; from++) {
      if (from === to) continue;
      for (let n = min; n <= 8; n++)
        rows.push({ from: column(from, id), to: column(to, id), n });
    }
  }
  return rows;
}

function truckOptions(districts, targets) {
  const { order } = districts[citadel];
  const salve = order.find((f) => f.item === 'salve');
  const wine = order.find((f) => f.item === 'wine');
  assert.deepEqual(salve.inputs, { fruit: salve.quantity });
  assert.equal(targets[column(pillars, 'salve')], 10);
  const herb = Object.fromEntries(wine.requirements).herb;
  const neededHerb = (slots) => Math.ceil(slots / wine.output) * herb;
  const incomingWine = (s) => {
    const slots = targets[column(s, 'wine')];
    assert.ok(slots > 0 && herb > 0);
    // Keep the weaker common cut for the original cases. For two wine per
    // cycle, four slots of herb can supply a five-slot local wine target.
    return trips(s, { wine: slots, herb: Math.min(slots, neededHerb(slots)) });
  };

  // If the Citadel receives nothing, it must serve its own targets and
  // grow at least enough herb to support wine consumption in all three sites.
  const totalWine = districts.reduce(
    (n, d) => n + d.demand[column(0, 'wine')],
    0,
  );
  const need = targets.slice();
  const herbColumn = column(citadel, 'herb');
  let jobs = 0;
  for (const f of districts[citadel].list) {
    assert.ok(f.output > 0);
    if (f.column === herbColumn)
      need[herbColumn] = Math.max(need[herbColumn], neededHerb(totalWine));
    const n = Math.ceil(need[f.column] / f.output);
    jobs += f.e * n;
    for (const [k, q] of f.inputs) need[k] += n * q;
  }
  assert.ok(
    jobs > districts[citadel].limits[0],
    'Fifth truck no longer necessary',
  );

  const fruit = trips(pillars, { fruit: 1, salve: 1 });
  return [
    fruit,
    fruit,
    incomingWine(pillars),
    incomingWine(rift),
    trips(citadel, Object.fromEntries(goods.map((item) => [item, 1]))),
  ];
}

// Reconstruct one witness and recheck every balance in units per minute, using
// the original recipes and matching the largest loads to the largest trucks.
function verify(plan, districts, witness) {
  const { routes, counts } = witness;
  const capacity = [...plan.fleet].sort();
  const loads = routes.map((r) => r.n).sort();
  assert.equal(loads.length, capacity.length);
  assert.ok(
    loads.every((n, i) => Number.isInteger(n) && n >= 1 && n <= capacity[i]),
  );
  const net = districts.flatMap((d) => Array.from(d.demand, (q) => -6 * q));
  for (const { from, to, n } of routes) {
    assert.equal(from % size, to % size);
    assert.notEqual(from, to);
    net[from] -= 6 * n;
    net[to] += 6 * n;
  }

  let jobs = 0;
  for (const [s, d] of districts.entries()) {
    const used = { ...plan.sites[sites[s]].reserved };
    const machines = {};
    for (const f of d.order) {
      const n = counts[column(s, f.item)];
      assert.ok(Number.isInteger(n) && n >= 0 && n <= 9999);
      if (!n) continue;
      if (raw.includes(f.item))
        assert.ok(region.sites[s].resources.includes(f.item));
      used[f.role] += n * f.jobs;
      jobs += n * f.jobs;
      machines[f.machine] = (machines[f.machine] ?? 0) + n;
      net[column(s, f.item)] += (60 * n * f.quantity) / f.seconds;
      for (const [item, q] of Object.entries(f.inputs))
        net[column(s, item)] -= (60 * n * q) / f.seconds;
    }
    for (const role of roles)
      assert.ok(used[role] <= plan.sites[sites[s]].population[role]);
    for (const [annex, host] of Object.entries(links)) {
      if (host) assert.ok((machines[annex] ?? 0) <= 2 * (machines[host] ?? 0));
    }
  }
  assert.ok(net.every((n) => n >= 0));
  const slots = loads.reduce((a, b) => a + b, 0);
  return { jobs, slots, score: jobs * 10 + 30 * loads.length + slots };
}

function enumerate(plan) {
  const districts = prepare(plan);
  const targets = Int32Array.from(
    districts.flatMap((d) => Array.from(d.demand)),
  );
  const options = truckOptions(districts, targets);
  const remaining = targets.slice();
  const routes = [];
  let visited = 0,
    lower = Infinity,
    attained = Infinity,
    tied = 0,
    witness;
  function check(slots) {
    visited++;
    remaining.set(targets);
    let jobs = 0,
      attached = true;
    for (const site of districts) {
      let e = 0,
        s = 0,
        food = 0,
        cloth = 0;
      for (const f of site.list) {
        const need = remaining[f.column];
        if (need <= 0) continue;
        if (!f.output) return;
        const n = Math.ceil(need / f.output);
        if (n > 9999) return;
        e += f.e * n;
        s += f.s * n;
        if (e > site.limits[0] || s > site.limits[1]) return;
        food += n * f.food;
        cloth += n * f.cloth;
        for (const [input, amount] of f.inputs) remaining[input] += n * amount;
      }
      if (food < 0 || cloth < 0) attached = false;
      jobs += e + s;
    }
    // Every feasible solution costs at least the relaxed minimum. Only
    // solutions that also connect every annex may witness the upper bound.
    const cost = jobs * 10 + 150 + slots;
    lower = Math.min(lower, cost);
    if (!attached || cost > attained) return;
    if (cost < attained) {
      attained = cost;
      tied = 0;
      const counts = new Int32Array(targets.length);
      for (const d of districts)
        for (const f of d.list)
          if (remaining[f.column] > 0)
            counts[f.column] = Math.ceil(remaining[f.column] / f.output);
      witness = { routes: [...routes], counts };
    }
    tied++;
  }
  function search(index, slots, large, previous) {
    if (index === 5) {
      check(slots);
      return;
    }
    const rows = options[index];
    // The two shipments of fruit/salve to the Pillars are interchangeable.
    for (let i = index === 1 ? previous : 0; i < rows.length; i++) {
      const { from, to, n } = rows[i];
      if (n > 6 && large === 2) continue;
      if (index === 1 && slots + n < 10) continue;
      routes[index] = rows[i];
      targets[from] += n;
      targets[to] -= n;
      search(index + 1, slots + n, large + Number(n > 6), i);
      targets[from] -= n;
      targets[to] += n;
    }
  }
  search(0, 0, 0, 0);
  assert.ok(witness);
  assert.equal(lower, attained);
  const result = verify(plan, districts, witness);
  assert.equal(result.score, attained);
  const location = (i) => sites[Math.floor(i / size)];
  const example = witness.routes.map(({ from, to, n }) => [
    location(from),
    location(to),
    goods[from % size],
    n,
  ]);
  return {
    visited,
    lower,
    attained,
    tied,
    ...result,
    cost: attained / 10,
    example,
  };
}

const examples = Object.entries(cases).map(([id, expected]) => {
  const matches = region.presets.filter((p) => p.id === id);
  assert.equal(matches.length, 1);
  const { plan } = matches[0];
  assert.equal(
    fingerprint(id, plan),
    expected.hash,
    'Recheck the reduction for ' + id,
  );
  return { id, plan, expected };
});

for (const { id, plan, expected } of examples) {
  const result = enumerate(plan);
  assert.equal(result.visited, expected.visited);
  assert.equal(result.score, expected.score);
  assert.equal(result.tied, expected.tied);
  assert.equal(result.jobs, expected.jobs);
  assert.equal(result.slots, expected.slots);
  console.log(id, result);
}
