import assert from 'node:assert/strict';
import test from 'node:test';
import { TerrariumEngine } from '../src/simulation/engine';
import {
  forceFront,
  igniteFire,
  startAshFall,
  startDisease,
  startMigrationPulse,
} from '../src/simulation/climate';
import { sampleDispersalOffset } from '../src/simulation/seedbank';
import { QUICK_TREATMENTS } from '../src/simulation/experiment';

function maxClosure(engine: TerrariumEngine): number {
  const m = engine.computeMetrics();
  return Math.max(...Object.values(m.budgets).map((b) => b.closureRelative));
}

test('weather fronts are deterministic and move effective conditions coherently', () => {
  const a = new TerrariumEngine('basin', 'fronts-9b');
  const b = new TerrariumEngine('basin', 'fronts-9b');
  a.advanceFixedSteps(60 * 240);
  b.advanceFixedSteps(60 * 240);
  assert.deepEqual(a.climate, b.climate, 'same seed, same front sequence');
  assert.equal(a.computeMetrics().totalBiomass, b.computeMetrics().totalBiomass);

  // Forced fronts move rain/cloud/temp/wind together.
  const storm = new TerrariumEngine('basin', 'front-force');
  forceFront(storm, 'storm', 1, 60);
  assert.ok(storm.effectiveRainfall() > storm.params.rainfall * 2.2, 'storm pours');
  assert.ok(storm.effectiveCloud() > 85, 'storm clouds over');
  assert.ok(Math.abs(storm.effectiveWind()) > 60, 'storm wind bites');
  assert.ok(storm.pollinatorFlightFactor() < 0.35, 'pollinators grounded in storm');

  const drought = new TerrariumEngine('basin', 'front-force');
  forceFront(drought, 'drought', 1, 60);
  assert.ok(drought.effectiveRainfall() < drought.params.rainfall * 0.25, 'drought stops rain');
  assert.ok(drought.effectiveEvapMul() > 1.4, 'drought evaporates');

  const frost = new TerrariumEngine('basin', 'front-force');
  forceFront(frost, 'frost', 1, 60);
  assert.ok(frost.effectiveTemperatureC() < 6, `frost is cold (${frost.effectiveTemperatureC()})`);

  // Variability 0 restores constant slider weather exactly.
  const calm = new TerrariumEngine('basin', 'front-calm');
  calm.params.weatherVariability = 0;
  calm.advanceFixedSteps(60 * 120);
  assert.equal(calm.climate.front, 'calm');
  assert.ok(Math.abs(calm.effectiveRainfall() - calm.params.rainfall) < 1.5);
  assert.ok(Math.abs(calm.effectiveWind() - calm.params.wind) < 1.5);
});

test('wind bites dispersal: seed shadow shifts and widens downwind', () => {
  const meanOffset = (wind: number) => {
    const engine = new TerrariumEngine('basin', 'wind-dispersal');
    engine.params.wind = wind;
    engine.params.weatherVariability = 0;
    forceFront(engine, 'calm', 0, 60);
    let sum = 0;
    let absSum = 0;
    const n = 400;
    for (let i = 0; i < n; i++) {
      const offset = sampleDispersalOffset(engine, 'birch', 160);
      sum += offset;
      absSum += Math.abs(offset);
    }
    return { mean: sum / n, meanAbs: absSum / n };
  };
  const still = meanOffset(0);
  const east = meanOffset(100);
  const west = meanOffset(-100);
  assert.ok(Math.abs(still.mean) < 6, `still air centred (${still.mean})`);
  assert.ok(east.mean > 28, `+100 wind carries seed east (${east.mean})`);
  assert.ok(west.mean < -28, `-100 wind carries seed west (${west.mean})`);
  assert.ok(east.meanAbs > still.meanAbs * 1.5, 'wind widens the seed shadow');
});

test('wind bites evaporation and storm windthrows trees into gaps', () => {
  const dry = (wind: number) => {
    const engine = new TerrariumEngine('oldgrowth', 'wind-evap');
    engine.params.wind = wind;
    engine.params.rainfall = 0;
    engine.params.weatherVariability = 0;
    forceFront(engine, 'calm', 0, 600);
    engine.advanceFixedSteps(60 * 120);
    // avgMoisture is rounded to whole points in metrics; the ledger
    // evaporation flux is the precise drying measure.
    return engine.computeMetrics().budgetFluxes['water.evaporation'] ?? 0;
  };
  assert.ok(dry(100) > dry(0) * 1.3, 'strong wind dries soil faster');

  const storm = new TerrariumEngine('oldgrowth', 'windthrow-9b');
  storm.params.wind = 95;
  storm.params.disturbanceIntensity = 100;
  forceFront(storm, 'storm', 1.1, 240);
  const treesBefore = storm.computeMetrics().treeCount;
  storm.advanceFixedSteps(60 * 180);
  const m = storm.computeMetrics();
  assert.ok(
    m.disturbances.windthrows + m.disturbances.branchDamage > 0,
    `storm damages canopy (windthrows ${m.disturbances.windthrows}, branch ${m.disturbances.branchDamage})`,
  );
  assert.ok(m.plantDeathsByCause.windthrow === m.disturbances.windthrows);
  assert.ok(maxClosure(storm) < 0.001, 'closure holds through windthrow');
  void treesBefore;
});

test('fire combusts with ledger accounting, ash return and resprouting', () => {
  const engine = new TerrariumEngine('basin', 'fire-9b');
  engine.params.rainfall = 4;
  engine.params.temperature = 85;
  engine.params.disturbanceIntensity = 90;
  forceFront(engine, 'drought', 1, 300);
  engine.advanceFixedSteps(60 * 60); // dry the fuel
  assert.ok(igniteFire(engine, 60), 'fire ignites');
  engine.advanceFixedSteps(60 * 150);
  const m = engine.computeMetrics();
  assert.ok(m.disturbances.fires >= 1);
  assert.ok((m.budgetFluxes['carbon.fireCombustion'] ?? 0) > 0.5, 'combustion carbon accounted out');
  assert.ok((m.budgetFluxes['nitrogen.fireVolatilisation'] ?? 0) > 0, 'N volatilisation accounted');
  assert.ok(
    (m.budgetFluxes['phosphorus.fireAsh'] ?? 0) + (m.budgetFluxes['nitrogen.fireAsh'] ?? 0) > 0,
    'ash nutrients returned to soil',
  );
  assert.ok(m.disturbances.fireKills + m.disturbances.resprouts > 0, 'plants killed or resprouted');
  assert.equal(m.plantDeathsByCause.fire, m.disturbances.fireKills);
  assert.ok(engine.charField.some((v) => v > 0.1), 'charred surface remains');
  assert.ok(maxClosure(engine) < 0.001, `closure holds through fire (${maxClosure(engine)})`);
});

test('gap recovery: seed bank recruits into a windthrow/fire gap', () => {
  const engine = new TerrariumEngine('oldgrowth', 'gap-recovery');
  engine.advanceFixedSteps(60 * 120); // build bank + canopy
  const recruitmentsBefore = engine.seedStats.recruitments;
  // Open a big gap: storm windthrow plus a stamped disturbance gap.
  engine.params.wind = 95;
  engine.params.disturbanceIntensity = 100;
  forceFront(engine, 'storm', 1.1, 120);
  engine.advanceFixedSteps(60 * 120);
  forceFront(engine, 'wet', 0.8, 240);
  engine.params.wind = 10;
  engine.advanceFixedSteps(60 * 360);
  const m = engine.computeMetrics();
  assert.ok(
    engine.seedStats.recruitments > recruitmentsBefore,
    `recruitment continues after gap (${recruitmentsBefore} -> ${engine.seedStats.recruitments})`,
  );
  assert.ok(
    m.disturbances.gapRecruitments > 0,
    `recruits land in the disturbance gap (${m.disturbances.gapRecruitments})`,
  );
  assert.ok(maxClosure(engine) < 0.001);
});

test('disease is species-specific and density-dependent; migration and ash land', () => {
  const engine = new TerrariumEngine('basin', 'disease-9b');
  engine.advanceFixedSteps(60 * 60);
  const counts = engine.computeMetrics().speciesCounts;
  const host = (Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'grass') as never;
  assert.ok(startDisease(engine, host), 'outbreak starts');
  const hostHealthBefore = engine.plants
    .filter((p) => p.species === host)
    .reduce((sum, p) => sum + p.health, 0);
  engine.params.disturbanceIntensity = 100;
  if (engine.climate.disease) {
    engine.climate.disease.intensity = 1.6;
    engine.climate.disease.timeLeft = 120;
  }
  engine.advanceFixedSteps(60 * 90);
  const m = engine.computeMetrics();
  assert.ok(m.disturbances.diseaseOutbreaks >= 1);
  const hostHealthAfter = engine.plants
    .filter((p) => p.species === host)
    .reduce((sum, p) => sum + p.health, 0);
  assert.ok(
    m.disturbances.diseaseKills > 0 || hostHealthAfter < hostHealthBefore - 1.5,
    `host species suffers (health ${hostHealthBefore} -> ${hostHealthAfter}, kills ${m.disturbances.diseaseKills})`,
  );
  assert.equal(m.plantDeathsByCause.disease, m.disturbances.diseaseKills);

  const migrant = new TerrariumEngine('barren', 'migration-9b');
  const bankBefore = migrant.computeMetrics().seedBankBySpecies.birch;
  assert.ok(startMigrationPulse(migrant, 'birch'));
  migrant.advanceFixedSteps(60 * 40);
  const mm = migrant.computeMetrics();
  assert.ok(mm.disturbances.migrantSeeds > 15, `migrant seeds deposited (${mm.disturbances.migrantSeeds})`);
  assert.ok(mm.seedBankBySpecies.birch > bankBefore, 'birch bank grows from the pulse');
  assert.ok(maxClosure(migrant) < 0.001);

  const ash = new TerrariumEngine('basin', 'ash-9b');
  const ashControl = new TerrariumEngine('basin', 'ash-9b');
  assert.ok(startAshFall(ash));
  ash.advanceFixedSteps(60 * 60);
  ashControl.advanceFixedSteps(60 * 60);
  const am = ash.computeMetrics();
  assert.ok((am.budgetFluxes['phosphorus.ashFall'] ?? 0) > 0, 'ash P input accounted');
  assert.ok(
    am.avgPh >= ashControl.computeMetrics().avgPh - 0.01,
    'ash fall does not acidify relative to the no-ash twin',
  );
  assert.ok(maxClosure(ash) < 0.001);
});

test('frost front damages cold-sensitive plants', () => {
  const engine = new TerrariumEngine('basin', 'frost-9b');
  engine.params.temperature = 8;
  engine.params.disturbanceIntensity = 100;
  forceFront(engine, 'frost', 1.1, 180);
  const healthBefore = engine.computeMetrics().avgPlantHealth;
  engine.advanceFixedSteps(60 * 120);
  const m = engine.computeMetrics();
  assert.ok(
    m.avgPlantHealth < healthBefore - 0.03 || m.disturbances.frostKills > 0,
    `frost bites (health ${healthBefore} -> ${m.avgPlantHealth}, kills ${m.disturbances.frostKills})`,
  );
  assert.equal(m.plantDeathsByCause.frost, m.disturbances.frostKills);
  assert.ok(maxClosure(engine) < 0.001);
});

test('climate survives clone bit-identically and snapshot v6; v5 migrates', () => {
  const engine = new TerrariumEngine('basin', 'climate-persist');
  engine.advanceFixedSteps(60 * 90);
  const clone = engine.clone();
  clone.advanceFixedSteps(60 * 60);
  engine.advanceFixedSteps(60 * 60);
  assert.deepEqual(clone.climate, engine.climate, 'clone climate bit-identical');
  assert.equal(clone.computeMetrics().totalBiomass, engine.computeMetrics().totalBiomass);

  const snapshot = engine.serializeSnapshot();
  assert.equal(snapshot.version, 6);
  const restored = new TerrariumEngine('empty', 'unrelated');
  restored.restoreSnapshot(JSON.stringify(snapshot));
  assert.deepEqual(restored.climate.front, engine.climate.front);
  assert.equal(restored.climate.stats.storms, engine.climate.stats.storms);
  restored.advanceFixedSteps(600);
  // Snapshot field quantisation (1/255) bounds restore closure at
  // ~1e-3..4e-3, as in the pre-9B migration tests; live closure is ~1e-6.
  assert.ok(maxClosure(restored) < 0.01);

  // Simulate a v5 snapshot: no climate state, old params, no climate RNG.
  const old = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
  old.version = 5;
  delete old.climate;
  delete old.charField;
  delete old.disturbanceGapField;
  const params = old.params as Record<string, unknown>;
  delete params.weatherVariability;
  delete params.disturbanceFrequency;
  delete params.disturbanceIntensity;
  const rngStates = old.rngStates as Record<string, unknown>;
  delete rngStates.climate;
  const migrated = new TerrariumEngine('empty', 'also-unrelated');
  migrated.restoreSnapshot(JSON.stringify(old));
  assert.equal(migrated.climate.front, 'calm', 'v5 migrates to calm fronts');
  assert.equal(migrated.params.weatherVariability, 55, 'new params default on migration');
  migrated.advanceFixedSteps(60 * 60);
  assert.ok(maxClosure(migrated) < 0.01, 'closure after v5 migration');
});

test('quick disturbance treatments are well-formed parameter bundles', () => {
  assert.ok(QUICK_TREATMENTS.length >= 4);
  for (const treatment of QUICK_TREATMENTS) {
    assert.ok(Object.keys(treatment.params).length >= 2, treatment.id);
  }
  const storm = QUICK_TREATMENTS.find((t) => t.id === 'storm-regime');
  assert.ok(storm && (storm.params.wind ?? 0) > 60);
  const fire = QUICK_TREATMENTS.find((t) => t.id === 'fire-regime');
  assert.ok(fire && (fire.params.rainfall ?? 100) < 20 && (fire.params.temperature ?? 0) > 70);
});
