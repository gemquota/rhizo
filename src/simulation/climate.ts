/**
 * Weather fronts and disturbances (tranche 9B).
 *
 * The atmosphere sliders are now MEANS: a front state machine (calm /
 * wet / storm / windy / drought / heatwave / frost) moves effective
 * rainfall, cloud, temperature, wind and evaporation coherently
 * around them, with seasonal and slider-mean weighting. Effective
 * values are read through engine.effective*() everywhere the old code
 * read params directly, so experiment treatments (which move the
 * means) still bite, and weatherVariability 0 restores constant
 * slider weather exactly.
 *
 * Disturbances ride on the fronts plus rare-event rolls scaled by the
 * disturbance frequency/intensity parameters: windthrow and branch
 * damage in high wind, fire where fuel is dry (ledger combustion,
 * ash N/P return, resprouting, heat-cued seed bank), flood scour,
 * frost/heat damage, species-specific density-dependent disease,
 * invasive migration pulses and volcanic ash fall. Every mass flow
 * is ledger-accounted; deaths carry a forced cause; windthrow/fire/
 * flood gaps stamp the disturbance-gap field so seed-bank recovery
 * recruitment is measurable.
 *
 * All randomness uses the dedicated 'climate' RNG stream, so fronts
 * are deterministic per seed, cloned bit-identically, and persisted
 * in snapshot v6.
 */
import type { TerrariumEngine } from './engine';
import { clamp, lerp, SPECIES_TRAITS, TREE_SPECIES_SET, MAX_SPLASH } from './constants';
import {
  CELL_AREA,
  DeathCause,
  DisturbanceStats,
  FrontKind,
  Material,
  Plant,
  PlantSpecies,
} from './types';
import { killPlant } from './plants';
import {
  SEED_PROFILES,
  SEED_SPECIES_ORDER,
  depositImmigrantSeed,
  seedMass,
} from './seedbank';
import { TRAIT_KEYS, randomTraits } from './traits';
import { NITROGEN_SHARE, PHOSPHORUS_SHARE } from './chemistry';
import { SCALE } from './scale';

export interface ClimateState {
  front: FrontKind;
  frontTimeLeft: number;
  frontIntensity: number;
  /** +1 / -1 prevailing direction of the current front's wind. */
  frontSign: number;
  // Smoothed effective-weather state (lerped toward front targets).
  rainMul: number;
  cloudOffset: number;
  tempOffsetC: number;
  windOffset: number;
  evapMul: number;
  /** 1s disturbance tick accumulator. */
  tickTimer: number;
  fire: { x: number; dir: number; intensity: number; burnedTo: number } | null;
  disease: { species: PlantSpecies; timeLeft: number; intensity: number } | null;
  migration: { species: PlantSpecies; seedsLeft: number; timer: number } | null;
  ashTimeLeft: number;
  /** Sim-seconds until another wildfire can ignite (fuel recovery). */
  fireCooldown: number;
  stats: DisturbanceStats;
}

export function emptyDisturbanceStats(): DisturbanceStats {
  return {
    storms: 0, droughts: 0, heatwaves: 0, frosts: 0,
    windthrows: 0, branchDamage: 0,
    fires: 0, fireKills: 0, resprouts: 0,
    floodScours: 0, floodKills: 0,
    frostKills: 0, heatKills: 0,
    diseaseOutbreaks: 0, diseaseKills: 0,
    migrationPulses: 0, migrantSeeds: 0,
    ashFalls: 0, windErosionEvents: 0,
    gapRecruitments: 0,
    recentEvents: [],
  };
}

export function freshClimate(): ClimateState {
  return {
    front: 'calm',
    frontTimeLeft: 14,
    frontIntensity: 0,
    frontSign: 1,
    rainMul: 1,
    cloudOffset: 0,
    tempOffsetC: 0,
    windOffset: 0,
    evapMul: 1,
    tickTimer: 0,
    fire: null,
    disease: null,
    migration: null,
    ashTimeLeft: 0,
    fireCooldown: 0,
    stats: emptyDisturbanceStats(),
  };
}

function logEvent(engine: TerrariumEngine, kind: string, label: string): void {
  const events = engine.climate.stats.recentEvents;
  events.push({ t: engine.simTime, kind, label });
  if (events.length > 30) events.shift();
}

// ---- Effective weather (sliders are means; fronts move around them) ----

export function effectiveRainfall(engine: TerrariumEngine): number {
  return clamp(engine.params.rainfall * engine.climate.rainMul, 0, 220);
}
export function effectiveCloud(engine: TerrariumEngine): number {
  return clamp(engine.params.cloudCover + engine.climate.cloudOffset, 0, 100);
}
/** Effective air temperature in degC: slider mean + front offset +
 * a mild seasonal offset (summer warm, winter cold). */
export function effectiveTemperatureC(engine: TerrariumEngine): number {
  const warmth = engine.getSeason().warmth;
  return 2 + (engine.params.temperature / 100) * 34 + engine.climate.tempOffsetC + (warmth - 0.72) * 10;
}
/** Effective wind in slider units (-130..130 with storm fronts). */
export function effectiveWind(engine: TerrariumEngine): number {
  return clamp(engine.params.wind + engine.climate.windOffset, -130, 130);
}
/** Evaporation multiplier: front state x wind drying. Wind bites. */
export function effectiveEvapMul(engine: TerrariumEngine): number {
  return engine.climate.evapMul * (1 + Math.abs(effectiveWind(engine)) / 100 * 0.85);
}
/** 0..1 pollinator flight factor: grounded by storm wind, heavy
 * rain and cold. Shared by fauna behaviour and seed set. */
export function pollinatorFlightFactor(engine: TerrariumEngine): number {
  const wind = Math.abs(effectiveWind(engine));
  let factor = clamp(1.18 - wind / 68, 0.04, 1);
  if (engine.climate.rainMul > 2) factor *= 0.3;
  else if (engine.climate.rainMul > 1.5) factor *= 0.6;
  if (effectiveTemperatureC(engine) < 6) factor *= 0.3;
  if (engine.climate.fire) factor *= 0.4;
  return factor;
}

interface FrontTarget { rainMul: number; cloudOffset: number; tempOffsetC: number; windOffset: number; evapMul: number }

function frontTarget(engine: TerrariumEngine): FrontTarget {
  const c = engine.climate;
  const i = c.frontIntensity;
  const sign = c.frontSign;
  switch (c.front) {
    case 'wet': return { rainMul: 1 + 0.85 * i, cloudOffset: 30 * i, tempOffsetC: -2.5 * i, windOffset: 14 * i * sign, evapMul: 1 - 0.28 * i };
    case 'storm': return { rainMul: 1 + 1.9 * i, cloudOffset: 48 * i, tempOffsetC: -3 * i, windOffset: 58 * i * sign, evapMul: 1 - 0.3 * i };
    case 'windy': return { rainMul: 1 - 0.28 * i, cloudOffset: 6 * i, tempOffsetC: -1 * i, windOffset: 46 * i * sign, evapMul: 1 + 0.4 * i };
    case 'drought': return { rainMul: 1 - 0.9 * i, cloudOffset: -26 * i, tempOffsetC: 3.5 * i, windOffset: 9 * i * sign, evapMul: 1 + 0.55 * i };
    case 'heatwave': return { rainMul: 1 - 0.68 * i, cloudOffset: -32 * i, tempOffsetC: 9.5 * i, windOffset: 6 * i * sign, evapMul: 1 + 0.95 * i };
    case 'frost': return { rainMul: 1 - 0.58 * i, cloudOffset: -12 * i, tempOffsetC: -16 * i, windOffset: 7 * i * sign, evapMul: 1 - 0.45 * i };
    default: return { rainMul: 1, cloudOffset: 0, tempOffsetC: 0, windOffset: 0, evapMul: 1 };
  }
}

function pickNextFront(engine: TerrariumEngine): void {
  const c = engine.climate;
  const rng = engine.rng.climate;
  const variability = engine.params.weatherVariability / 100;
  if (variability <= 0.01) {
    c.front = 'calm';
    c.frontIntensity = 0;
    c.frontTimeLeft = 30;
    return;
  }
  const season = engine.getSeason().season;
  const baseC = 2 + (engine.params.temperature / 100) * 34;
  const weights: Array<[FrontKind, number]> = [
    ['calm', 38],
    ['wet', 20],
    ['windy', 10],
    ['storm', 6],
    ['drought', 11],
    ['heatwave', 6],
    ['frost', 6],
  ];
  const adjust = (kind: FrontKind, mul: number) => {
    const entry = weights.find(([k]) => k === kind);
    if (entry) entry[1] *= mul;
  };
  if (season === 'Winter') { adjust('frost', 2.4); adjust('heatwave', 0.15); adjust('drought', 0.6); }
  if (season === 'Summer') { adjust('heatwave', 2.1); adjust('frost', 0.12); adjust('drought', 1.45); }
  if (season === 'Spring') { adjust('wet', 1.3); adjust('storm', 1.25); }
  if (season === 'Autumn') { adjust('wet', 1.2); adjust('windy', 1.35); adjust('frost', 1.3); }
  if (baseC < 9) { adjust('frost', 2.2); adjust('heatwave', 0.25); }
  if (baseC > 26) { adjust('heatwave', 1.9); adjust('frost', 0.15); }
  if (engine.params.rainfall > 70) { adjust('wet', 1.45); adjust('storm', 1.4); adjust('drought', 0.45); }
  if (engine.params.rainfall < 20) { adjust('drought', 1.6); adjust('heatwave', 1.4); adjust('wet', 0.55); }
  // Avoid immediate repeats of extreme fronts (weather moves on).
  if (c.front === 'storm' || c.front === 'frost' || c.front === 'heatwave') adjust(c.front, 0.25);
  let total = 0;
  for (const [, w] of weights) total += w;
  let pick = rng.next() * total;
  let chosen: FrontKind = 'calm';
  for (const [kind, w] of weights) {
    if (pick < w) { chosen = kind; break; }
    pick -= w;
  }
  c.front = chosen;
  c.frontIntensity = clamp((0.45 + rng.next() * 0.65) * (0.35 + variability * 1.15), 0.1, 1.15);
  c.frontTimeLeft = 20 + rng.next() * 30;
  const prevailing = engine.params.wind;
  c.frontSign = prevailing !== 0 && rng.next() < 0.72 ? Math.sign(prevailing) : rng.next() < 0.5 ? -1 : 1;
  const stats = c.stats;
  if (chosen === 'storm') { stats.storms++; logEvent(engine, 'storm', 'Storm front arrives'); }
  else if (chosen === 'drought') { stats.droughts++; logEvent(engine, 'drought', 'Drought spell begins'); }
  else if (chosen === 'heatwave') { stats.heatwaves++; logEvent(engine, 'heatwave', 'Heatwave begins'); }
  else if (chosen === 'frost') { stats.frosts++; logEvent(engine, 'frost', 'Frost event begins'); }
}

/** Force a front (tests / treatments). Deterministic, no RNG draw. */
export function forceFront(engine: TerrariumEngine, front: FrontKind, intensity = 1, duration = 60): void {
  const c = engine.climate;
  c.front = front;
  c.frontIntensity = intensity;
  c.frontTimeLeft = duration;
  c.frontSign = engine.params.wind < 0 ? -1 : 1;
  const target = frontTarget(engine);
  c.rainMul = target.rainMul;
  c.cloudOffset = target.cloudOffset;
  c.tempOffsetC = target.tempOffsetC;
  c.windOffset = target.windOffset;
  c.evapMul = target.evapMul;
}

// ---- Shared disturbance helpers ----

function freqScale(engine: TerrariumEngine): number {
  return engine.params.disturbanceFrequency / 55;
}
function intensityScale(engine: TerrariumEngine): number {
  return 0.45 + engine.params.disturbanceIntensity / 100;
}

/** Stamp a disturbance gap (windthrow/fire/flood) for recovery. */
export function stampDisturbanceGap(engine: TerrariumEngine, x: number, radiusCols: number): void {
  const centre = engine.colAt(x);
  for (let col = Math.max(0, centre - radiusCols); col <= Math.min(engine.width - 1, centre + radiusCols); col++) {
    const falloff = 1 - Math.abs(col - centre) / (radiusCols + 1);
    engine.disturbanceGapField[col] = Math.max(engine.disturbanceGapField[col], falloff);
    engine.gapField[col] = Math.max(engine.gapField[col], falloff);
  }
}

/** Kill plants with a disturbance cause and remove them. */
function killPlantsNow(engine: TerrariumEngine, plants: Plant[], cause: DeathCause): void {
  if (plants.length === 0) return;
  for (const p of plants) {
    p.forcedDeathCause = cause;
    killPlant(engine, p);
  }
  const ids = new Set(plants.map((p) => p.id));
  engine.plants = engine.plants.filter((p) => !ids.has(p.id));
  engine.soilDirty = true;
}

// ---- Wind damage: windthrow + branch loss ----

const ROOT_ANCHOR: Record<string, number> = { taproot: 0.65, heart: 0.85, fibrous: 0.9, shallow: 1.45 };

function windDamageTick(engine: TerrariumEngine): void {
  const wind = Math.abs(effectiveWind(engine));
  if (wind < 52) return;
  const rng = engine.rng.climate;
  const excess = (wind - 52) / 60;
  const dead: Plant[] = [];
  for (const p of engine.plants) {
    if (p.species === 'anubias' || p.species === 'lily' || p.species === 'moss') continue;
    const isTree = TREE_SPECIES_SET.has(p.species);
    const heightFactor = clamp(p.canopyHeight / 42, 0.15, 1.4);
    const ageFactor = 0.6 + clamp(p.age / Math.max(1, p.lifespan), 0, 1.2) * 0.8;
    const anchor = ROOT_ANCHOR[SPECIES_TRAITS[p.species].rootArchitecture] ?? 1;
    const col = engine.colAt(p.baseX);
    const saturated = clamp(engine.surfaceWater[col] / 2.5, 0, 1) * 0.7
      + clamp(engine.moisture[engine.cellIndexAt(p.baseX, engine.surfaceAt(p.baseX) + 3)] - 0.7, 0, 0.3) * 1.4;
    const vulnerability = heightFactor * ageFactor * anchor * (1 + saturated) * (1.25 - p.health * 0.5)
      * (isTree ? 1 : 0.45) * intensityScale(engine);
    const throwProb = excess * excess * 0.016 * vulnerability;
    if (rng.next() < throwProb) {
      dead.push(p);
      continue;
    }
    // Branch / crown damage: biomass shed as litter to the soil.
    if (isTree && rng.next() < excess * 0.02 * vulnerability) {
      const shed = Math.min(p.biomass * 0.09, p.biomass * (0.03 + rng.next() * 0.05));
      if (shed > 0.01) {
        p.biomass -= shed;
        p.health = clamp(p.health - 0.025, 0.05, 1);
        const ci = engine.cellIndexAt(p.baseX + effectiveWind(engine) * 0.06, engine.surfaceAt(p.baseX) + 1);
        const overflow = engine.addToBlock(engine.organic, ci, shed);
        engine.recordFluxKey('carbon.windDamage', 'carbon', shed - overflow, 'internal');
        engine.recordFluxKey('biomass.windDamage', 'biomass', shed, 'out');
        if (overflow > 0) engine.recordFluxKey('carbon.clampOverflow', 'carbon', overflow, 'out');
        engine.climate.stats.branchDamage++;
      }
    }
  }
  if (dead.length > 0) {
    for (const p of dead) stampDisturbanceGap(engine, p.baseX, 38);
    engine.climate.stats.windthrows += dead.length;
    logEvent(engine, 'windthrow', `Windthrow: ${dead.map((p) => p.species).join(', ')}`);
    killPlantsNow(engine, dead, 'windthrow');
  }
}

// ---- Wind moving litter, seeds and bare sediment ----

function windTransportTick(engine: TerrariumEngine): void {
  const wind = effectiveWind(engine);
  const speed = Math.abs(wind);
  if (speed < 36) return;
  const rng = engine.rng.climate;
  const dir = Math.sign(wind);
  const strength = clamp((speed - 36) / 70, 0, 1.3);

  // Surface litter creep: unbound dry litter blows downwind and piles
  // against bound ground. Mass-conserving column-to-column transfer.
  let litterMoved = 0;
  for (let n = 0; n < 28; n++) {
    const col = Math.floor(rng.next() * engine.width);
    const sy = engine.surfaceY[col];
    if (sy >= engine.height - 1) continue;
    const i = sy * engine.width + col;
    if (engine.material[i] !== Material.Litter && engine.organic[i] < 0.45) continue;
    if (engine.rootStabilization[col] > 0.32) continue;
    if (engine.moisture[i] > 0.5 || engine.surfaceWater[col] > 0.25) continue;
    const targetCol = clamp(col + dir * (3 + Math.floor(rng.next() * 7)), 0, engine.width - 1);
    const tsy = engine.surfaceY[targetCol];
    if (tsy >= engine.height - 1) continue;
    const ti = tsy * engine.width + targetCol;
    if (engine.material[ti] === Material.Air || engine.material[ti] === Material.Bedrock) continue;
    const mass = engine.organic[i] * CELL_AREA * 0.22 * strength;
    if (mass <= 0) continue;
    engine.organic[i] -= mass / CELL_AREA;
    const overflow = engine.addToField(engine.organic, ti, mass);
    litterMoved += mass - overflow;
    if (overflow > 0) engine.recordFluxKey('carbon.clampOverflow', 'carbon', overflow, 'out');
  }
  if (litterMoved > 0) engine.recordFluxKey('carbon.windLitter', 'carbon', litterMoved, 'internal');

  // Surface seed-bank creep for wind-dispersed species on dry,
  // unbound ground: seeds accumulate downwind (trait-weighted merge).
  const frac = strength * 0.025;
  if (frac > 0) {
    const speciesPerCol = SEED_SPECIES_ORDER.length;
    for (let col = 0; col < engine.width; col++) {
      if (engine.rootStabilization[col] > 0.4) continue;
      const sy = engine.surfaceY[col];
      if (sy >= engine.height) continue;
      const ci = sy * engine.width + col;
      if (engine.moisture[ci] > 0.55 || engine.surfaceWater[col] > 0.2) continue;
      const targetCol = clamp(col + dir * 5, 0, engine.width - 1);
      if (targetCol === col) continue;
      for (let si = 0; si < speciesPerCol; si++) {
        const species = SEED_SPECIES_ORDER[si];
        if (SEED_PROFILES[species].mode !== 'wind') continue;
        const index = col * speciesPerCol + si;
        const count = engine.seedBankCount[index];
        if (count < 0.5) continue;
        const move = count * frac;
        const tIndex = targetCol * speciesPerCol + si;
        const existing = engine.seedBankCount[tIndex];
        const accepted = Math.min(move, Math.max(0, 36 - existing));
        if (accepted <= 0) continue;
        const traitBase = index * TRAIT_KEYS.length;
        const tTraitBase = tIndex * TRAIT_KEYS.length;
        if (existing > 0) {
          for (let ti = 0; ti < TRAIT_KEYS.length; ti++) {
            engine.seedBankTraits[tTraitBase + ti] =
              (engine.seedBankTraits[tTraitBase + ti] * existing + engine.seedBankTraits[traitBase + ti] * accepted)
              / (existing + accepted);
          }
          engine.seedBankDormancy[tIndex] =
            (engine.seedBankDormancy[tIndex] * existing + engine.seedBankDormancy[index] * accepted) / (existing + accepted);
        } else {
          for (let ti = 0; ti < TRAIT_KEYS.length; ti++) {
            engine.seedBankTraits[tTraitBase + ti] = engine.seedBankTraits[traitBase + ti];
          }
          engine.seedBankDormancy[tIndex] = engine.seedBankDormancy[index];
          engine.seedBankParent[tIndex] = engine.seedBankParent[index];
        }
        engine.seedBankCount[index] -= accepted;
        engine.seedBankCount[tIndex] += accepted;
      }
    }
  }

  // Wind erosion of bare dry sediment; root/hyphal binding resists.
  for (let n = 0; n < 18; n++) {
    const col = Math.floor(rng.next() * (engine.width - 2));
    const sy = engine.surfaceY[col];
    if (sy < 80 || sy >= engine.height - 2) continue;
    const i = sy * engine.width + col;
    const mat = engine.material[i] as Material;
    if (mat === Material.Air || mat === Material.Bedrock) continue;
    if (engine.moisture[i] > 0.38 || engine.surfaceWater[col] > 0.15) continue;
    const binding = engine.rootStabilization[col] + clamp(engine.myceliumField[i] * 1.3, 0, 0.7);
    const prob = strength * 0.16 * (binding > 0.4 ? 0.04 : binding > 0.18 ? 0.3 : 1);
    if (rng.next() >= prob || engine.splashes.length >= MAX_SPLASH) continue;
    const base = engine.blockBase(i);
    let org = 0; let minN = 0; let minP = 0; let wet = 0; let removed = 0;
    for (const j of [base, base + 1, base + engine.width, base + engine.width + 1]) {
      if (engine.material[j] === Material.Air) continue;
      org += engine.organic[j] * CELL_AREA;
      minN += engine.nitrogen[j] * CELL_AREA;
      minP += engine.phosphorus[j] * CELL_AREA;
      wet += engine.moisture[j] * CELL_AREA;
      engine.material[j] = Material.Air;
      engine.moisture[j] = 0; engine.organic[j] = 0;
      engine.nitrogen[j] = 0; engine.phosphorus[j] = 0; engine.compaction[j] = 0;
      removed++;
    }
    if (removed === 0) continue;
    const baseCol = base % engine.width;
    engine.surfaceY[baseCol] = Math.min(engine.height, engine.surfaceY[baseCol] + 2);
    if (baseCol + 1 < engine.width) engine.surfaceY[baseCol + 1] = Math.min(engine.height, engine.surfaceY[baseCol + 1] + 2);
    engine.solidCells = Math.max(0, engine.solidCells - removed);
    engine.splashes.push({
      x: col * 0.5 + 0.25, y: sy * 0.5 - 0.5,
      vx: dir * (7 + rng.next() * 11) + wind * 0.14,
      vy: -(3 + rng.next() * 5),
      life: 0, maxLife: 6, size: 1.05 * SCALE.particle,
      kind: mat === Material.Litter ? 'litter' : 'sediment',
      color: mat === Material.Litter ? '#7c5c3a' : mat === Material.Sand ? '#b5976d' : '#6b563e',
      material: mat, organic: org, mineralN: minN, mineralP: minP, water: wet,
    });
    engine.recordFluxKey('carbon.windErosion', 'carbon', org, 'internal');
    engine.recordFluxKey('nitrogen.windErosion', 'nitrogen', minN, 'internal');
    engine.recordFluxKey('phosphorus.windErosion', 'phosphorus', minP, 'internal');
    engine.recordFluxKey('water.windErosion', 'water', wet, 'internal');
    engine.climate.stats.windErosionEvents++;
  }
}

// ---- Fire ----

const FIRE_RESIST: Record<PlantSpecies, number> = {
  oak: 0.62, birch: 0.3, pine: 0.58, willow: 0.35, aspen: 0.45,
  shrub: 0.4, bush: 0.35, grass: 0.55, fern: 0.3, wildflower: 0.18,
  vine: 0.28, agave: 0.66, reed: 0.5, anubias: 0.9, lily: 0.9, moss: 0.22,
};
const RESPROUT: Record<PlantSpecies, number> = {
  oak: 0.7, birch: 0.35, pine: 0.12, willow: 0.75, aspen: 0.85,
  shrub: 0.8, bush: 0.75, grass: 0.9, fern: 0.6, wildflower: 0.3,
  vine: 0.65, agave: 0.4, reed: 0.85, anubias: 0.5, lily: 0.5, moss: 0.45,
};

export function igniteFire(engine: TerrariumEngine, x?: number): boolean {
  const c = engine.climate;
  if (c.fire) return false;
  const rng = engine.rng.climate;
  const startX = x ?? 30 + rng.next() * (engine.worldWidth - 60);
  const dir = effectiveWind(engine) < -4 ? -1 : 1;
  c.fire = { x: startX, dir, intensity: intensityScale(engine), burnedTo: startX };
  c.stats.fires++;
  logEvent(engine, 'fire', `Fire ignites at x=${Math.round(startX)}`);
  return true;
}

function burnColumn(engine: TerrariumEngine, col: number, intensity: number): void {
  const sy = engine.surfaceY[col];
  if (sy >= engine.height - 1) return;
  let carbonOut = 0; let nitrogenOut = 0; let waterOut = 0;
  for (let dy = 0; dy < 10; dy++) {
    const y = sy + dy;
    if (y >= engine.height) break;
    const i = y * engine.width + col;
    if (engine.material[i] === Material.Air || engine.material[i] === Material.Bedrock) continue;
    const dryness = clamp(1 - engine.moisture[i] * 1.5, 0.08, 1);
    const frac = clamp(0.5 * intensity * dryness * (1 - dy * 0.07), 0, 0.8);
    const combusted = engine.organic[i] * CELL_AREA * frac;
    engine.organic[i] -= (combusted * 0.85) / CELL_AREA; // 15% stays as char
    carbonOut += combusted * 0.85;
    const volatilised = engine.nitrogen[i] * CELL_AREA * frac * 0.45;
    engine.nitrogen[i] -= volatilised / CELL_AREA;
    nitrogenOut += volatilised;
    // Phosphorus stays in the ash; surface pH rises briefly.
    engine.phField[i] = clamp(engine.phField[i] + 0.22 * frac, 4, 8.5);
    const evaporated = engine.moisture[i] * CELL_AREA * frac * 0.7;
    engine.moisture[i] -= evaporated / CELL_AREA;
    waterOut += evaporated;
    if (dy === 0 && engine.material[i] === Material.Litter) engine.material[i] = Material.Loam;
  }
  if (carbonOut > 0) engine.recordFluxKey('carbon.fireCombustion', 'carbon', carbonOut, 'out');
  if (nitrogenOut > 0) engine.recordFluxKey('nitrogen.fireVolatilisation', 'nitrogen', nitrogenOut, 'out');
  if (waterOut > 0) engine.recordFluxKey('water.fireEvaporation', 'water', waterOut, 'out');
  engine.charField[col] = 1;

  // Seed bank: surface seeds mostly killed; survivors of heat-cued
  // species lose dormancy (serotiny / smoke-cued germination).
  const speciesPerCol = SEED_SPECIES_ORDER.length;
  let seedCarbonOut = 0; let seedNitrogenOut = 0;
  let ashNitrogen = 0; let ashPhosphorus = 0;
  for (let si = 0; si < speciesPerCol; si++) {
    const index = col * speciesPerCol + si;
    const count = engine.seedBankCount[index];
    if (count <= 0) continue;
    const species = SEED_SPECIES_ORDER[si];
    const seedSize = engine.seedBankTraits[index * TRAIT_KEYS.length + TRAIT_KEYS.indexOf('seedSize')] || 1;
    const killed = count * clamp(0.62 * intensity, 0, 0.9);
    const mass = seedMass(species, seedSize);
    seedCarbonOut += killed * mass.carbon;
    seedNitrogenOut += killed * mass.nitrogen * 0.5;
    ashNitrogen += killed * mass.nitrogen * 0.5;
    ashPhosphorus += killed * mass.phosphorus;
    engine.seedBankCount[index] = count - killed;
    if (species === 'pine' || species === 'birch' || species === 'grass' || species === 'wildflower' || species === 'aspen') {
      engine.seedBankDormancy[index] = 0;
    }
  }
  const ci = clamp(sy + 1, 0, engine.height - 1) * engine.width + col;
  const nOverflow = engine.addToField(engine.nitrogen, ci, ashNitrogen);
  const pOverflow = engine.addToField(engine.phosphorus, ci, ashPhosphorus);
  if (seedCarbonOut > 0) engine.recordFluxKey('carbon.fireSeedKill', 'carbon', seedCarbonOut, 'out');
  if (seedNitrogenOut > 0) engine.recordFluxKey('nitrogen.fireVolatilisation', 'nitrogen', seedNitrogenOut, 'out');
  if (ashNitrogen > 0) engine.recordFluxKey('nitrogen.fireAsh', 'nitrogen', ashNitrogen - nOverflow, 'internal');
  if (ashPhosphorus > 0) engine.recordFluxKey('phosphorus.fireAsh', 'phosphorus', ashPhosphorus - pOverflow, 'internal');
  if (nOverflow > 0) engine.recordFluxKey('nitrogen.clampOverflow', 'nitrogen', nOverflow, 'out');
  if (pOverflow > 0) engine.recordFluxKey('phosphorus.clampOverflow', 'phosphorus', pOverflow, 'out');
}

function fireTick(engine: TerrariumEngine): void {
  const c = engine.climate;
  const rng = engine.rng.climate;
  if (!c.fire) {
    // Ignition: dry fuel under drought/heat. Dryness index from
    // effective temperature, rain multiplier and evaporation.
    const tempC = effectiveTemperatureC(engine);
    const dryness = clamp(
      (tempC - 19) / 16 + (1 - c.rainMul) * 0.55 + (c.evapMul - 1) * 0.35,
      0, 1.4,
    );
    if (c.fireCooldown > 0) c.fireCooldown -= 1;
    if (dryness > 0.42 && c.rainMul < 0.75 && c.fireCooldown <= 0) {
      // Fuel check: sample surface columns for dry organic matter.
      let fuel = 0;
      for (let n = 0; n < 14; n++) {
        const col = Math.floor(rng.next() * engine.width);
        const sy = engine.surfaceY[col];
        if (sy >= engine.height) continue;
        const i = sy * engine.width + col;
        if (engine.organic[i] > 0.3 && engine.moisture[i] < 0.42 && engine.surfaceWater[col] < 0.2) fuel++;
      }
      // Calibrated so fire is an occasional surprise at defaults
      // (~once per few thousand sim-seconds in forest presets) but
      // ignites within a minute under the fire-regime treatment:
      // strongly nonlinear in dryness and disturbance frequency, so
      // extreme regimes separate sharply from default weather.
      const prob = 0.0055 * Math.pow(freqScale(engine), 1.4) * Math.pow(dryness, 2.6) * clamp(fuel / 7, 0, 1.4);
      if (fuel >= 3 && rng.next() < prob) igniteFire(engine);
    }
    return;
  }
  const fire = c.fire;
  if (c.rainMul > 1.35) {
    logEvent(engine, 'fire', 'Rain extinguishes the fire');
    c.fire = null;
    c.fireCooldown = 240;
    return;
  }
  const spread = (1.6 + Math.abs(effectiveWind(engine)) * 0.035) * fire.intensity;
  const from = fire.burnedTo;
  fire.x += fire.dir * spread;
  fire.burnedTo = fire.x;
  const lo = Math.min(from, fire.x) - 0.6;
  const hi = Math.max(from, fire.x) + 0.6;
  const colLo = clamp(Math.floor(lo * 2), 0, engine.width - 1);
  const colHi = clamp(Math.floor(hi * 2), 0, engine.width - 1);
  for (let col = colLo; col <= colHi; col++) burnColumn(engine, col, fire.intensity);
  stampDisturbanceGap(engine, (lo + hi) / 2, Math.max(8, Math.floor((hi - lo) * 1.2)));

  // Plants in the burn band: resist, resprout, or die. Combusted
  // fractions are removed and recorded before killPlant returns the
  // remaining char/ash stocks to the soil.
  const dead: Plant[] = [];
  for (const p of engine.plants) {
    if (p.baseX < lo - 0.8 || p.baseX > hi + 0.8) continue;
    if (engine.surfaceWaterAt(p.baseX) > 1.4) continue;
    const resist = FIRE_RESIST[p.species] * (0.55 + p.maturity * 0.7) * (0.7 + p.health * 0.4);
    const severity = fire.intensity * (1.15 - resist);
    if (severity < 0.42) {
      p.health = clamp(p.health - 0.12 * severity, 0.1, 1);
      continue;
    }
    if (rng.next() < RESPROUT[p.species] * clamp(1.15 - severity * 0.5, 0.1, 1)) {
      const cut = p.biomass * clamp(0.35 + severity * 0.3, 0.3, 0.8);
      const combusted = cut * 0.6;
      p.biomass -= cut;
      p.health = clamp(0.32 + rng.next() * 0.2, 0.1, 0.6);
      const ci = engine.cellIndexAt(p.baseX, engine.surfaceAt(p.baseX) + 1);
      const overflow = engine.addToBlock(engine.organic, ci, cut - combusted);
      engine.recordFluxKey('carbon.fireCombustion', 'carbon', combusted, 'out');
      engine.recordFluxKey('carbon.fireChar', 'carbon', cut - combusted - overflow, 'internal');
      engine.recordFluxKey('biomass.fireDamage', 'biomass', cut, 'out');
      if (overflow > 0) engine.recordFluxKey('carbon.clampOverflow', 'carbon', overflow, 'out');
      c.stats.resprouts++;
      continue;
    }
    const combusted = p.biomass * 0.55;
    p.biomass -= combusted;
    const nitrogenTotal = p.nitrogenBuffer + p.nitrogenStore;
    const volatilised = nitrogenTotal * 0.5;
    const fromStore = Math.min(p.nitrogenStore, volatilised);
    p.nitrogenStore -= fromStore;
    p.nitrogenBuffer -= volatilised - fromStore;
    const evaporated = p.waterBuffer * 0.8;
    p.waterBuffer -= evaporated;
    engine.recordFluxKey('carbon.fireCombustion', 'carbon', combusted, 'out');
    engine.recordFluxKey('biomass.fireCombustion', 'biomass', combusted, 'out');
    engine.recordFluxKey('nitrogen.fireVolatilisation', 'nitrogen', volatilised, 'out');
    engine.recordFluxKey('water.fireEvaporation', 'water', evaporated, 'out');
    dead.push(p);
  }
  if (dead.length > 0) {
    c.stats.fireKills += dead.length;
    logEvent(engine, 'fire', `Fire kills ${dead.length} plants`);
    killPlantsNow(engine, dead, 'fire');
  }

  // Smoke + embers (render-only particles, no tracked mass).
  for (let n = 0; n < 5 && engine.splashes.length < MAX_SPLASH; n++) {
    const fx = clamp(fire.x + (rng.next() - 0.5) * 7, 2, engine.worldWidth - 3);
    const ember = rng.next() < 0.4;
    engine.splashes.push({
      x: fx, y: engine.surfaceAt(fx) - 1 - rng.next() * 3,
      vx: effectiveWind(engine) * 0.22 + (rng.next() - 0.5) * 3,
      vy: -(4 + rng.next() * 6),
      life: 0, maxLife: ember ? 1.6 : 5 + rng.next() * 4,
      size: (ember ? 0.55 : 1.7) * SCALE.particle,
      kind: ember ? 'ember' : 'smoke',
      color: ember ? '#ff9a3c' : 'rgba(70,66,62,0.55)',
    });
  }
  if (fire.x < 4 || fire.x > engine.worldWidth - 5) {
    logEvent(engine, 'fire', 'Fire burns out at the world edge');
    c.fire = null;
    c.fireCooldown = 240;
  }
}

// ---- Flood scour ----

function floodScourTick(engine: TerrariumEngine): void {
  const c = engine.climate;
  let depthSum = 0;
  for (let x = 0; x < engine.width; x++) depthSum += engine.surfaceWater[x];
  const avgDepth = depthSum / engine.width;
  const flooding = avgDepth > 1.0 || (engine.preset === 'floodplain' && engine.floodPhaseAt(engine.simTime) === 'flooded');
  // Scour is storm-driven: the ordinary floodplain cycle (rainMul ~1)
  // must not strip the forest it sustains; only wet/storm fronts on
  // top of flooding scour bare patches and uproot seedlings.
  if (!flooding || c.rainMul < 1.45) return;
  const rng = engine.rng.climate;
  let scoured = 0;
  for (let n = 0; n < 22; n++) {
    const col = Math.floor(rng.next() * (engine.width - 2));
    if (engine.surfaceWater[col] < 1.1) continue;
    const sy = engine.surfaceY[col];
    if (sy < 80 || sy >= engine.height - 2) continue;
    const i = sy * engine.width + col;
    const mat = engine.material[i] as Material;
    if (mat === Material.Air || mat === Material.Bedrock) continue;
    const binding = engine.rootStabilization[col] + clamp(engine.myceliumField[i] * 1.3, 0, 0.7);
    if (rng.next() >= 0.18 * intensityScale(engine) * (binding > 0.4 ? 0.05 : binding > 0.18 ? 0.35 : 1)) continue;
    const base = engine.blockBase(i);
    let org = 0; let minN = 0; let minP = 0; let wet = 0; let removed = 0;
    for (const j of [base, base + 1, base + engine.width, base + engine.width + 1]) {
      if (engine.material[j] === Material.Air) continue;
      org += engine.organic[j] * CELL_AREA;
      minN += engine.nitrogen[j] * CELL_AREA;
      minP += engine.phosphorus[j] * CELL_AREA;
      wet += engine.moisture[j] * CELL_AREA;
      engine.material[j] = Material.Air;
      engine.moisture[j] = 0; engine.organic[j] = 0;
      engine.nitrogen[j] = 0; engine.phosphorus[j] = 0; engine.compaction[j] = 0;
      removed++;
    }
    if (removed === 0) continue;
    const baseCol = base % engine.width;
    engine.surfaceY[baseCol] = Math.min(engine.height, engine.surfaceY[baseCol] + 2);
    if (baseCol + 1 < engine.width) engine.surfaceY[baseCol + 1] = Math.min(engine.height, engine.surfaceY[baseCol + 1] + 2);
    engine.solidCells = Math.max(0, engine.solidCells - removed);
    const dir = effectiveWind(engine) < 0 ? -1 : 1;
    if (engine.splashes.length < MAX_SPLASH) {
      engine.splashes.push({
        x: col * 0.5 + 0.25, y: sy * 0.5 - engine.surfaceWater[col] * 0.5,
        vx: dir * (5 + rng.next() * 8), vy: -1,
        life: 0, maxLife: 7, size: 1.1 * SCALE.particle,
        kind: 'sediment', color: '#8a7355',
        material: mat, organic: org, mineralN: minN, mineralP: minP, water: wet,
      });
    } else {
      // Particle cap: deposit stocks back at the scour site.
      const ci = engine.cellIndexAt(col * 0.5, engine.surfaceAt(col * 0.5) + 1);
      const oC = engine.addToBlock(engine.organic, ci, org);
      const oN = engine.addToBlock(engine.nitrogen, ci, minN);
      const oP = engine.addToBlock(engine.phosphorus, ci, minP);
      const oW = engine.addToBlock(engine.moisture, ci, wet);
      if (oC > 0) engine.recordFluxKey('carbon.clampOverflow', 'carbon', oC, 'out');
      if (oN > 0) engine.recordFluxKey('nitrogen.clampOverflow', 'nitrogen', oN, 'out');
      if (oP > 0) engine.recordFluxKey('phosphorus.clampOverflow', 'phosphorus', oP, 'out');
      if (oW > 0) engine.recordFluxKey('water.clampOverflow', 'water', oW, 'out');
    }
    engine.recordFluxKey('carbon.floodScour', 'carbon', org, 'internal');
    engine.recordFluxKey('nitrogen.floodScour', 'nitrogen', minN, 'internal');
    engine.recordFluxKey('phosphorus.floodScour', 'phosphorus', minP, 'internal');
    engine.recordFluxKey('water.floodScour', 'water', wet, 'internal');
    scoured++;
  }
  // Uproot seedlings standing in deep fast water.
  const dead: Plant[] = [];
  for (const p of engine.plants) {
    // Ground-flora seedlings only: tree seedlings root below the
    // scour layer (and preset starter trees begin at maturity 0.03,
    // so maturity alone cannot tell them from recruits).
    if (p.maturity > 0.12 || p.age > 25 || TREE_SPECIES_SET.has(p.species) || p.species === 'reed' || p.species === 'anubias' || p.species === 'lily') continue;
    if (engine.surfaceWaterAt(p.baseX) > 3.0 && rng.next() < 0.006 * intensityScale(engine)) dead.push(p);
  }
  if (scoured >= 2) {
    c.stats.floodScours++;
    if (scoured >= 3) logEvent(engine, 'flood', `Flood scour strips ${scoured} bare patches`);
  }
  if (dead.length > 0) {
    for (const p of dead) stampDisturbanceGap(engine, p.baseX, 16);
    c.stats.floodKills += dead.length;
    killPlantsNow(engine, dead, 'flood');
  }
}

// ---- Frost / heat damage ----

const FROST_SENS: Record<PlantSpecies, number> = {
  oak: 0.45, birch: 0.3, pine: 0.25, willow: 0.4, aspen: 0.35,
  shrub: 0.5, bush: 0.55, grass: 0.5, fern: 0.65, wildflower: 0.9,
  vine: 0.7, agave: 1.0, reed: 0.55, anubias: 0.95, lily: 0.95, moss: 0.35,
};
const HEAT_SENS: Record<PlantSpecies, number> = {
  oak: 0.5, birch: 0.7, pine: 0.45, willow: 0.8, aspen: 0.65,
  shrub: 0.5, bush: 0.5, grass: 0.55, fern: 0.85, wildflower: 0.6,
  vine: 0.55, agave: 0.15, reed: 0.6, anubias: 0.5, lily: 0.5, moss: 0.8,
};

function temperatureDamageTick(engine: TerrariumEngine): void {
  const tempC = effectiveTemperatureC(engine);
  const c = engine.climate;
  if (tempC < 3.5) {
    const severity = clamp((3.5 - tempC) / 9, 0, 1.3) * intensityScale(engine);
    const dead: Plant[] = [];
    for (const p of engine.plants) {
      const drain = severity * FROST_SENS[p.species] * (p.maturity < 0.2 ? 1.6 : 1) * 0.011;
      p.health -= drain;
      if (p.health <= 0.02) dead.push(p);
    }
    if (dead.length > 0) {
      c.stats.frostKills += dead.length;
      logEvent(engine, 'frost', `Frost kills ${dead.length} plants`);
      killPlantsNow(engine, dead, 'frost');
    }
  } else if (tempC > 32) {
    const severity = clamp((tempC - 32) / 8, 0, 1.3) * intensityScale(engine);
    const dead: Plant[] = [];
    for (const p of engine.plants) {
      const drain = severity * HEAT_SENS[p.species] * (p.maturity < 0.2 ? 1.5 : 1) * 0.009;
      p.health -= drain;
      if (p.health <= 0.02) dead.push(p);
    }
    if (dead.length > 0) {
      c.stats.heatKills += dead.length;
      logEvent(engine, 'heat', `Heat kills ${dead.length} plants`);
      killPlantsNow(engine, dead, 'heat');
    }
  }
}

// ---- Disease, migration pulse, ash fall ----

export function startDisease(engine: TerrariumEngine, species?: PlantSpecies): boolean {
  const c = engine.climate;
  if (c.disease) return false;
  const counts = new Map<PlantSpecies, number>();
  for (const p of engine.plants) counts.set(p.species, (counts.get(p.species) ?? 0) + 1);
  let chosen = species;
  if (!chosen) {
    // Density-dependent: the most abundant species is the likeliest host.
    let best = 0;
    for (const [sp, n] of counts) if (n > best) { best = n; chosen = sp; }
    if (!chosen || best < 5) return false;
  }
  c.disease = { species: chosen, timeLeft: 45 + engine.rng.climate.next() * 45, intensity: intensityScale(engine) };
  c.stats.diseaseOutbreaks++;
  logEvent(engine, 'disease', `Disease outbreak in ${chosen}`);
  return true;
}

function diseaseTick(engine: TerrariumEngine): void {
  const c = engine.climate;
  const rng = engine.rng.climate;
  if (!c.disease) {
    const density = clamp(engine.plants.length / 80, 0.2, 1.4);
    if (rng.next() < 0.00055 * freqScale(engine) * density) startDisease(engine);
    return;
  }
  const disease = c.disease;
  disease.timeLeft -= 1;
  const hosts = engine.plants.filter((p) => p.species === disease.species);
  const dead: Plant[] = [];
  for (const p of hosts) {
    let neighbours = 0;
    for (const other of hosts) if (other.id !== p.id && Math.abs(other.baseX - p.baseX) < 32) neighbours++;
    const drain = disease.intensity * (0.0062 + neighbours * 0.0028) * (1.3 - p.health * 0.6);
    p.health -= drain;
    if (p.health <= 0.02) dead.push(p);
  }
  if (dead.length > 0) {
    c.stats.diseaseKills += dead.length;
    logEvent(engine, 'disease', `Disease kills ${dead.length} ${disease.species}`);
    killPlantsNow(engine, dead, 'disease');
  }
  if (disease.timeLeft <= 0 || hosts.length === 0) {
    logEvent(engine, 'disease', `${disease.species} outbreak burns out`);
    c.disease = null;
  }
}

const MIGRANT_SPECIES: PlantSpecies[] = ['grass', 'birch', 'aspen', 'wildflower', 'shrub', 'fern', 'moss'];

export function startMigrationPulse(engine: TerrariumEngine, species?: PlantSpecies): boolean {
  const c = engine.climate;
  if (c.migration) return false;
  const rng = engine.rng.climate;
  const chosen = species ?? MIGRANT_SPECIES[Math.floor(rng.next() * MIGRANT_SPECIES.length)];
  c.migration = { species: chosen, seedsLeft: 26 + Math.floor(rng.next() * 26), timer: 0 };
  c.stats.migrationPulses++;
  logEvent(engine, 'migration', `Migration pulse: ${chosen} seed blows in`);
  return true;
}

function migrationTick(engine: TerrariumEngine): void {
  const c = engine.climate;
  const rng = engine.rng.climate;
  if (!c.migration) {
    if (rng.next() < 0.0005 * freqScale(engine)) startMigrationPulse(engine);
    return;
  }
  const migration = c.migration;
  // Seeds arrive on the wind from the upwind edge over ~20 seconds.
  const dir = effectiveWind(engine) < 0 ? -1 : 1;
  const batch = Math.min(migration.seedsLeft, 2 + Math.floor(rng.next() * 3));
  for (let i = 0; i < batch; i++) {
    const fromEdge = rng.next() * rng.next() * engine.worldWidth * 0.75;
    const x = dir > 0 ? 6 + fromEdge : engine.worldWidth - 6 - fromEdge;
    depositImmigrantSeed(engine, x, migration.species, randomTraits(rng));
    c.stats.migrantSeeds++;
  }
  migration.seedsLeft -= batch;
  if (migration.seedsLeft <= 0) c.migration = null;
}

export function startAshFall(engine: TerrariumEngine): boolean {
  const c = engine.climate;
  if (c.ashTimeLeft > 0) return false;
  c.ashTimeLeft = 22 + engine.rng.climate.next() * 14;
  c.stats.ashFalls++;
  logEvent(engine, 'ash', 'Volcanic ash fall begins');
  return true;
}

function ashTick(engine: TerrariumEngine): void {
  const c = engine.climate;
  const rng = engine.rng.climate;
  if (c.ashTimeLeft <= 0) {
    if (rng.next() < 0.00022 * freqScale(engine)) startAshFall(engine);
    return;
  }
  c.ashTimeLeft -= 1;
  // Ash settles as sediment particles carrying char carbon + P-rich
  // mineral load (accounted external inputs); surface pH shifts up.
  for (let n = 0; n < 7 && engine.splashes.length < MAX_SPLASH; n++) {
    const organic = 0.05 + rng.next() * 0.05;
    const mineralN = 0.02 * NITROGEN_SHARE;
    const mineralP = 0.16 * PHOSPHORUS_SHARE * 3;
    engine.splashes.push({
      x: rng.next() * engine.worldWidth, y: -2 - rng.next() * 8,
      vx: effectiveWind(engine) * 0.18, vy: 11 + rng.next() * 6,
      life: 0, maxLife: 30, size: 0.9 * SCALE.particle,
      kind: 'ash', color: '#9a958c',
      material: Material.Sand, organic, mineralN, mineralP, water: 0,
    });
    engine.recordFluxKey('carbon.ashFall', 'carbon', organic, 'in');
    engine.recordFluxKey('nitrogen.ashFall', 'nitrogen', mineralN, 'in');
    engine.recordFluxKey('phosphorus.ashFall', 'phosphorus', mineralP, 'in');
  }
  for (let n = 0; n < 40; n++) {
    const col = Math.floor(rng.next() * engine.width);
    const sy = engine.surfaceY[col];
    if (sy >= engine.height) continue;
    const i = sy * engine.width + col;
    if (engine.material[i] === Material.Air || engine.material[i] === Material.Bedrock) continue;
    engine.phField[i] = clamp(engine.phField[i] + 0.012 * intensityScale(engine), 4, 8.5);
  }
  if (c.ashTimeLeft <= 0) logEvent(engine, 'ash', 'Ash fall ends; soil pH shifted');
}

// ---- Main climate update ----

/** Advance fronts (every fixed step) and disturbances (1s tick). */
export function updateClimate(engine: TerrariumEngine, dt: number): void {
  const c = engine.climate;
  c.frontTimeLeft -= dt;
  if (c.frontTimeLeft <= 0) pickNextFront(engine);
  const target = frontTarget(engine);
  const k = 1 - Math.exp(-dt / 4.5);
  c.rainMul = lerp(c.rainMul, target.rainMul, k);
  c.cloudOffset = lerp(c.cloudOffset, target.cloudOffset, k);
  c.tempOffsetC = lerp(c.tempOffsetC, target.tempOffsetC, k);
  c.windOffset = lerp(c.windOffset, target.windOffset, k);
  c.evapMul = lerp(c.evapMul, target.evapMul, k);

  c.tickTimer += dt;
  if (c.tickTimer < 1) return;
  c.tickTimer -= 1;
  // Char and disturbance gaps fade over a few hundred sim-seconds.
  const charDecay = Math.exp(-1 / 420);
  const gapDecay = Math.exp(-1 / 300);
  for (let x = 0; x < engine.width; x++) {
    if (engine.charField[x] > 0) engine.charField[x] *= charDecay;
    if (engine.disturbanceGapField[x] > 0) engine.disturbanceGapField[x] *= gapDecay;
  }
  windDamageTick(engine);
  windTransportTick(engine);
  fireTick(engine);
  floodScourTick(engine);
  temperatureDamageTick(engine);
  diseaseTick(engine);
  migrationTick(engine);
  ashTick(engine);
}
