import assert from 'node:assert/strict';
import test from 'node:test';
import { TerrariumEngine } from '../src/simulation/engine';
import {
  depositSeed,
  germinationSuitability,
  sampleDispersalOffset,
  seedMass,
  seedProductionRate,
  updateSeedBank,
} from '../src/simulation/seedbank';
import { TRAIT_KEYS, TRAIT_RANGES, centreTraits, inheritTraits, randomTraits } from '../src/simulation/traits';
import { SeededRng } from '../src/simulation/rng';
import { commitDir } from '../src/simulation/fauna';
import { levelSurfaceWater } from '../src/simulation/soil';
import { SNAPSHOT_VERSION } from '../src/simulation/snapshot';

test('seed production pays carbon/N/P from the parent through the ledger', () => {
  const engine = new TerrariumEngine('basin', 'seed-cost');
  const oak = engine.plants.find((p) => p.species === 'oak');
  assert.ok(oak);
  engine.plants = [oak];
  engine.seedBankCount.fill(0);
  oak.maturity = 0.95;
  oak.health = 1;
  oak.interceptedLight = 1;
  oak.biomass = 30;
  oak.nitrogenStore = 2;
  oak.phosphorusStore = 1;
  oak.seedAccumulator = 3;
  engine.simTime = 112; // Autumn: oak seed season
  const biomassBefore = oak.biomass;
  const nitrogenBefore = oak.nitrogenStore + oak.nitrogenBuffer;
  updateSeedBank(engine, 2);
  const produced = engine.seedStats.produced;
  assert.ok(produced >= 1, `oak produced ${produced} seeds`);
  const mass = seedMass('oak', oak.traits.seedSize);
  assert.ok(
    Math.abs(biomassBefore - oak.biomass - produced * mass.carbon) < 1e-6,
    'parent biomass pays the full seed carbon cost',
  );
  assert.ok(
    Math.abs(nitrogenBefore - (oak.nitrogenStore + oak.nitrogenBuffer) - produced * mass.nitrogen) < 1e-6,
    'parent nitrogen pays the seed N cost',
  );
  const fluxes = engine.ledger.fluxes;
  assert.ok((fluxes['carbon.seedProduction'] ?? 0) > 0);
  assert.ok((fluxes['biomass.seedProduction'] ?? 0) > 0);
  assert.ok((fluxes['nitrogen.seedProduction'] ?? 0) > 0);
  assert.ok((fluxes['phosphorus.seedProduction'] ?? 0) > 0);
  assert.ok(engine.computeMetrics().seedBankTotal > 0, 'seeds landed in the bank');
});

test('pollinator dependence gates seed set; wind species ignore it', () => {
  const engine = new TerrariumEngine('basin', 'pollinator-gate');
  const flower = engine.plants.find((p) => p.species === 'wildflower');
  const birch = engine.plants.find((p) => p.species === 'birch');
  assert.ok(flower && birch);
  for (const p of [flower, birch]) {
    p.maturity = 0.95;
    p.health = 1;
    p.interceptedLight = 1;
  }
  engine.simTime = 70; // Summer
  engine.params.pollinatorDensity = 0;
  engine.pollinators = [];
  const flowerStarved = seedProductionRate(engine, flower);
  const birchStarved = seedProductionRate(engine, birch);
  engine.params.pollinatorDensity = 100;
  engine.pollinators = Array.from({ length: 6 }, (_, i) => ({ id: i }) as never);
  const flowerFed = seedProductionRate(engine, flower);
  const birchFed = seedProductionRate(engine, birch);
  assert.ok(flowerFed > flowerStarved * 3, `wildflower seed set ${flowerStarved} -> ${flowerFed}`);
  assert.ok(Math.abs(birchFed - birchStarved) < 1e-9, 'birch is wind-pollinated');
});

test('dispersal kernels: wind bias, gravity narrow, animal long jumps', () => {
  const engine = new TerrariumEngine('empty', 'kernel');
  const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
  engine.params.wind = 100;
  const downwind = Array.from({ length: 400 }, () => sampleDispersalOffset(engine, 'birch'));
  engine.params.wind = -100;
  const upwind = Array.from({ length: 400 }, () => sampleDispersalOffset(engine, 'birch'));
  assert.ok(mean(downwind) > mean(upwind) + 8, `wind bias ${mean(upwind).toFixed(1)} -> ${mean(downwind).toFixed(1)}`);
  const gravity = Array.from({ length: 400 }, () => Math.abs(sampleDispersalOffset(engine, 'agave')));
  const windAbs = downwind.map(Math.abs);
  assert.ok(mean(gravity) < mean(windAbs) * 0.4, 'gravity dispersal stays near the parent');
  const animal = Array.from({ length: 600 }, () => Math.abs(sampleDispersalOffset(engine, 'oak')));
  assert.ok(Math.max(...animal) > 28, 'animal dispersal has occasional long jumps');
});

test('seed bank dormancy blocks germination; decay and predation remove seeds', () => {
  const engine = new TerrariumEngine('barren', 'bank-decay');
  engine.plants = [];
  engine.params.seedDispersal = 0; // no immigration: isolate the deposited cohort
  engine.seedBankCount.fill(0);
  engine.groundLight.fill(1);
  const traits = centreTraits();
  depositSeed(engine, 100, 'grass', 20, traits, 500, 0);
  const before = engine.computeMetrics().seedBankTotal;
  for (let i = 0; i < 10; i++) updateSeedBank(engine, 6);
  const after = engine.computeMetrics();
  assert.equal(after.seedsGerminated, 0, 'dormant seeds do not germinate');
  assert.ok(after.seedBankTotal < before, 'bank decays over time');
  assert.ok(after.seedDecayed > 0);
  assert.ok((engine.ledger.fluxes['carbon.seedDecay'] ?? 0) > 0, 'decay returns carbon to soil');

  // Predation pressure from robins/mammals removes large seeds.
  const prey = new TerrariumEngine('barren', 'bank-predation');
  prey.plants = [];
  prey.params.seedDispersal = 0;
  prey.seedBankCount.fill(0);
  depositSeed(prey, 100, 'oak', 30, traits, 500, 0);
  for (let i = 0; i < 6; i++) prey.spawnRobin(60 + i * 20, 100);
  prey.spawnMammal(120, prey.surfaceAt(120), 'wombat');
  prey.spawnMammal(200, prey.surfaceAt(200), 'quoll');
  for (let i = 0; i < 10; i++) updateSeedBank(prey, 6);
  assert.ok(prey.seedStats.predated > 0, `predated ${prey.seedStats.predated}`);
  assert.ok((prey.ledger.fluxes['carbon.seedPredationRespiration'] ?? 0) > 0);
});

test('germination gates: moisture, light, pH, season', () => {
  const engine = new TerrariumEngine('basin', 'germ-gates');
  const traits = centreTraits();
  const x = 60;
  const ci = engine.cellIndexAt(x, engine.surfaceAt(x) + 1);
  engine.moisture[ci] = 0.75;
  engine.groundLight.fill(1);
  engine.simTime = 20; // Spring
  const wet = germinationSuitability(engine, 'grass', x, traits);
  engine.moisture[ci] = 0.05;
  engine.moisture[engine.cellIndexAt(x, engine.surfaceAt(x) - 1)] = 0.05;
  engine.surfaceWater[engine.colAt(x)] = 0;
  const dry = germinationSuitability(engine, 'grass', x, traits);
  assert.ok(wet > 0.15 && dry === 0, `moisture gate wet=${wet} dry=${dry}`);

  engine.moisture[ci] = 0.75;
  engine.groundLight.fill(0.04);
  const grassShade = germinationSuitability(engine, 'grass', x, traits);
  const fernShade = germinationSuitability(engine, 'fern', x, traits);
  assert.ok(fernShade > grassShade * 2, `shade gate fern=${fernShade} grass=${grassShade}`);

  engine.groundLight.fill(1);
  engine.phField[ci] = 6.6;
  const phOk = germinationSuitability(engine, 'grass', x, traits);
  engine.phField[ci] = 4.0;
  const phBad = germinationSuitability(engine, 'grass', x, traits);
  assert.ok(phOk > phBad * 1.5, `pH gate ok=${phOk} bad=${phBad}`);
  engine.phField[ci] = 6.6;
  engine.simTime = 180; // Winter
  const winter = germinationSuitability(engine, 'grass', x, traits);
  assert.ok(wet > winter * 2, `season gate spring=${wet} winter=${winter}`);
});

test('inheritance and mutation stay within species trait ranges', () => {
  const rng = new SeededRng('inheritance');
  const parent = randomTraits(rng);
  const mate = randomTraits(rng);
  for (let i = 0; i < 500; i++) {
    const child = inheritTraits(rng, parent, i % 2 ? mate : null, 1);
    for (const key of TRAIT_KEYS) {
      const [lo, hi] = TRAIT_RANGES[key];
      assert.ok(child[key] >= lo && child[key] <= hi, `${key} ${child[key]} outside [${lo}, ${hi}]`);
    }
  }
  // Offspring centre near the parental mean (selection can move it).
  const children = Array.from({ length: 400 }, () => inheritTraits(rng, parent, mate, 1));
  for (const key of TRAIT_KEYS) {
    const mean = children.reduce((a, c) => a + c[key], 0) / children.length;
    assert.ok(Math.abs(mean - (parent[key] + mate[key]) / 2) < 0.06, `${key} mean drifted`);
  }
  // Preset populations carry standing trait variation.
  const engine = new TerrariumEngine('basin', 'trait-variance');
  const metrics = engine.computeMetrics();
  assert.ok(metrics.traitVariances.growthRate > 0.001);
  assert.ok(metrics.traitVariances.seedSize > 0.001);
  assert.ok(metrics.seedBankTotal > 100, 'preset starts with a seed bank');
  assert.ok(Object.values(metrics.seedBankBySpecies).filter((c) => c > 0).length >= 8);
});

test('recruitment from the bank and local extinction events', () => {
  const engine = new TerrariumEngine('barren', 'recruit');
  engine.plants = [];
  engine.params.seedDispersal = 0; // no immigration: isolate the deposited cohort
  engine.seedBankCount.fill(0);
  engine.groundLight.fill(1);
  engine.simTime = 20;
  for (let col = 0; col < engine.width; col++) {
    const ci = engine.idx(col, Math.min(engine.height - 1, engine.surfaceY[col] + 1));
    engine.moisture[ci] = 0.8;
    engine.organic[ci] = 0.6;
    engine.nitrogen[ci] = 0.4;
    engine.phosphorus[ci] = 0.2;
    engine.phField[ci] = 6.5;
  }
  for (const x of [40, 90, 140, 190, 240]) {
    depositSeed(engine, x, 'grass', 8, centreTraits(), 0, 0);
  }
  for (let i = 0; i < 30 && engine.seedStats.recruitments === 0; i++) updateSeedBank(engine, 2);
  assert.ok(engine.seedStats.recruitments > 0, 'grass recruited from the bank');
  assert.ok(engine.plants.some((p) => p.species === 'grass'));
  assert.ok(engine.seedStats.recentEvents.some((e) => e.type === 'recruitment'));

  const dying = new TerrariumEngine('basin', 'extinction');
  const flower = dying.plants.find((p) => p.species === 'wildflower');
  assert.ok(flower);
  dying.plants = [flower];
  flower.health = 0.01;
  dying.advanceFixedSteps(240);
  assert.ok(dying.seedStats.extinctions >= 1, 'last wildflower death is a local extinction');
  assert.ok(dying.seedStats.recentEvents.some((e) => e.type === 'extinction'));
});

test('snapshot v5 round-trips bank/traits; v4 migrates by synthesis', () => {
  const engine = new TerrariumEngine('basin', 'snapshot-v5');
  engine.advanceFixedSteps(300);
  const snapshot = engine.serializeSnapshot();
  assert.equal(snapshot.version, 6);
  assert.equal(SNAPSHOT_VERSION, 6);
  assert.ok(snapshot.seedBank && snapshot.seedBank.entries.length > 0);

  const restored = new TerrariumEngine('empty', 'unrelated');
  restored.restoreSnapshot(JSON.stringify(snapshot));
  assert.ok(Math.abs(restored.computeMetrics().seedBankTotal - engine.computeMetrics().seedBankTotal) < 2);
  assert.ok(restored.plants.every((p) => p.traits && Number.isFinite(p.traits.growthRate)));

  // Simulate a v4 snapshot: no seed bank, plants without traits.
  const v4 = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
  v4.version = 4;
  delete v4.seedBank;
  delete v4.drowningStats;
  const entities = v4.entities as Record<string, Array<Record<string, unknown>>>;
  for (const plant of entities.plants) {
    delete plant.traits;
    delete plant.seedAccumulator;
  }
  const migrated = new TerrariumEngine('empty', 'unrelated');
  migrated.restoreSnapshot(JSON.stringify(v4));
  assert.ok(migrated.computeMetrics().seedBankTotal > 50, 'v4 migration synthesises a seed bank');
  assert.ok(migrated.plants.every((p) => p.traits && Number.isFinite(p.traits.seedSize)));
  assert.equal(migrated.serializeSnapshot().version, 6, 'migrated world saves as v6');
  migrated.advanceFixedSteps(240);
  const metrics = migrated.computeMetrics();
  assert.ok(Number.isFinite(metrics.totalBiomass));
  for (const resource of ['water', 'carbon', 'nitrogen', 'phosphorus', 'biomass'] as const) {
    assert.ok(metrics.budgets[resource].closureRelative < 0.01, `${resource} closure after migration`);
  }
});

test('experiment clone is bit-identical including seed bank and traits', () => {
  const engine = new TerrariumEngine('basin', 'clone-bank');
  engine.advanceFixedSteps(300);
  const clone = engine.clone();
  engine.advanceFixedSteps(300);
  clone.advanceFixedSteps(300);
  assert.deepEqual([...clone.seedBankCount], [...engine.seedBankCount]);
  assert.deepEqual([...clone.seedBankTraits], [...engine.seedBankTraits]);
  assert.deepEqual(
    clone.plants.map((p) => p.traits),
    engine.plants.map((p) => p.traits),
  );
  assert.deepEqual(clone.computeMetrics(), engine.computeMetrics());
  for (const name of Object.keys(engine.rng) as Array<keyof typeof engine.rng>) {
    assert.equal(clone.rng[name].getState(), engine.rng[name].getState());
  }
});

test('heading commitment bounds facing reversals under oscillating targets', () => {
  const e = { dir: 1, turnCooldown: 0 };
  let flips = 0;
  let last = e.dir;
  for (let i = 0; i < 1200; i++) {
    // Target alternates every fauna tick (the shoreline ping-pong).
    commitDir(e, i % 2 === 0 ? 1 : -1, 0.05, 0.9);
    if (e.dir !== last) flips++;
    last = e.dir;
  }
  assert.ok(flips <= 70, `flips ${flips} in 60s of oscillating target (was ~1200)`);
});

test('drowning: deep water kills terrestrial, frog survives, shallow escape works', () => {
  const engine = new TerrariumEngine('empty', 'drowning');
  engine.params.rainfall = 0;
  engine.params.evaporation = 0;
  engine.params.sedimentFlux = 0;
  for (let x = 0; x < engine.width; x++) engine.surfaceWater[x] = 12;
  engine.spawnArthropod(160, engine.surfaceAt(160), 'cockroach');
  engine.spawnFrog(120);
  const roach = engine.arthropods[0];
  assert.ok(roach);
  engine.advanceFixedSteps(360); // 6 sim-seconds: panic swim up
  assert.ok(roach.y < engine.surfaceAt(roach.x), 'cockroach swims up toward the surface');
  roach.submergedTime = 29.9; // breath nearly exhausted in deep water
  engine.advanceFixedSteps(240);
  assert.equal(engine.arthropods.length, 0, 'submerged terrestrial drowns');
  assert.ok(engine.drowningStats.total >= 1);
  assert.ok((engine.ledger.fluxes['carbon.carcassReturn'] ?? 0) > 0, 'carcass returns nutrients');
  assert.ok(engine.frogs.length >= 1, 'frog survives deep water');

  const shallow = new TerrariumEngine('empty', 'shallow-escape');
  shallow.params.rainfall = 0;
  shallow.params.evaporation = 0;
  shallow.params.sedimentFlux = 0;
  for (let x = 0; x < shallow.width; x++) shallow.surfaceWater[x] = x < 320 ? 1.4 : 0;
  shallow.spawnSlug(150);
  const slug = shallow.slugs[0];
  assert.ok(slug);
  shallow.advanceFixedSteps(1800); // 30 sim-seconds to reach shore / float out
  assert.ok(shallow.slugs.length >= 1, 'slug escapes shallow water alive');
  assert.equal(shallow.drowningStats.total, 0);
});

test('connected surface water levels to a flat equipotential', () => {
  const engine = new TerrariumEngine('empty', 'levelling');
  for (let x = 0; x < engine.width; x++) {
    engine.surfaceWater[x] = 2 + Math.sin(x / 60) * 1.4 + (x % 37) * 0.02;
  }
  const volumeBefore = [...engine.surfaceWater].reduce((a, b) => a + b, 0);
  levelSurfaceWater(engine);
  const volumeAfter = [...engine.surfaceWater].reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(volumeAfter - volumeBefore) < 0.01, 'levelling conserves volume');
  const surfaces = [...engine.surfaceWater]
    .map((depth, x) => engine.surfaceY[x] * 0.5 - depth)
    .filter((_, x) => engine.surfaceWater[x] > 0.1);
  const variance =
    surfaces.reduce((a, v) => a + (v - surfaces[0]) ** 2, 0) / surfaces.length;
  assert.ok(variance < 1e-6, `pond surface variance ${variance}`);

  const flood = new TerrariumEngine('floodplain', 'flood-flat');
  flood.advanceFixedSteps(24 * 60); // flooded phase
  const sheet = [...flood.surfaceWater]
    .map((depth, x) => flood.surfaceY[x] * 0.5 - depth)
    .filter((_, x) => flood.surfaceWater[x] > 0.5);
  assert.ok(sheet.length > 100);
  const spread = Math.max(...sheet) - Math.min(...sheet);
  assert.ok(spread < 0.05, `floodplain sheet spread ${spread}`);
});

test('reed crown stays anchored in substrate across water levels', () => {
  const engine = new TerrariumEngine('floodplain', 'reed-anchor');
  const reed = engine.plants.find((p) => p.species === 'reed');
  assert.ok(reed);
  const baseY = reed.baseY;
  for (let x = 0; x < engine.width; x++) engine.surfaceWater[x] = 9;
  engine.advanceFixedSteps(300);
  assert.equal(reed.baseY, baseY, 'rising water does not lift the reed');
  const crown = reed.roots[0];
  assert.ok(Math.abs(crown.y - (baseY + 0.12)) < 0.01, 'root crown at substrate');
  for (const node of reed.nodes.filter((n) => n.depth === 1)) {
    assert.equal(node.y, baseY, 'stem nodes start at the crown, not floating');
  }
  assert.ok(
    reed.nodes.some((n) => n.depth >= 1 && n.targetLength >= 14),
    'stem elongates to emerge above deep water',
  );
  for (let x = 0; x < engine.width; x++) engine.surfaceWater[x] = 0.2;
  engine.advanceFixedSteps(300);
  assert.equal(reed.baseY, baseY, 'falling water does not drop the reed');
});

test('disturbance gaps raise germination suitability (9B recruitment substrate)', () => {
  const engine = new TerrariumEngine('basin', 'gap-response');
  const traits = centreTraits();
  const x = 60;
  const ci = engine.cellIndexAt(x, engine.surfaceAt(x) + 1);
  engine.moisture[ci] = 0.75;
  engine.groundLight.fill(0.25); // shaded understory
  engine.simTime = 20;
  engine.gapField.fill(0);
  const closed = germinationSuitability(engine, 'birch', x, traits);
  engine.gapField.fill(1); // fresh canopy gap / disturbance
  const gap = germinationSuitability(engine, 'birch', x, traits);
  assert.ok(gap > closed * 1.3, `gap ${gap} vs closed canopy ${closed}`);
});

test('mutualism counters track animal dispersal and pollinator seed set', () => {
  const engine = new TerrariumEngine('basin', 'mutualism');
  const oak = engine.plants.find((p) => p.species === 'oak');
  const flower = engine.plants.find((p) => p.species === 'wildflower');
  assert.ok(oak && flower);
  engine.plants = [oak, flower];
  for (const plant of engine.plants) {
    plant.maturity = 0.95;
    plant.health = 1;
    plant.interceptedLight = 1;
    plant.biomass = 30;
    plant.nitrogenStore = 2;
    plant.phosphorusStore = 1;
    plant.seedAccumulator = 3;
  }
  engine.simTime = 112; // Autumn: oak seed season
  updateSeedBank(engine, 2);
  assert.ok(engine.seedStats.animalDispersed > 0, 'oak acorns counted as animal-dispersed');
  engine.simTime = 70; // Summer: wildflower seed season
  flower.seedAccumulator = 3;
  updateSeedBank(engine, 2);
  assert.ok(engine.seedStats.pollinatorSeedSet > 0, 'wildflower seed counted as pollinator-set');
  const metrics = engine.computeMetrics();
  assert.equal(metrics.animalDispersed, engine.seedStats.animalDispersed);
  assert.equal(metrics.pollinatorSeedSet, engine.seedStats.pollinatorSeedSet);
});
