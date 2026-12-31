import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { build } from 'esbuild';
import sharp from 'sharp';

const root = process.cwd();
const json = async (file) => JSON.parse(await readFile(file, 'utf8'));
const data = await json('public/data/aef/data.json');
const hash = await json('public/data/aef/hash.json');
const transfer = await json('public/data/aef/transfer.json');
const ids = (entries) => entries.map((entry) => entry.id);
const entities = ['categories', 'items', 'recipes', 'locations'];

// Bundle the actual application implementation in memory, including its
// dependencies, so this test uses the same hash rules as update-hash.ts.
const built = await build({
  stdin: {
    contents: `
      export { emptyModHash, updateHash } from "./src/utils/hash";
      export { rational } from "./src/rational/rational";
      export { parseMachine } from "./src/data/schema/machine";
      export { parseRecipe } from "./src/data/schema/recipe";
      export { assertRegion } from "./src/endfield/gypsosia/validate";
    `,
    resolveDir: root,
    sourcefile: 'endfield-hash-spec.ts',
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  tsconfig: 'tsconfig.json',
  write: false,
  logLevel: 'silent',
});
const {
  emptyModHash,
  updateHash,
  rational,
  parseMachine,
  parseRecipe,
  assertRegion,
} = await import(
  `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString('base64')}`
);

function assertAmount(value, name, strictlyPositive = false) {
  assert.ok(
    (typeof value === 'number' && Number.isFinite(value)) ||
      (typeof value === 'string' && value.length > 0),
    name,
  );
  const amount = rational(value);
  assert.ok(
    strictlyPositive ? amount.gt(rational.zero) : amount.gte(rational.zero),
    name,
  );
}

test('current dataset has valid entity shapes and unique IDs', () => {
  assert.ok(
    data.version &&
      Object.values(data.version).every((v) => typeof v === 'string'),
  );
  assert.ok(Array.isArray(data.flags));
  for (const key of [...entities, 'icons']) {
    assert.ok(Array.isArray(data[key]), key);
    const values = ids(data[key]);
    assert.ok(
      values.every((id) => typeof id === 'string' && id.length > 0),
      key,
    );
    assert.equal(new Set(values).size, values.length, `${key}: duplicate ID`);
  }
  for (const key of entities)
    for (const entry of data[key])
      assert.ok(
        typeof entry.name === 'string' && entry.name.length > 0,
        `${key}: ${entry.id}`,
      );
  for (const recipe of data.recipes) {
    assertAmount(recipe.time, recipe.id, true);
    for (const field of ['in', 'out']) {
      assert.ok(
        recipe[field] &&
          typeof recipe[field] === 'object' &&
          !Array.isArray(recipe[field]),
        recipe.id,
      );
      for (const value of Object.values(recipe[field]))
        assertAmount(value, recipe.id);
    }
  }
});

test('environment requirements and producer classifications survive publication and parsing', () => {
  const items = new Map(data.items.map((item) => [item.id, item]));
  const recipes = new Map(data.recipes.map((recipe) => [recipe.id, recipe]));
  const environment = data.endfield.environment;
  assert.deepEqual(environment.fieldSize, [5, 5]);
  const gases = new Map(
    environment.runs
      .filter((run) => run.gasEnv != null)
      .map((run) => [run.gasEnv, run]),
  );
  for (const [id, value] of [
    ['gas_copper_enr-gas_inert', 1],
    ['gas_xiranite_enr-gas_inert', 1],
    ['xiranite_powder-carbon_mtl', 1],
    ['activity_copper_poly_gas', 1],
    ['gas_copper_enr2', 3],
  ]) {
    const recipe = recipes.get(id);
    assert.equal(parseRecipe(recipe).gasEnv, value, id);
    const run = gases.get(value);
    assert.ok(items.get(run.machineId)?.machine, id);
    assert.ok(items.has(run.gasItemId), id);
    assert.equal(run.consumptionPerMinute, 6, id);
  }
  assert.equal(recipes.get('xiranite_powder-carbon_enr').gasEnv, undefined);
  const forge = environment.runs.find(
    (run) => run.machineId === 'magic_spawner_2',
  );
  assert.equal(forge.gasItemId, 'gas_xiranite');
  assert.equal(forge.consumptionPerMinute, 6);
  for (const recipe of data.recipes.filter((recipe) =>
    recipe.flags?.includes('formation'),
  )) {
    const formation = environment.formations[recipe.producers[0]];
    assert.ok(formation && formation.projections > 0, recipe.id);
    assert.equal(
      parseMachine(items.get(recipe.producers[0]).machine).endfieldWikiGroup,
      '__virtual',
    );
    assert.deepEqual(
      parseMachine(items.get(recipe.producers[0]).machine).size,
      [1, 1],
      recipe.id,
    );
  }
  assert.equal(environment.formations.formation_magic_heng_2.projections, 4);
  assert.equal(
    parseMachine(items.get('phase_trans_1').machine).endfieldWikiGroup,
    'wiki_group_building_assemble',
  );
  assert.equal(
    parseMachine(items.get('grinder_1').machine).endfieldWikiGroup,
    'wiki_group_building_basic',
  );
  for (const id of ['vaporizer_1', 'magic_spawner_2'])
    assert.equal(items.get(id).machine.type, undefined);
});

test('pipe-dependent production is restricted to Wuling', () => {
  const fluids = new Set(
    data.items
      .filter((item) => item.types?.includes('fluid'))
      .map((item) => item.id),
  );
  const restricted = data.recipes.filter(
    (recipe) =>
      [...Object.keys(recipe.in), ...Object.keys(recipe.out)].some((id) =>
        fluids.has(id),
      ) ||
      recipe.gasEnv != null ||
      recipe.flags?.includes('formation'),
  );
  assert.ok(restricted.some((recipe) => recipe.id === '__miner_water'));
  for (const recipe of restricted) {
    assert.ok(Array.isArray(recipe.locations), recipe.id);
    assert.ok(
      recipe.locations.every((id) => id === 'jinlong'),
      recipe.id,
    );
  }
  for (const item of transfer.items)
    assert.ok(!fluids.has(item.itemId), item.itemId);
});

test('calculation, category, location, and icon references resolve', () => {
  const items = new Map(data.items.map((entry) => [entry.id, entry]));
  const categories = new Set(ids(data.categories));
  const hiddenCategories = new Set([
    'machine',
    'belt-and-pipe',
    '__internal',
    '__domain_transfer',
  ]);
  const locations = new Set(ids(data.locations));
  const icons = new Set(ids(data.icons));
  for (const entry of [
    ...data.categories,
    ...data.items,
    ...data.recipes,
    ...data.locations,
  ]) {
    assert.ok(icons.has(entry.icon ?? entry.id), `icon: ${entry.id}`);
    if (entry.category)
      assert.ok(
        categories.has(entry.category) || hiddenCategories.has(entry.category),
        `category: ${entry.id}`,
      );
    for (const location of [
      ...(entry.locations ?? []),
      ...(entry.machine?.locations ?? []),
    ])
      assert.ok(locations.has(location), `location: ${entry.id} ${location}`);
  }
  for (const recipe of data.recipes) {
    for (const id of [
      ...Object.keys(recipe.in),
      ...Object.keys(recipe.out),
      ...Object.keys(recipe.catalyst ?? {}),
    ])
      assert.ok(items.has(id), `material: ${recipe.id} ${id}`);
    for (const id of recipe.producers ?? [])
      assert.ok(items.get(id)?.machine, `producer: ${recipe.id} ${id}`);
  }
  for (const id of data.defaults.locations ?? [])
    assert.ok(locations.has(id), `default location: ${id}`);
  for (const id of data.defaults.beltRank ?? [])
    assert.ok(items.get(id)?.belt, `default belt: ${id}`);
});

test('atlas decodes and every 64-pixel icon lies within it', async () => {
  const atlas = await readFile('public/data/aef/icons.webp');
  const { info } = await sharp(atlas)
    .raw()
    .toBuffer({ resolveWithObject: true });
  for (const icon of data.icons) {
    assert.match(icon.color, /^#[0-9a-f]{6}$/i, icon.id);
    assert.ok(Number.isInteger(icon.x) && Number.isInteger(icon.y), icon.id);
    assert.ok(
      icon.x >= 0 &&
        icon.y >= 0 &&
        icon.x + 64 <= info.width &&
        icon.y + 64 <= info.height,
      icon.id,
    );
  }
});

test('Gypsosia ships its own validated recipes, vehicle presets and icon atlas', async () => {
  const region = await json('public/data/aef/gypsosia.json');
  assertRegion(region);
  assert.equal(region.items.length, 19);
  assert.equal(region.recipes.length, 17);
  assert.equal(region.items.filter((i) => i.freight).length, 16);
  assert.ok(region.presets.some((p) => p.plan.routes.length === 5));
  const atlas = sharp(await readFile('public/data/aef/gypsosia.webp'));
  const { format, width, height } = await atlas.metadata();
  assert.equal(format, 'webp');
  assert.deepEqual([width, height], [32 * 64, 64]);
  for (const entry of [...region.items, ...region.machines, region.housing]) {
    const pixels = await atlas
      .clone()
      .extract({ left: entry.icon * 64, top: 0, width: 64, height: 64 })
      .flatten()
      .greyscale()
      .raw()
      .toBuffer();
    assert.ok(
      pixels.some((p) => p !== pixels[0]),
      `blank icon: ${entry.name.en}`,
    );
  }
});

test('Gypsosia keeps the seven additional recordings, uncertainties and corrected production chain', async () => {
  const region = await json('public/data/aef/gypsosia.json');
  assert.equal(region.schemaVersion, 3);
  assert.equal(region.version, '2.0-preview.20261231');
  const ids = ['V45', 'V46', 'V47', 'V48', 'V49', 'V50', 'V51'];
  const extra = region.readings.filter((frame) =>
    ids.includes(frame.source.split(' ')[0]),
  );
  assert.equal(extra.length, 42);
  assert.equal(extra.filter((f) => f.researchSpeed).length, 8);
  assert.equal(extra.find((f) => f.source === 'V46 03:42.70').researchSpeed, 2);
  assert.equal(
    extra.find((f) => f.source === 'V46 03:52').researchSpeed,
    undefined,
  );
  assert.equal(extra.find((f) => f.source === 'V49 02:57').researchSpeed, 3);
  assert.deepEqual(
    new Set(extra.map((frame) => frame.source.split(' ')[0])),
    new Set(ids),
  );
  const mine = extra.find((f) => f.source === 'V51 04:17.70');
  assert.equal(mine.shortage.songseeker, 2);
  assert.equal(mine.products.partial, true);
  assert.deepEqual(mine.products.net, { attar: -48, robe: -54, salve: -60 });
  assert.equal(extra.find((f) => f.source === 'V46 03:52').balance, null);
  assert.equal(
    extra.find((f) => f.source === 'V51 07:52.15').population.songseeker,
    null,
  );
  assert.equal(region.sites.flatMap((site) => site.plots ?? []).length, 6);
  const recipe = Object.fromEntries(region.recipes.map((r) => [r.item, r]));
  assert.equal(recipe.harmonium.jobs, 2);
  assert.deepEqual(recipe.crystal.inputs, { harmonium: 1 });
  assert.deepEqual(recipe.gold.inputs, { crystal: 1 });
  assert.deepEqual([recipe.crystal.seconds, recipe.gold.seconds], [5, 10]);
  // The conflicting ten-second reading remains in the historical evidence.
  const historical = region.observations.find(
    (o) => o.item === 'component' && o.source === 'V46 04:13',
  );
  assert.match(historical.text.zh, /10 秒/);
  assert.match(historical.text.en, /10 seconds/);
  assert.deepEqual(region.researchSpeeds, [1, 2, 3]);
  assert.ok(!Object.hasOwn(region, 'researchCycles'));
  assert.equal(recipe.component.jobs, 0);
  assert.deepEqual(
    region.housing.levels.map((h) => [h.cap, h.step]),
    [
      [5, 5],
      [15, 5],
      [20, 4],
    ],
  );
  assert.deepEqual(region.housing.levels.at(-1).estimates, ['wine']);
  assert.deepEqual(
    region.presets.find((p) => p.id === 'partialHome').plan.sites.pillars
      .supply,
    { attar: 6, robe: 6 },
  );
});

test('Gypsosia preserves the V52 housing transition and V53 regional research contract', async () => {
  const region = await json('public/data/aef/gypsosia.json');
  const frames = region.readings.filter((r) => r.source.startsWith('V52 '));
  assert.deepEqual(
    frames.map(({ source, population, free }) => [
      source,
      population.echoling,
      population.songseeker,
      free.echoling,
      free.songseeker,
    ]),
    [
      ['V52 00:30.90', 120, 60, 45, 25],
      ['V52 00:37.00', 105, 75, 30, 40],
      ['V52 00:38.79', 105, 76, 30, 41],
      ['V52 00:57.10', 105, 80, 30, 45],
    ],
  );
  assert.ok(frames.every((r) => r.site === 'pillars'));
  assert.deepEqual(
    frames.slice(0, 3).map((r) => [r.balance, r.income]),
    [
      ['102万', null],
      ['102万', null],
      ['102万', null],
    ],
  );
  const last = frames.at(-1);
  assert.deepEqual(
    [last.balance, last.income, last.researchSpeed],
    ['102万', '1932', 2],
  );
  assert.deepEqual(region.trade.capacities, [4, 6, 8]);
  assert.deepEqual(region.trade.colors.slice(5), ['magenta', 'orange']);
  for (const source of ['V53 42:47.90', 'V53 42:49.50', 'V53 42:51'])
    assert.ok(region.observations.some((n) => n.source === source));
  assert.deepEqual(region.research, {
    channels: [
      { capacity: 20, percent: 5 },
      { capacity: 100, percent: 0.5 },
      { capacity: 200, percent: 0.25 },
    ],
    source: 'V53 53:36',
    populationSource: 'V53 54:24',
  });
  const lab = region.recipes.find((f) => f.research);
  assert.deepEqual(
    [lab.item, lab.machine, lab.quantity, lab.seconds, lab.inputs],
    ['component', 'lab', 1, 120, {}],
  );
  assert.equal(lab.source, 'V53 53:39');
  assert.deepEqual(lab.estimates, ['jobs', 'role']);
  for (const source of [
    'V53 52:38.3',
    region.research.source,
    region.research.populationSource,
    'V53 93:03',
    lab.source,
  ]) {
    assert.ok(region.references.includes(source), source);
    assert.ok(
      region.observations.some((o) => o.source === source),
      source,
    );
  }
  for (const { id, plan } of region.presets) {
    assert.equal(plan.researchLevel, id === 'research' ? 1 : 3, id);
    for (const d of Object.values(plan.sites)) {
      assert.ok(!Object.hasOwn(d, 'researchSpeed'), id);
      assert.equal(d.supply.component ?? 0, 0, id);
    }
    if (['five', 'double', 'settled', 'research'].includes(id))
      assert.deepEqual(
        ['rift', 'pillars', 'citadel'].map(
          (site) => plan.sites[site].machines.component ?? 0,
        ),
        [0, 1, 0],
        id,
      );
  }
});

test('standalone and combined imports validate both packages before writing', async (t) => {
  const parent = path.join(root, '.tmp', 'endfield-imports');
  await mkdir(parent, { recursive: true });
  const fixture = await mkdtemp(path.join(parent, 'aef-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const input = path.join(fixture, 'source');
  const output = path.join(fixture, 'public/data/aef');
  await mkdir(path.join(output, 'i18n'), { recursive: true });
  await mkdir(path.join(input, 'i18n'), { recursive: true });
  const bundle = await build({
    entryPoints: ['scripts/endfield/import-data.ts'],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    external: ['sharp'],
    tsconfig: 'tsconfig.json',
  });
  const entry = path.join(fixture, 'import.mjs');
  await writeFile(entry, bundle.outputFiles[0].contents);
  const run = () =>
    promisify(execFile)(process.execPath, [entry, input], { cwd: fixture });
  const add = (file) =>
    copyFile(path.join(root, 'public/data/aef', file), path.join(input, file));
  const contents = (file) => readFile(path.join(output, file));
  const catalog = 'gypsosia.json';
  const atlas = 'gypsosia.webp';
  await assert.rejects(run, /No Endfield assets/);
  await add(catalog);
  await assert.rejects(run, /gypsosia.webp/);
  await assert.rejects(contents(catalog), { code: 'ENOENT' });
  await add(atlas);
  await run();
  assert.deepEqual(
    await contents(catalog),
    await readFile('public/data/aef/' + catalog),
  );
  assert.deepEqual(
    await contents(atlas),
    await readFile('public/data/aef/' + atlas),
  );
  await assert.rejects(contents('hash.json'), { code: 'ENOENT' });

  const legacy = [
    'data.json',
    'transfer.json',
    'icons.webp',
    'i18n/zh.json',
    'i18n/ja.json',
    'i18n/ru.json',
  ];
  await Promise.all(legacy.map(add));
  await copyFile('public/data/aef/hash.json', path.join(output, 'hash.json'));
  await writeFile(path.join(input, atlas), Buffer.from('corrupt'));
  await assert.rejects(run);
  await assert.rejects(contents('data.json'), { code: 'ENOENT' });
  assert.deepEqual(
    await contents(atlas),
    await readFile('public/data/aef/' + atlas),
  );
  await add(atlas);
  await run();
  for (const file of [...legacy, 'hash.json'])
    assert.deepEqual(
      await contents(file),
      await readFile('public/data/aef/' + file),
      file,
    );

  await rm(path.join(input, catalog));
  await rm(path.join(input, atlas));
  await writeFile(path.join(output, catalog), 'unchanged');
  await run();
  assert.equal((await contents(catalog)).toString(), 'unchanged');
});

test('entity translations reference current entities', async () => {
  for (const file of await readdir('public/data/aef/i18n')) {
    const translation = await json(path.join('public/data/aef/i18n', file));
    for (const [key, names] of Object.entries(translation)) {
      assert.ok(entities.includes(key), `${file}: ${key}`);
      const available = new Set(ids(data[key]));
      for (const [id, name] of Object.entries(names)) {
        assert.ok(available.has(id), `${file}: ${key} ${id}`);
        assert.ok(
          typeof name === 'string' && name.length > 0,
          `${file}: ${id}`,
        );
      }
    }
  }
});

test('native hash covers exactly the current IDs and is idempotent', () => {
  const generated = emptyModHash();
  updateHash(data, generated);
  assert.deepEqual(Object.keys(hash).sort(), Object.keys(generated).sort());
  for (const key of Object.keys(generated)) {
    const entries = hash[key].filter((id) => id !== null);
    assert.equal(new Set(entries).size, entries.length, `${key}: duplicate ID`);
    assert.deepEqual(new Set(entries), new Set(generated[key]), key);
  }
  const copy = structuredClone(hash);
  updateHash(data, copy);
  assert.deepEqual(copy, hash);
});

test('event recipes and outpost and mining data resolve against the shipped catalog', () => {
  const { activities, domains, schemaVersion } = data.endfield;
  assert.equal(schemaVersion, 1);
  const catalog = new Set(ids(data.items));
  for (const [key, event] of Object.entries(activities)) {
    assert.ok(event.openTime < event.closeTime, key);
    assert.equal(event.stageStarts[0], event.openTime, key);
    assert.deepEqual(
      event.stageStarts,
      [...new Set(event.stageStarts)].sort((a, b) => a - b),
      key,
    );
    assert.ok(event.stageStarts.at(-1) < event.closeTime, key);
    const recipes = data.recipes.filter((r) =>
      r.flags?.includes(`activity-${key}`),
    );
    assert.ok(
      recipes.some((r) => r.category === 'activity'),
      key,
    );
    assert.ok(
      recipes.some((r) => r.category === 'settlement'),
      key,
    );
    for (const r of recipes) assert.ok(r.flags.includes('activity'), r.id);
    for (const [recipeId, start] of Object.entries(event.recipeUnlocks)) {
      assert.ok(
        recipes.some((recipe) => recipe.id === recipeId),
        recipeId,
      );
      assert.ok(
        event.stageStarts.includes(start) && start > event.openTime,
        recipeId,
      );
    }
  }
  for (const recipe of data.recipes.filter((r) =>
    r.flags?.includes('activity'),
  )) {
    assert.equal(
      recipe.flags.filter(
        (f) => f.startsWith('activity-') && activities[f.slice(9)],
      ).length,
      1,
      recipe.id,
    );
  }
  assert.deepEqual(
    new Set(domains.map((d) => d.locationId)),
    new Set(ids(data.locations)),
  );
  for (const domain of domains) {
    assert.ok(catalog.has(domain.couponItemId));
    assert.ok(domain.mineSummary.length > 0 && domain.settlements.length > 0);
    for (const [machine, limit] of Object.entries(domain.machineLimits ?? {})) {
      assert.ok(catalog.has(machine));
      assert.ok(Number.isInteger(limit) && limit >= 0);
    }
    for (const mine of domain.mineSummary) {
      assert.ok(catalog.has(mine.itemId));
      assert.ok(mine.outputPerMinute >= 0);
    }
    for (const outpost of domain.settlements) {
      assert.ok(outpost.levels.length > 0);
      assert.deepEqual(
        outpost.levels.map((l) => l.level),
        [...new Set(outpost.levels.map((l) => l.level))].sort((a, b) => a - b),
      );
      for (const level of outpost.levels)
        assert.ok(level.moneyMax >= 0 && level.baseMoneySpeed >= 0);
      for (const event of outpost.activities) {
        const window = activities[event.activityId.replace(/^activity_/, '')];
        for (const phase of event.phases) {
          assert.ok(phase.startTime < phase.endTime && phase.rate > 0);
          assert.ok(
            window.stageStarts.includes(phase.startTime),
            event.activityId,
          );
          assert.ok(
            phase.endTime === window.closeTime ||
              window.stageStarts.includes(phase.endTime),
            event.activityId,
          );
        }
      }
    }
  }
});

test('current array and reactor data retain the actual expected production', async () => {
  assert.equal(data.version['arknights-endfield'], 'v1.7.2');
  assert.equal(
    data.endfield.domains.find((domain) => domain.locationId === 'jinlong')
      .machineLimits.xiranite_oven_1,
    16,
  );
  const recipes = new Map(data.recipes.map((recipe) => [recipe.id, recipe]));
  for (const [formation, output, input, chances] of [
    ['ming', 'copper_ming', 'copper_nugget', [0.2, 0.4, 0.6, 1]],
    ['ming', 'xiranite_ming', 'xiranite_powder', [0.2, 0.4, 0.6, 1]],
    ['hui', 'copper_hui', 'copper_nugget', [0.2, 0.4, 0.6, 1]],
    ['hui', 'xiranite_hui', 'xiranite_powder', [0.2, 0.4, 0.6, 1]],
    ['heng', 'copper_enr_heng', 'copper_nugget', [0.4, 0.8]],
    ['heng', 'xiranite_enr_heng', 'xiranite_powder', [0.4, 0.8]],
  ]) {
    chances.forEach((chance, index) => {
      const id = `formation_magic_${formation}_item_${output}_${index + 1}`;
      const recipe = recipes.get(id);
      assert.ok(recipe, id);
      assert.equal(recipe.time, 10);
      assert.deepEqual(recipe.in, { [input]: 1 });
      assert.equal(recipe.out[output], chance);
      assert.equal(recipe.out[input] ?? 0, Number((1 - chance).toFixed(2)));
      assert.equal(recipe.producers.length, 1);
      const machine = data.items.find(
        (item) => item.id === recipe.producers[0],
      );
      assert.ok(machine?.machine, id);
      assert.deepEqual(recipe.flags, ['formation']);
      assert.deepEqual(recipe.locations, ['jinlong']);
    });
  }
  const reactor = recipes.get('gas_copper_bright_clear');
  assert.equal(reactor.time, 2);
  assert.deepEqual(reactor.in, {
    gas_copper_enr_heng: 1,
    gas_xiranite_enr_heng: 1,
  });
  assert.deepEqual(reactor.out, {
    gas_copper_bright_clear: 1,
    gas_copper_bright_turbid: 1,
  });
  assert.deepEqual(reactor.producers, ['gas_reactor_1']);
  const zh = await json('public/data/aef/i18n/zh.json');
  for (const content of [
    'copper_bright_clear',
    'copper_bright_turbid',
    'copper_enr_heng',
    'xiranite_enr_heng',
  ]) {
    const id = `gasjar_copper_gas_${content}`;
    assert.ok(recipes.has(id));
    assert.equal(zh.items[id], zh.recipes[id]);
    assert.match(zh.items[id], /^赤铜耐压罐\(.+\)$/);
  }
});

test('transfer data is separate and references current items and source locations', () => {
  assert.equal(transfer.schemaVersion, 1);
  const locations = new Set(ids(data.locations));
  const items = new Set(ids(data.items));
  assert.ok(transfer.sources.length > 0 && transfer.items.length > 0);
  for (const source of transfer.sources) {
    assert.ok(locations.has(source.locationId));
    assert.ok(Number.isFinite(source.capacity) && source.capacity > 0);
  }
  for (const item of transfer.items) {
    assert.ok(items.has(item.itemId));
    assert.ok(Number.isFinite(item.value) && item.value > 0);
    assert.ok(item.sourceDomainIds.length > 0);
  }
  assert.ok(
    data.recipes.every((recipe) => recipe.category !== '__domain_transfer'),
  );
});
