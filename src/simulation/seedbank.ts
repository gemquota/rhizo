/**
 * Soil seed bank, parent-driven seed rain and recruitment (tranche 9A).
 *
 * Before 9A natural colonisation picked a species from soil organic /
 * light / water at a random column: composition was compositionally
 * frozen over 600 sim-seconds (every species persisted, trees barely
 * recruited, the plant cap filled with moss/grass). Now:
 *
 * - Mature plants produce seeds, paying carbon / nitrogen / phosphorus
 *   out of their own biomass and nutrient stores through named ledger
 *   fluxes (carbon|nitrogen|phosphorus.seedProduction, biomass
 *   .seedProduction out of the living-biomass sub-ledger). Seed number
 *   trades off against the heritable seedSize trait; pollinator-
 *   dependent species set far less seed when pollinators are scarce.
 * - Seeds disperse by a species kernel (wind / animal / gravity /
 *   water). The wind parameter biases wind-dispersed seed modestly
 *   downwind (full weather coupling is tranche 9B).
 * - Dispersed seeds enter a soil seed bank stored per grid column x
 *   species (640 x 16 cohorts in typed arrays; a cohort carries the
 *   count-weighted mean genome of its seeds, mean age and mean
 *   remaining dormancy). Bank mass is recomputed into budget storage,
 *   so the closed budgets include the bank.
 * - Bank seeds decay (to soil organic/N/P) and are predated by fauna
 *   (mostly respired, nutrients returned), and germinate only through
 *   moisture / light-gap / pH / temperature / season / disturbance
 *   gates. Natural colonisation is therefore primarily seed-bank /
 *   seed-rain driven; the old soil-condition species picker is gone.
 * - A tiny explicit background immigration (mean ~1 seed per 45
 *   sim-seconds at default seedDispersal in an established world,
 *   boosted x5 while fewer than 8 plants stand so Empty/Barren can
 *   colonise) is the only external seed source, accounted as
 *   *.seedImmigration inputs.
 * - Germination transfers the seed's mass into the seedling and draws
 *   the rest of its initial stocks from the soil (named
 *   *.seedGermination / *.seedlingUptake internal fluxes), so no
 *   seedling mass is created for free.
 * - Slot reservation keeps the plant cap from filling with ground
 *   cover: grass/moss germination and clonal spread stop well below
 *   the cap, while tree recruitment can use the last slots, so gaps
 *   left by tree death are contestable by tree seedlings.
 */
import type { TerrariumEngine } from './engine';
import { clamp, MAX_PLANTS, MAX_SPORES, SPECIES_TRAITS, TREE_SPECIES_SET } from './constants';
import { SPECIES_NITROGEN_SHARE, phResponseFor } from './chemistry';
import { spawnPlant } from './plants';
import {
  TRAIT_KEYS,
  blendTraits,
  centreTraits,
  hashedTraits,
  inheritTraits,
  randomTraits,
  traitsFromArray,
  traitsToArray,
  type PlantTraits,
} from './traits';
import {
  COLUMN_WIDTH,
  Material,
  SPECIES_CATALOG,
  type Plant,
  type PlantSpecies,
  type SeedBankStats,
} from './types';

export const SEED_SPECIES_ORDER: PlantSpecies[] = SPECIES_CATALOG.map((s) => s.id);
export const SEED_SPECIES_INDEX: Record<PlantSpecies, number> = Object.fromEntries(
  SEED_SPECIES_ORDER.map((species, i) => [species, i]),
) as Record<PlantSpecies, number>;
export const SEED_BANK_COLUMNS = 640;
export const SEED_BANK_COHORTS = SEED_BANK_COLUMNS * SEED_SPECIES_ORDER.length;
/** Max viable seeds held in one column x species cohort. */
export const SEED_BANK_COHORT_CAP = 36;
/** Background immigration: mean seconds per immigrant seed at
 * seedDispersal 52 in an established world (see header). */
export const IMMIGRATION_MEAN_INTERVAL = 45;

export type DispersalMode = 'wind' | 'animal' | 'gravity' | 'water';

export interface SeedProfile {
  mode: DispersalMode;
  /** Seeds/sec at maturity 1, health 1, preferred season, seedSize 1. */
  fecundity: number;
  /** Carbon per seed at seedSize 1, budget units. */
  seedCarbon: number;
  /** Maturity needed before seed production starts. */
  maturityThreshold: number;
  /** Mean dormancy after dispersal, sim-seconds. */
  dormancy: number;
  /** Decay timescale in the bank, sim-seconds. */
  longevity: number;
  /** 0..1 seed-set dependence on pollinator availability. */
  pollinatorDependence: number;
  /** 0..1 chance offspring genome mixes a second parent. */
  outcrossing: number;
  /** Germination temperature optimum, degC. */
  tempOptimum: number;
  /** Preferred seed-production season. */
  season: 'Spring' | 'Summer' | 'Autumn' | 'Any';
  /** Mean dispersal distance scale, world units. */
  dispersalScale: number;
}

export const SEED_PROFILES: Record<PlantSpecies, SeedProfile> = {
  oak: { mode: 'animal', fecundity: 0.034, seedCarbon: 0.09, maturityThreshold: 0.55, dormancy: 25, longevity: 260, pollinatorDependence: 0.05, outcrossing: 0.7, tempOptimum: 19, season: 'Autumn', dispersalScale: 16 },
  birch: { mode: 'wind', fecundity: 0.09, seedCarbon: 0.018, maturityThreshold: 0.5, dormancy: 12, longevity: 520, pollinatorDependence: 0, outcrossing: 0.8, tempOptimum: 17, season: 'Summer', dispersalScale: 34 },
  pine: { mode: 'wind', fecundity: 0.055, seedCarbon: 0.03, maturityThreshold: 0.55, dormancy: 35, longevity: 700, pollinatorDependence: 0, outcrossing: 0.7, tempOptimum: 16, season: 'Autumn', dispersalScale: 26 },
  willow: { mode: 'water', fecundity: 0.12, seedCarbon: 0.008, maturityThreshold: 0.5, dormancy: 2, longevity: 45, pollinatorDependence: 0.25, outcrossing: 0.8, tempOptimum: 18, season: 'Spring', dispersalScale: 22 },
  aspen: { mode: 'wind', fecundity: 0.08, seedCarbon: 0.012, maturityThreshold: 0.5, dormancy: 8, longevity: 180, pollinatorDependence: 0, outcrossing: 0.75, tempOptimum: 18, season: 'Spring', dispersalScale: 30 },
  shrub: { mode: 'animal', fecundity: 0.05, seedCarbon: 0.025, maturityThreshold: 0.5, dormancy: 20, longevity: 600, pollinatorDependence: 0.55, outcrossing: 0.8, tempOptimum: 19, season: 'Summer', dispersalScale: 18 },
  bush: { mode: 'animal', fecundity: 0.06, seedCarbon: 0.03, maturityThreshold: 0.5, dormancy: 18, longevity: 550, pollinatorDependence: 0.8, outcrossing: 0.85, tempOptimum: 20, season: 'Summer', dispersalScale: 20 },
  grass: { mode: 'wind', fecundity: 0.14, seedCarbon: 0.006, maturityThreshold: 0.45, dormancy: 10, longevity: 900, pollinatorDependence: 0, outcrossing: 0.5, tempOptimum: 20, season: 'Summer', dispersalScale: 18 },
  fern: { mode: 'wind', fecundity: 0.1, seedCarbon: 0.003, maturityThreshold: 0.45, dormancy: 6, longevity: 1000, pollinatorDependence: 0, outcrossing: 0, tempOptimum: 17, season: 'Any', dispersalScale: 24 },
  wildflower: { mode: 'animal', fecundity: 0.16, seedCarbon: 0.008, maturityThreshold: 0.4, dormancy: 10, longevity: 1300, pollinatorDependence: 0.9, outcrossing: 0.9, tempOptimum: 20, season: 'Summer', dispersalScale: 14 },
  vine: { mode: 'animal', fecundity: 0.045, seedCarbon: 0.035, maturityThreshold: 0.5, dormancy: 22, longevity: 650, pollinatorDependence: 0.5, outcrossing: 0.8, tempOptimum: 20, season: 'Autumn', dispersalScale: 18 },
  agave: { mode: 'animal', fecundity: 0.025, seedCarbon: 0.02, maturityThreshold: 0.7, dormancy: 16, longevity: 700, pollinatorDependence: 0.95, outcrossing: 0.9, tempOptimum: 26, season: 'Summer', dispersalScale: 12 },
  reed: { mode: 'water', fecundity: 0.1, seedCarbon: 0.01, maturityThreshold: 0.45, dormancy: 8, longevity: 500, pollinatorDependence: 0, outcrossing: 0.5, tempOptimum: 20, season: 'Summer', dispersalScale: 20 },
  anubias: { mode: 'water', fecundity: 0.04, seedCarbon: 0.015, maturityThreshold: 0.5, dormancy: 10, longevity: 600, pollinatorDependence: 0.2, outcrossing: 0.3, tempOptimum: 23, season: 'Any', dispersalScale: 10 },
  lily: { mode: 'water', fecundity: 0.05, seedCarbon: 0.025, maturityThreshold: 0.5, dormancy: 20, longevity: 700, pollinatorDependence: 0.75, outcrossing: 0.85, tempOptimum: 23, season: 'Summer', dispersalScale: 12 },
  moss: { mode: 'wind', fecundity: 0.12, seedCarbon: 0.0025, maturityThreshold: 0.45, dormancy: 4, longevity: 1200, pollinatorDependence: 0, outcrossing: 0, tempOptimum: 16, season: 'Any', dispersalScale: 20 },
};

/** Seed nutrient content: N+P mass per unit seed carbon (seeds are
 * nutrient-rich relative to tissue), split at the species tissue ratio. */
export const SEED_NUTRIENT_RATIO = 0.16;

export function seedMass(species: PlantSpecies, seedSize: number): { carbon: number; nitrogen: number; phosphorus: number } {
  const carbon = SEED_PROFILES[species].seedCarbon * seedSize;
  const nutrients = carbon * SEED_NUTRIENT_RATIO;
  const nShare = SPECIES_NITROGEN_SHARE[species];
  return { carbon, nitrogen: nutrients * nShare, phosphorus: nutrients * (1 - nShare) };
}

export function emptySeedStats(): SeedBankStats {
  const bySpecies = () =>
    Object.fromEntries(SEED_SPECIES_ORDER.map((s) => [s, 0])) as Record<PlantSpecies, number>;
  return {
    produced: 0,
    immigrated: 0,
    germinated: 0,
    decayed: 0,
    predated: 0,
    recruitments: 0,
    treeRecruitments: 0,
    treeDeaths: 0,
    extinctions: 0,
    recruitmentsBySpecies: bySpecies(),
    extinctionsBySpecies: bySpecies(),
    recentEvents: [],
    animalDispersed: 0,
    pollinatorSeedSet: 0,
  };
}

export function cohortIndex(col: number, species: PlantSpecies): number {
  return clamp(col, 0, SEED_BANK_COLUMNS - 1) * SEED_SPECIES_ORDER.length + SEED_SPECIES_INDEX[species];
}

export function cohortTraits(engine: TerrariumEngine, index: number): PlantTraits {
  return traitsFromArray(engine.seedBankTraits, index * TRAIT_KEYS.length);
}

function writeCohortTraits(engine: TerrariumEngine, index: number, traits: PlantTraits): void {
  const values = traitsToArray(traits);
  for (let i = 0; i < TRAIT_KEYS.length; i++) {
    engine.seedBankTraits[index * TRAIT_KEYS.length + i] = values[i];
  }
}

/**
 * Deposit seeds into the bank at a world x. Returns the accepted count
 * (cohort cap may refuse the excess; the caller accounts refused mass).
 * Merging blends genome / age / dormancy count-weighted.
 */
export function depositSeed(
  engine: TerrariumEngine,
  x: number,
  species: PlantSpecies,
  count: number,
  traits: PlantTraits,
  dormancy: number,
  parentId = 0,
): number {
  if (count <= 0) return 0;
  const col = engine.colAt(clamp(x, 1, engine.worldWidth - 2));
  const index = cohortIndex(col, species);
  const existing = engine.seedBankCount[index];
  const accepted = Math.min(count, Math.max(0, SEED_BANK_COHORT_CAP - existing));
  if (accepted <= 0) return 0;
  if (existing > 0) {
    writeCohortTraits(engine, index, blendTraits(cohortTraits(engine, index), existing, traits, accepted));
    engine.seedBankAge[index] = (engine.seedBankAge[index] * existing) / (existing + accepted);
    engine.seedBankDormancy[index] =
      (engine.seedBankDormancy[index] * existing + dormancy * accepted) / (existing + accepted);
    if (accepted >= existing) engine.seedBankParent[index] = parentId;
  } else {
    writeCohortTraits(engine, index, traits);
    engine.seedBankAge[index] = 0;
    engine.seedBankDormancy[index] = dormancy;
    engine.seedBankParent[index] = parentId;
  }
  engine.seedBankCount[index] = existing + accepted;
  return accepted;
}

/** Total seed-bank mass by resource, recomputed from cohort state. */
export function seedBankMass(engine: TerrariumEngine): { carbon: number; nitrogen: number; phosphorus: number; seeds: number } {
  let carbon = 0;
  let nitrogen = 0;
  let phosphorus = 0;
  let seeds = 0;
  for (let index = 0; index < SEED_BANK_COHORTS; index++) {
    const count = engine.seedBankCount[index];
    if (count <= 0) continue;
    const species = SEED_SPECIES_ORDER[index % SEED_SPECIES_ORDER.length];
    const seedSize = engine.seedBankTraits[index * TRAIT_KEYS.length + TRAIT_KEYS.indexOf('seedSize')];
    const mass = seedMass(species, seedSize || 1);
    carbon += count * mass.carbon;
    nitrogen += count * mass.nitrogen;
    phosphorus += count * mass.phosphorus;
    seeds += count;
  }
  return { carbon, nitrogen, phosphorus, seeds };
}

export function seedBankBySpecies(engine: TerrariumEngine): Record<PlantSpecies, number> {
  const out = Object.fromEntries(SEED_SPECIES_ORDER.map((s) => [s, 0])) as Record<PlantSpecies, number>;
  for (let index = 0; index < SEED_BANK_COHORTS; index++) {
    const count = engine.seedBankCount[index];
    if (count > 0) out[SEED_SPECIES_ORDER[index % SEED_SPECIES_ORDER.length]] += count;
  }
  return out;
}

function seasonOf(engine: TerrariumEngine): { name: 'Spring' | 'Summer' | 'Autumn' | 'Winter'; warmth: number } {
  const dayOfYear = Math.floor(engine.simTime * 1.8) % 365;
  if (dayOfYear < 91) return { name: 'Spring', warmth: 0.72 };
  if (dayOfYear < 182) return { name: 'Summer', warmth: 1.0 };
  if (dayOfYear < 273) return { name: 'Autumn', warmth: 0.65 };
  return { name: 'Winter', warmth: 0.35 };
}

function productionSeasonFactor(engine: TerrariumEngine, species: PlantSpecies): number {
  const profile = SEED_PROFILES[species];
  const season = seasonOf(engine).name;
  if (profile.season === 'Any') return season === 'Winter' ? 0.35 : 0.85;
  if (season === profile.season) return 1;
  if (season === 'Winter') return 0.06;
  return 0.4;
}

/** Pollinator availability 0..~1.25 from the slider and live pollinators. */
export function pollinatorAvailability(engine: TerrariumEngine): number {
  // Storm wind / heavy rain / cold ground the pollinators (9B), so
  // seed set of pollinator-dependent species falls in bad weather.
  return clamp(
    ((engine.params.pollinatorDensity / 55) * 0.7 + Math.min(1, engine.pollinators.length / 6) * 0.5)
      * engine.pollinatorFlightFactor(),
    0,
    1.25,
  );
}

/**
 * Seed production rate (seeds/sec) for a plant right now, before the
 * accumulator / affordability checks. Exported for tests and tuning.
 */
export function seedProductionRate(engine: TerrariumEngine, plant: Plant): number {
  const profile = SEED_PROFILES[plant.species];
  if (plant.maturity < profile.maturityThreshold || plant.health < 0.35) return 0;
  const maturityFactor = clamp(
    (plant.maturity - profile.maturityThreshold) / Math.max(0.05, 1 - profile.maturityThreshold),
    0.08,
    1,
  );
  // Mutualism is local and visible: pollinators actually working near
  // this plant raise its seed set beyond the background availability.
  let nearbyPollinators = 0;
  if (profile.pollinatorDependence > 0.3) {
    for (const pollinator of engine.pollinators) {
      if (Math.abs(pollinator.x - plant.baseX) < 26) nearbyPollinators++;
    }
  }
  const pollinatorFactor =
    1 -
    profile.pollinatorDependence +
    profile.pollinatorDependence *
      (pollinatorAvailability(engine) + Math.min(0.35, nearbyPollinators * 0.12));
  const lightFactor = clamp(0.25 + plant.interceptedLight * 0.95, 0.25, 1.1);
  const dispersalSlider = 0.75 + (engine.params.seedDispersal / 100) * 0.5;
  return (
    (profile.fecundity *
      maturityFactor *
      clamp(plant.health, 0, 1) *
      productionSeasonFactor(engine, plant.species) *
      pollinatorFactor *
      lightFactor *
      dispersalSlider) /
    Math.max(0.4, plant.traits.seedSize)
  );
}

/**
 * Sample a signed dispersal offset (world units) from the species
 * kernel. Wind mode is biased downwind by the wind parameter; animal
 * mode has occasional long jumps (more when robins/mammals are about);
 * gravity stays near the parent; water drifts toward wetter columns.
 */
export function sampleDispersalOffset(engine: TerrariumEngine, species: PlantSpecies, fromX = 160): number {
  const profile = SEED_PROFILES[species];
  const rng = engine.rng.plants;
  const scale = profile.dispersalScale * (0.55 + (engine.params.seedDispersal / 100) * 0.9);
  const gaussian = () => (rng.next() + rng.next() + rng.next() - 1.5) / 1.5; // -1..1
  switch (profile.mode) {
    case 'wind': {
      // Wind bites (9B): effective wind (slider + front) shifts the
      // kernel strongly downwind and widens it; at +/-100 the seed
      // shadow lands a full dispersal-scale downwind, in storms more.
      const wind = engine.effectiveWind();
      const windShift = (wind / 100) * scale * 1.55;
      const widen = 1 + Math.abs(wind) / 100 * 0.55;
      return gaussian() * scale * widen + windShift;
    }
    case 'animal': {
      const faunaBoost = engine.robins.length + engine.mammals.length > 0 ? 1.6 : 1;
      const longJump = rng.next() < 0.05 * faunaBoost;
      return gaussian() * scale * (longJump ? 3.2 : 1);
    }
    case 'gravity':
      return gaussian() * Math.min(6, scale * 0.35);
    case 'water': {
      const base = gaussian() * scale;
      const leftWet = engine.surfaceWaterAt(clamp(fromX - 24, 2, engine.worldWidth - 3));
      const rightWet = engine.surfaceWaterAt(clamp(fromX + 24, 2, engine.worldWidth - 3));
      const drift = clamp((rightWet - leftWet) * 2.2, -14, 14);
      return base + drift;
    }
  }
}

function nearestMate(engine: TerrariumEngine, plant: Plant): Plant | null {
  const profile = SEED_PROFILES[plant.species];
  let best: Plant | null = null;
  let bestDist = 100;
  for (const other of engine.plants) {
    if (other.id === plant.id || other.species !== plant.species) continue;
    if (other.maturity < profile.maturityThreshold || other.health < 0.3) continue;
    const dist = Math.abs(other.baseX - plant.baseX);
    if (dist < bestDist) {
      bestDist = dist;
      best = other;
    }
  }
  return best;
}

/** Return refused / wasted seed mass to the soil at x (internal flux). */
function wasteSeedMass(
  engine: TerrariumEngine,
  x: number,
  species: PlantSpecies,
  count: number,
  seedSize: number,
  fluxName: string,
): void {
  if (count <= 0) return;
  const mass = seedMass(species, seedSize);
  const ci = engine.cellIndexAt(clamp(x, 1, engine.worldWidth - 2), engine.surfaceAt(x) + 1);
  const cOver = engine.addToBlock(engine.organic, ci, count * mass.carbon);
  const nOver = engine.addToBlock(engine.nitrogen, ci, count * mass.nitrogen);
  const pOver = engine.addToBlock(engine.phosphorus, ci, count * mass.phosphorus);
  engine.recordFlux('carbon', fluxName, count * mass.carbon - cOver, 'internal');
  engine.recordFlux('nitrogen', fluxName, count * mass.nitrogen - nOver, 'internal');
  engine.recordFlux('phosphorus', fluxName, count * mass.phosphorus - pOver, 'internal');
  if (cOver > 0) engine.recordFlux('carbon', 'clampOverflow', cOver, 'out');
  if (nOver > 0) engine.recordFlux('nitrogen', 'clampOverflow', nOver, 'out');
  if (pOver > 0) engine.recordFlux('phosphorus', 'clampOverflow', pOver, 'out');
}

function produceSeeds(engine: TerrariumEngine, dt: number): void {
  const rng = engine.rng.plants;
  for (const plant of engine.plants) {
    const rate = seedProductionRate(engine, plant);
    if (rate <= 0) continue;
    plant.seedAccumulator = Math.min(6, plant.seedAccumulator + rate * dt);
    let owed = Math.floor(plant.seedAccumulator);
    if (owed <= 0) continue;
    owed = Math.min(owed, 4);
    const profile = SEED_PROFILES[plant.species];
    const mass = seedMass(plant.species, plant.traits.seedSize);
    // Affordability: keep a biomass reserve and pay N/P from stores
    // first, then buffers. Unaffordable seeds are simply not made.
    const reserve = SPECIES_TRAITS[plant.species].biomass * 0.07;
    const affordableByCarbon = Math.floor(Math.max(0, plant.biomass - reserve) / mass.carbon);
    const affordableByN = Math.floor((plant.nitrogenStore + plant.nitrogenBuffer) / Math.max(1e-9, mass.nitrogen));
    const affordableByP = Math.floor((plant.phosphorusStore + plant.phosphorusBuffer) / Math.max(1e-9, mass.phosphorus));
    const made = Math.min(owed, affordableByCarbon, affordableByN, affordableByP);
    plant.seedAccumulator -= owed;
    if (made <= 0) continue;

    plant.biomass -= made * mass.carbon;
    const deduct = (store: number, buffer: number, amount: number): [number, number] => {
      const fromStore = Math.min(store, amount);
      return [store - fromStore, buffer - Math.min(buffer, amount - fromStore)];
    };
    [plant.nitrogenStore, plant.nitrogenBuffer] = deduct(
      plant.nitrogenStore, plant.nitrogenBuffer, made * mass.nitrogen,
    );
    [plant.phosphorusStore, plant.phosphorusBuffer] = deduct(
      plant.phosphorusStore, plant.phosphorusBuffer, made * mass.phosphorus,
    );
    engine.recordFluxKey('carbon.seedProduction', 'carbon', made * mass.carbon, 'internal');
    engine.recordFluxKey('biomass.seedProduction', 'biomass', made * mass.carbon, 'out');
    engine.recordFluxKey('nitrogen.seedProduction', 'nitrogen', made * mass.nitrogen, 'internal');
    engine.recordFluxKey('phosphorus.seedProduction', 'phosphorus', made * mass.phosphorus, 'internal');
    engine.seedStats.produced += made;
    if (profile.mode === 'animal') engine.seedStats.animalDispersed += made;
    if (profile.pollinatorDependence > 0.3) engine.seedStats.pollinatorSeedSet += made;

    const mate = profile.outcrossing > 0 ? nearestMate(engine, plant) : null;
    const mixChance =
      profile.outcrossing *
      (profile.pollinatorDependence > 0.3 ? clamp(pollinatorAvailability(engine), 0, 1) : 0.85);
    for (let i = 0; i < made; i++) {
      const mixing = mate !== null && rng.next() < mixChance;
      const offspring = inheritTraits(rng, plant.traits, mixing ? mate.traits : null, 1);
      const landingX = clamp(
        plant.baseX + sampleDispersalOffset(engine, plant.species, plant.baseX),
        3,
        engine.worldWidth - 4,
      );
      const dormancy = profile.dormancy * (0.5 + rng.next());
      const accepted = depositSeed(engine, landingX, plant.species, 1, offspring, dormancy, plant.id);
      if (accepted < 1) {
        wasteSeedMass(engine, landingX, plant.species, 1 - accepted, offspring.seedSize, 'seedRainWastage');
      }
      // Render-only seed-rain particle (mass already banked above).
      if (engine.spores.length < MAX_SPORES && rng.next() < 0.1) {
        engine.spores.push({
          x: plant.baseX,
          y: Math.max(18, plant.baseY - Math.max(4, plant.canopyHeight * 0.7)),
          vx: engine.getWindAt(plant.baseY) * 0.4 + (rng.next() - 0.5) * 3,
          vy: 1.5,
          life: 0,
          maxLife: 14,
          size: 0.8,
          kind: 'seed',
          species: plant.species,
          banked: true,
        });
      }
    }
  }
}

const IMMIGRANT_SPECIES: Array<[PlantSpecies, number]> = [
  ['moss', 0.34],
  ['grass', 0.24],
  ['wildflower', 0.14],
  ['fern', 0.1],
  ['birch', 0.07],
  ['shrub', 0.05],
  ['reed', 0.06],
];

/** Deposit one externally-sourced seed (immigration / legacy particle). */
export function depositImmigrantSeed(
  engine: TerrariumEngine,
  x: number,
  species: PlantSpecies,
  traits: PlantTraits,
): void {
  const accepted = depositSeed(
    engine, x, species, 1, traits, SEED_PROFILES[species].dormancy * 0.5, 0,
  );
  const mass = seedMass(species, traits.seedSize);
  engine.recordFluxKey('carbon.seedImmigration', 'carbon', mass.carbon, 'in');
  engine.recordFluxKey('nitrogen.seedImmigration', 'nitrogen', mass.nitrogen, 'in');
  engine.recordFluxKey('phosphorus.seedImmigration', 'phosphorus', mass.phosphorus, 'in');
  engine.seedStats.immigrated += 1;
  if (accepted < 1) {
    wasteSeedMass(engine, x, species, 1 - accepted, traits.seedSize, 'seedRainWastage');
  }
}

function backgroundImmigration(engine: TerrariumEngine, dt: number): void {
  const rng = engine.rng.plants;
  if (engine.params.seedDispersal <= 0) return; // slider at zero: no immigration
  const boost = engine.plants.length < 8 ? 5 : 1;
  const rate =
    (boost * (0.12 + engine.params.seedDispersal / 58)) / IMMIGRATION_MEAN_INTERVAL;
  if (rng.next() >= rate * dt) return;
  let pick = rng.next();
  let species: PlantSpecies = 'moss';
  for (const [candidate, weight] of IMMIGRANT_SPECIES) {
    if (pick < weight) {
      species = candidate;
      break;
    }
    pick -= weight;
  }
  // Wind-borne seed accumulates in moist hollows: sample a few landing
  // columns and keep the wettest soil surface.
  const windBias = engine.effectiveWind() * 0.55;
  let bestX = clamp(10 + rng.next() * (engine.worldWidth - 20) + windBias, 8, engine.worldWidth - 9);
  let bestScore = -1;
  for (let i = 0; i < 4; i++) {
    const x = clamp(8 + rng.next() * (engine.worldWidth - 16) + windBias, 8, engine.worldWidth - 9);
    const ci = engine.cellIndexAt(x, engine.surfaceAt(x) + 1);
    const soilBonus =
      engine.material[ci] !== Material.Air && engine.material[ci] !== Material.Bedrock ? 0.5 : 0;
    const score = engine.moisture[ci] + soilBonus + engine.surfaceWaterAt(x) * 0.05;
    if (score > bestScore) {
      bestScore = score;
      bestX = x;
    }
  }
  depositImmigrantSeed(engine, bestX, species, randomTraits(rng));
}

function decayAndPredation(engine: TerrariumEngine, dt: number): void {
  const predationPressure = clamp(
    (engine.robins.length * 0.5 + engine.mammals.length + engine.arthropods.length * 0.05 + engine.slugs.length * 0.1) / 8,
    0,
    1.5,
  );
  const seasonWarmth = seasonOf(engine).warmth;
  let decayCarbon = 0;
  let decayNitrogen = 0;
  let decayPhosphorus = 0;
  let predCarbonSoil = 0;
  let predCarbonRespired = 0;
  let predNitrogen = 0;
  let predPhosphorus = 0;
  let overflowCarbon = 0;
  let overflowNitrogen = 0;
  let overflowPhosphorus = 0;

  for (let index = 0; index < SEED_BANK_COHORTS; index++) {
    const count = engine.seedBankCount[index];
    if (count <= 0) continue;
    const col = Math.floor(index / SEED_SPECIES_ORDER.length);
    const species = SEED_SPECIES_ORDER[index % SEED_SPECIES_ORDER.length];
    const profile = SEED_PROFILES[species];
    const surfaceRow = engine.surfaceY[col];
    const ci = clamp(surfaceRow + 2, 0, engine.height - 1) * engine.width + col;
    const moisture = engine.moisture[ci];

    engine.seedBankAge[index] += dt;
    engine.seedBankDormancy[index] = Math.max(
      0,
      engine.seedBankDormancy[index] - dt * (0.55 + moisture * 0.7) * (0.6 + seasonWarmth * 0.6),
    );

    const decayRate = (0.55 + moisture * 0.8) * (0.6 + seasonWarmth * 0.6) / profile.longevity;
    const seedSize = engine.seedBankTraits[index * TRAIT_KEYS.length + TRAIT_KEYS.indexOf('seedSize')] || 1;
    const predationRate =
      predationPressure *
      (profile.mode === 'animal' ? 0.00055 : 0.00018) *
      (0.5 + seedSize * 0.7);
    let decayed = count * (1 - Math.exp(-decayRate * dt));
    let predated = (count - decayed) * (1 - Math.exp(-predationRate * dt));
    let remaining = count - decayed - predated;
    if (remaining < 0.02) {
      decayed += remaining;
      remaining = 0;
    }
    if (decayed + predated <= 0) continue;
    engine.seedBankCount[index] = remaining;
    engine.seedStats.decayed += decayed;
    engine.seedStats.predated += predated;

    const mass = seedMass(species, seedSize);
    const addSoil = (field: Float32Array, amount: number): number =>
      amount > 0 ? engine.addToBlock(field, ci, amount) : 0;
    // Decay returns everything to the soil; predation respires most
    // carbon through fauna and returns the rest plus nutrients.
    const decayC = decayed * mass.carbon;
    const decayN = decayed * mass.nitrogen;
    const decayP = decayed * mass.phosphorus;
    overflowCarbon += addSoil(engine.organic, decayC);
    overflowNitrogen += addSoil(engine.nitrogen, decayN);
    overflowPhosphorus += addSoil(engine.phosphorus, decayP);
    decayCarbon += decayC;
    decayNitrogen += decayN;
    decayPhosphorus += decayP;

    const predC = predated * mass.carbon;
    const predN = predated * mass.nitrogen;
    const predP = predated * mass.phosphorus;
    overflowCarbon += addSoil(engine.organic, predC * 0.3);
    overflowNitrogen += addSoil(engine.nitrogen, predN);
    overflowPhosphorus += addSoil(engine.phosphorus, predP);
    predCarbonSoil += predC * 0.3;
    predCarbonRespired += predC * 0.7;
    predNitrogen += predN;
    predPhosphorus += predP;
  }

  engine.recordFluxKey('carbon.seedDecay', 'carbon', Math.max(0, decayCarbon - overflowCarbon), 'internal');
  engine.recordFluxKey('nitrogen.seedDecay', 'nitrogen', Math.max(0, decayNitrogen - overflowNitrogen), 'internal');
  engine.recordFluxKey('phosphorus.seedDecay', 'phosphorus', Math.max(0, decayPhosphorus - overflowPhosphorus), 'internal');
  engine.recordFluxKey('carbon.seedPredation', 'carbon', predCarbonSoil, 'internal');
  engine.recordFluxKey('carbon.seedPredationRespiration', 'carbon', predCarbonRespired, 'out');
  engine.recordFluxKey('nitrogen.seedPredation', 'nitrogen', predNitrogen, 'internal');
  engine.recordFluxKey('phosphorus.seedPredation', 'phosphorus', predPhosphorus, 'internal');
  if (overflowCarbon > 0) engine.recordFluxKey('carbon.clampOverflow', 'carbon', overflowCarbon, 'out');
  if (overflowNitrogen > 0) engine.recordFluxKey('nitrogen.clampOverflow', 'nitrogen', overflowNitrogen, 'out');
  if (overflowPhosphorus > 0) engine.recordFluxKey('phosphorus.clampOverflow', 'phosphorus', overflowPhosphorus, 'out');

  const gapDecay = Math.exp(-dt / 180);
  for (let x = 0; x < engine.gapField.length; x++) engine.gapField[x] *= gapDecay;
}

/**
 * Germination suitability 0..1 at a world x for a species/genome:
 * moisture, surface water, light-gap, pH, temperature, season,
 * substrate and disturbance gates multiplied together. Exported for
 * tests; 0 means a hard gate is shut.
 */
export function germinationSuitability(
  engine: TerrariumEngine,
  species: PlantSpecies,
  x: number,
  traits: PlantTraits,
): number {
  const speciesTraits = SPECIES_TRAITS[species];
  const profile = SEED_PROFILES[species];
  const sy = engine.surfaceAt(x);
  if (sy >= engine.worldHeight - 6 || sy < engine.worldHeight * 0.15) return 0;
  const col = engine.colAt(x);
  const ci = engine.cellIndexAt(x, sy + 1);
  const material = engine.material[ci];
  const sw = engine.surfaceWaterAt(x);
  const aboveCi = engine.cellIndexAt(x, Math.max(0, sy - 1));
  const moisture = Math.max(engine.moisture[ci], engine.moisture[aboveCi] * 0.85, clamp(sw / 3, 0, 1));
  const organic = engine.organic[ci];
  const groundLight = engine.groundLightAt(x);
  const gap = engine.gapField[col] ?? 0;

  const isAquatic = species === 'anubias' || species === 'lily';
  if (isAquatic && sw < (species === 'lily' ? 1.6 : 1.1)) return 0;
  if (species === 'reed' && sw < 0.2 && moisture < 0.55) return 0;
  if (!isAquatic && species !== 'reed') {
    if (sw > (species === 'willow' ? 4.2 : 2.6)) return 0;
  }
  // Substrate: moss/fern spores can start on bare rock; the rest need soil.
  if (material === Material.Bedrock && species !== 'moss' && species !== 'fern') return 0;
  if (material === Material.Air) return 0;

  const waterNeed = clamp(speciesTraits.waterNeed - traits.droughtToleranceOffset, 0.05, 1);
  const moistureMin = species === 'moss' ? 0.16 : isAquatic || species === 'reed' ? 0.4 : 0.24 + waterNeed * 0.18;
  if (moisture < moistureMin) return 0;
  const moistureFactor = clamp(1 - Math.abs(moisture - (waterNeed + 0.1)) / 0.62, 0.08, 1);

  const shadeTolerance = clamp(speciesTraits.shadeTolerance + traits.shadeToleranceOffset, 0, 1);
  const lightNeed = speciesTraits.lightNeed * (1.15 - shadeTolerance * 0.65);
  let lightFactor = clamp((groundLight + 0.14 + gap * 0.35) / (lightNeed + 0.3), 0.04, 1);
  if (shadeTolerance > 0.75) lightFactor = Math.max(lightFactor, 0.72);

  const phFactor = 0.2 + 0.8 * phResponseFor(
    speciesTraits.phOptimum + traits.phOptimumOffset,
    speciesTraits.phTolerance,
    engine.phField[ci],
  );

  const season = seasonOf(engine);
  const tempC = engine.effectiveTemperatureC() * (0.86 + season.warmth * 0.22);
  const tempFactor = Math.exp(-Math.pow((tempC - profile.tempOptimum) / 10, 2));
  const seasonFactor =
    season.name === 'Spring' ? 1
    : season.name === 'Summer' ? 0.85
    : season.name === 'Autumn' ? 0.5
    : species === 'moss' || species === 'fern' ? 0.4 : 0.12;

  const organicFactor =
    species === 'moss' ? (organic < 0.45 ? 1 : 0.7)
    : TREE_SPECIES_SET.has(species) || species === 'shrub' || species === 'bush'
      ? clamp(organic / 0.3, 0.12, 1)
      : clamp(0.4 + organic * 0.8, 0.2, 1);

  const disturbanceFactor = 1 + gap * (0.25 + speciesTraits.lightNeed * 0.9);
  const seedSizeFactor = clamp(
    0.82 + 0.24 * (traits.seedSize - 1) + (groundLight < lightNeed ? 0.22 * (traits.seedSize - 1) : 0),
    0.55,
    1.35,
  );

  return clamp(
    moistureFactor * lightFactor * phFactor * tempFactor * seasonFactor * organicFactor *
      disturbanceFactor * seedSizeFactor,
    0,
    1,
  );
}

function speciesSlotOpen(engine: TerrariumEngine, species: PlantSpecies, counts: Record<PlantSpecies, number>): boolean {
  const total = engine.plants.length;
  if (total >= MAX_PLANTS - 2) return false;
  if (species === 'grass' || species === 'moss') {
    if (counts[species] >= 16) return false;
    if (total >= MAX_PLANTS - 26 && counts[species] >= 10) return false;
  } else if (species === 'fern') {
    if (counts.fern >= 14 || total >= MAX_PLANTS - 14) return false;
  } else if (species === 'wildflower') {
    if (counts.wildflower >= 16 || total >= MAX_PLANTS - 14) return false;
  } else if (species === 'reed' || species === 'anubias' || species === 'lily') {
    if (counts[species] >= (species === 'reed' ? 12 : 10) || total >= MAX_PLANTS - 12) return false;
  } else if (TREE_SPECIES_SET.has(species)) {
    if (counts[species] >= 8) return false;
  } else if (counts[species] >= 14 || total >= MAX_PLANTS - 8) {
    return false;
  }
  return true;
}

function spacingOpen(engine: TerrariumEngine, species: PlantSpecies, x: number): boolean {
  const isTree = TREE_SPECIES_SET.has(species);
  for (const plant of engine.plants) {
    const dist = Math.abs(plant.baseX - x);
    if (dist < (species === 'moss' || species === 'grass' ? 1.6 : 2.4)) return false;
    if (plant.species === species) {
      const minSame = isTree ? 19 : species === 'shrub' || species === 'bush' ? 11 : 5.5;
      if (dist < minSame) return false;
    }
    if (isTree && TREE_SPECIES_SET.has(plant.species) && dist < 17) return false;
  }
  return true;
}

/** Draw mass from soil blocks around x; returns mass actually taken. */
function drawFromSoil(engine: TerrariumEngine, field: Float32Array, x: number, wanted: number): number {
  let taken = 0;
  for (const offset of [0, -3, 3, -6, 6, -9, 9]) {
    if (taken >= wanted) break;
    const cx = clamp(x + offset, 2, engine.worldWidth - 3);
    const ci = engine.cellIndexAt(cx, engine.surfaceAt(cx) + 2);
    taken += engine.takeFromBlock(field, ci, wanted - taken);
  }
  return taken;
}

/**
 * Germinate one banked seed: spawn the seedling and reconcile its
 * initial stocks against the seed mass plus soil draw, so every unit
 * is sourced. Returns the plant or null.
 */
function germinateSeed(
  engine: TerrariumEngine,
  index: number,
  species: PlantSpecies,
  x: number,
): Plant | null {
  const traits = cohortTraits(engine, index);
  const parentId = engine.seedBankParent[index];
  // Decay removes expected fractions, so a viable cohort may hold a
  // fraction of a seed-equivalent; germination consumes what is there
  // and the soil draw makes up the seedling's remaining stocks.
  const consumed = Math.min(1, engine.seedBankCount[index]);
  const fullMass = seedMass(species, traits.seedSize);
  const mass = {
    carbon: fullMass.carbon * consumed,
    nitrogen: fullMass.nitrogen * consumed,
    phosphorus: fullMass.phosphorus * consumed,
  };
  const scale = clamp(0.84 + 0.26 * traits.seedSize + (engine.rng.plants.next() - 0.5) * 0.12, 0.7, 1.3);
  const plant = spawnPlant(engine, x, species, 0.04, scale, 'seed', traits);
  if (!plant) return null;
  engine.seedBankCount[index] -= consumed;
  if (parentId > 0) plant.motherId = parentId;

  // Carbon: seed reserve first, remainder drawn from soil organic
  // (mycorrhizal / litter subsidy); shortfall scales the seedling down.
  const carbonFromSeed = Math.min(plant.biomass, mass.carbon);
  const carbonWanted = plant.biomass - carbonFromSeed;
  const carbonFromSoil = carbonWanted > 0 ? drawFromSoil(engine, engine.organic, x, carbonWanted) : 0;
  plant.biomass = carbonFromSeed + carbonFromSoil;
  plant.nitrogenStore = plant.biomass * 0.035 * SPECIES_NITROGEN_SHARE[species];
  plant.phosphorusStore = plant.biomass * 0.035 * (1 - SPECIES_NITROGEN_SHARE[species]);
  engine.recordFluxKey('carbon.seedGermination', 'carbon', carbonFromSeed, 'internal');
  engine.recordFluxKey('biomass.seedGermination', 'biomass', carbonFromSeed, 'in');
  if (carbonFromSoil > 0) {
    engine.recordFluxKey('carbon.seedlingSoilSubsidy', 'carbon', carbonFromSoil, 'internal');
    engine.recordFluxKey('biomass.seedlingSoilSubsidy', 'biomass', carbonFromSoil, 'in');
  }
  if (mass.carbon > carbonFromSeed) {
    // Seed reserve beyond the seedling's tissue returns to the soil.
    const excess = mass.carbon - carbonFromSeed;
    const ci = engine.cellIndexAt(x, engine.surfaceAt(x) + 1);
    const overflow = engine.addToBlock(engine.organic, ci, excess);
    engine.recordFluxKey('carbon.seedGermination', 'carbon', excess - overflow, 'internal');
    if (overflow > 0) engine.recordFluxKey('carbon.clampOverflow', 'carbon', overflow, 'out');
  }

  // Nutrients: seed content first, then soil uptake; buffers scale to
  // what was actually sourced.
  const nitrogenWanted = plant.nitrogenBuffer + plant.nitrogenStore;
  const phosphorusWanted = plant.phosphorusBuffer + plant.phosphorusStore;
  const nitrogenFromSeed = Math.min(nitrogenWanted, mass.nitrogen);
  const phosphorusFromSeed = Math.min(phosphorusWanted, mass.phosphorus);
  const nitrogenFromSoil = drawFromSoil(engine, engine.nitrogen, x, nitrogenWanted - nitrogenFromSeed);
  const phosphorusFromSoil = drawFromSoil(engine, engine.phosphorus, x, phosphorusWanted - phosphorusFromSeed);
  const nitrogenTotal = nitrogenFromSeed + nitrogenFromSoil;
  const phosphorusTotal = phosphorusFromSeed + phosphorusFromSoil;
  plant.nitrogenStore = Math.min(plant.nitrogenStore, nitrogenTotal * 0.25);
  plant.nitrogenBuffer = Math.max(0, nitrogenTotal - plant.nitrogenStore);
  plant.phosphorusStore = Math.min(plant.phosphorusStore, phosphorusTotal * 0.25);
  plant.phosphorusBuffer = Math.max(0, phosphorusTotal - plant.phosphorusStore);
  engine.recordFluxKey('nitrogen.seedGermination', 'nitrogen', nitrogenFromSeed, 'internal');
  engine.recordFluxKey('phosphorus.seedGermination', 'phosphorus', phosphorusFromSeed, 'internal');
  if (nitrogenFromSoil > 0) engine.recordFluxKey('nitrogen.seedlingUptake', 'nitrogen', nitrogenFromSoil, 'internal');
  if (phosphorusFromSoil > 0) engine.recordFluxKey('phosphorus.seedlingUptake', 'phosphorus', phosphorusFromSoil, 'internal');
  if (mass.nitrogen > nitrogenFromSeed) {
    const excess = mass.nitrogen - nitrogenFromSeed;
    const ci = engine.cellIndexAt(x, engine.surfaceAt(x) + 1);
    const overflow = engine.addToBlock(engine.nitrogen, ci, excess);
    engine.recordFluxKey('nitrogen.seedGermination', 'nitrogen', excess - overflow, 'internal');
    if (overflow > 0) engine.recordFluxKey('nitrogen.clampOverflow', 'nitrogen', overflow, 'out');
  }
  if (mass.phosphorus > phosphorusFromSeed) {
    const excess = mass.phosphorus - phosphorusFromSeed;
    const ci = engine.cellIndexAt(x, engine.surfaceAt(x) + 1);
    const overflow = engine.addToBlock(engine.phosphorus, ci, excess);
    engine.recordFluxKey('phosphorus.seedGermination', 'phosphorus', excess - overflow, 'internal');
    if (overflow > 0) engine.recordFluxKey('phosphorus.clampOverflow', 'phosphorus', overflow, 'out');
  }

  // Water buffer drawn from surface water / soil moisture.
  const col = engine.colAt(x);
  const fromSurface = Math.min(engine.surfaceWater[col] * COLUMN_WIDTH, plant.waterBuffer);
  engine.surfaceWater[col] -= fromSurface / COLUMN_WIDTH;
  const fromSoil = drawFromSoil(engine, engine.moisture, x, plant.waterBuffer - fromSurface);
  plant.waterBuffer = fromSurface + fromSoil;
  if (plant.waterBuffer > 0) {
    engine.recordFluxKey('water.seedlingUptake', 'water', plant.waterBuffer, 'internal');
  }

  plant.health = clamp(0.82 + 0.14 * traits.seedSize, 0.8, 0.98);
  engine.seedStats.germinated += 1;
  engine.seedStats.recruitments += 1;
  // Recovery evidence (9B): recruitment inside a windthrow/fire/flood gap.
  if ((engine.disturbanceGapField[engine.colAt(x)] ?? 0) > 0.22) {
    engine.climate.stats.gapRecruitments++;
  }
  engine.seedStats.recruitmentsBySpecies[species] += 1;
  if (TREE_SPECIES_SET.has(species)) engine.seedStats.treeRecruitments += 1;
  engine.seedStats.recentEvents.push({ t: engine.simTime, type: 'recruitment', species, x: plant.baseX });
  if (engine.seedStats.recentEvents.length > 24) engine.seedStats.recentEvents.shift();
  return plant;
}

function germinateFromBank(engine: TerrariumEngine): void {
  if (engine.plants.length >= MAX_PLANTS - 2) return;
  const counts = Object.fromEntries(SEED_SPECIES_ORDER.map((s) => [s, 0])) as Record<PlantSpecies, number>;
  for (const plant of engine.plants) counts[plant.species]++;

  // Weighted reservoir (A-ES keys) over viable cohorts in one scan:
  // weight = sqrt(count) x suitability x species priority. Keep the
  // best few candidates and try them in key order.
  interface Candidate { index: number; species: PlantSpecies; x: number; suitability: number; key: number }
  const candidates: Candidate[] = [];
  const rng = engine.rng.plants;
  for (let index = 0; index < SEED_BANK_COHORTS; index++) {
    const count = engine.seedBankCount[index];
    if (count < 0.3 || engine.seedBankDormancy[index] > 0) continue;
    const species = SEED_SPECIES_ORDER[index % SEED_SPECIES_ORDER.length];
    if (!speciesSlotOpen(engine, species, counts)) continue;
    const col = Math.floor(index / SEED_SPECIES_ORDER.length);
    const x = col * 0.5 + 0.25;
    const traits = cohortTraits(engine, index);
    const suitability = germinationSuitability(engine, species, x, traits);
    if (suitability < 0.04) continue;
    const priority = TREE_SPECIES_SET.has(species)
      ? engine.plants.length > 60 ? 3.4 : 2.2
      : species === 'grass' || species === 'moss'
        ? engine.plants.length > 70 ? 0.5 : 0.8
        : 1.1;
    const weight = Math.sqrt(count) * suitability * priority;
    const key = Math.pow(Math.max(1e-12, rng.next()), 1 / Math.max(1e-6, weight));
    if (candidates.length < 14) {
      candidates.push({ index, species, x, suitability, key });
    } else {
      let worst = 0;
      for (let i = 1; i < candidates.length; i++) if (candidates[i].key < candidates[worst].key) worst = i;
      if (key > candidates[worst].key) candidates[worst] = { index, species, x, suitability, key };
    }
  }
  candidates.sort((a, b) => b.key - a.key);

  const maxRecruits = engine.plants.length < 70 ? 4 : 2;
  let recruited = 0;
  for (const candidate of candidates) {
    if (recruited >= maxRecruits || engine.plants.length >= MAX_PLANTS - 2) break;
    if (engine.seedBankCount[candidate.index] < 0.3) continue;
    if (!speciesSlotOpen(engine, candidate.species, counts)) continue;
    if (!spacingOpen(engine, candidate.species, candidate.x)) continue;
    if (rng.next() > clamp(candidate.suitability * 1.6, 0.04, 0.95)) continue;
    const plant = germinateSeed(engine, candidate.index, candidate.species, candidate.x);
    if (plant) {
      recruited++;
      counts[candidate.species]++;
    }
  }
}

/** One seed-bank tick: production, immigration, decay, germination. */
export function updateSeedBank(engine: TerrariumEngine, dt: number): void {
  produceSeeds(engine, dt);
  backgroundImmigration(engine, dt);
  decayAndPredation(engine, dt);
  germinateFromBank(engine);
}

/**
 * Initial seed bank for a preset: seeds shed by the standing flora
 * (the prior forest), plus a pioneer bank on Fresh Bedrock. Empty
 * World starts with no bank — immigration only. Called during preset
 * construction with the ledger inactive, so the bank is initial
 * storage. Uses the plants RNG stream (deterministic per seed).
 */
export function initialiseSeedBank(engine: TerrariumEngine, preset: string): void {
  engine.seedBankCount.fill(0);
  engine.seedBankAge.fill(0);
  engine.seedBankDormancy.fill(0);
  engine.seedBankTraits.fill(0);
  engine.seedBankParent.fill(0);
  engine.gapField.fill(0);
  engine.seedStats = emptySeedStats();
  if (preset === 'empty') return;
  const rng = engine.rng.plants;
  for (const plant of engine.plants) {
    const n = TREE_SPECIES_SET.has(plant.species) ? 14
      : plant.species === 'grass' || plant.species === 'moss' ? 16 : 10;
    for (let i = 0; i < n; i++) {
      const offspring = inheritTraits(rng, plant.traits, null, 1);
      const x = clamp(
        plant.baseX + sampleDispersalOffset(engine, plant.species, plant.baseX),
        3,
        engine.worldWidth - 4,
      );
      depositSeed(
        engine, x, plant.species, 1, offspring,
        SEED_PROFILES[plant.species].dormancy * rng.next(), plant.id,
      );
    }
  }
  if (preset === 'barren') {
    const pioneers: Array<[PlantSpecies, number]> = [
      ['moss', 42], ['grass', 26], ['wildflower', 12], ['fern', 8], ['birch', 6],
    ];
    for (const [species, n] of pioneers) {
      for (let i = 0; i < n; i++) {
        const x = 8 + rng.next() * (engine.worldWidth - 16);
        depositSeed(
          engine, x, species, 1, randomTraits(rng),
          SEED_PROFILES[species].dormancy * rng.next(), 0,
        );
      }
    }
  }
}

/**
 * Synthesise a seed bank from standing plants for pre-9A snapshot
 * migration. Hash-based (no RNG stream consumption, so the saved RNG
 * sequence is preserved). Returns bank mass so the caller can add it
 * to the ledger's initial storage and keep budgets closed.
 */
export function synthesiseSeedBankFromPlants(
  engine: TerrariumEngine,
): { carbon: number; nitrogen: number; phosphorus: number } {
  engine.seedBankCount.fill(0);
  engine.seedBankAge.fill(0);
  engine.seedBankDormancy.fill(0);
  engine.seedBankTraits.fill(0);
  engine.seedBankParent.fill(0);
  engine.gapField.fill(0);
  engine.seedStats = emptySeedStats();
  for (const plant of engine.plants) {
    const n = TREE_SPECIES_SET.has(plant.species) ? 14
      : plant.species === 'grass' || plant.species === 'moss' ? 16 : 10;
    for (let i = 0; i < n; i++) {
      const traits = hashedTraits(plant.id * 31 + i, SEED_SPECIES_INDEX[plant.species] + 7);
      // Blend toward the parent genome so the bank resembles the stand.
      const offspring = blendTraits(plant.traits, 0.75, traits, 0.25);
      const spread = SEED_PROFILES[plant.species].dispersalScale;
      const offset = (hashedTraits(plant.id + i * 101, 3).growthRate - 1) * spread * 2.4;
      const x = clamp(plant.baseX + offset, 3, engine.worldWidth - 4);
      depositSeed(
        engine, x, plant.species, 1, offspring,
        SEED_PROFILES[plant.species].dormancy * 0.5, plant.id,
      );
    }
  }
  const mass = seedBankMass(engine);
  return { carbon: mass.carbon, nitrogen: mass.nitrogen, phosphorus: mass.phosphorus };
}

/** Serialisable seed-bank state for snapshot v5 (sparse cohorts). */
export function serialiseSeedBank(engine: TerrariumEngine): {
  entries: number[][];
  stats: SeedBankStats;
  gap: number[];
} {
  const round = (v: number) => Math.round(v * 10000) / 10000;
  const entries: number[][] = [];
  for (let index = 0; index < SEED_BANK_COHORTS; index++) {
    const count = engine.seedBankCount[index];
    if (count <= 0) continue;
    entries.push([
      index,
      round(count),
      round(engine.seedBankAge[index]),
      round(engine.seedBankDormancy[index]),
      engine.seedBankParent[index],
      ...traitsToArray(cohortTraits(engine, index)).map(round),
    ]);
  }
  return {
    entries,
    stats: JSON.parse(JSON.stringify(engine.seedStats)) as SeedBankStats,
    gap: Array.from(engine.gapField, round),
  };
}

/** Restore serialised seed-bank state. Throws on corrupt entries. */
export function restoreSeedBank(
  engine: TerrariumEngine,
  data: { entries: unknown; stats?: unknown; gap?: unknown },
): void {
  if (!Array.isArray(data.entries)) throw new Error('Snapshot seed bank is corrupt');
  engine.seedBankCount.fill(0);
  engine.seedBankAge.fill(0);
  engine.seedBankDormancy.fill(0);
  engine.seedBankTraits.fill(0);
  engine.seedBankParent.fill(0);
  engine.gapField.fill(0);
  for (const entry of data.entries) {
    if (!Array.isArray(entry) || entry.length < 5 + TRAIT_KEYS.length) {
      throw new Error('Snapshot seed bank entry is corrupt');
    }
    const [index, count, age, dormancy, parent, ...traitValues] = entry as number[];
    if (
      !Number.isInteger(index) || index < 0 || index >= SEED_BANK_COHORTS ||
      ![count, age, dormancy, ...traitValues].every((v) => Number.isFinite(v))
    ) {
      throw new Error('Snapshot seed bank entry is corrupt');
    }
    engine.seedBankCount[index] = Math.max(0, count);
    engine.seedBankAge[index] = Math.max(0, age);
    engine.seedBankDormancy[index] = Math.max(0, dormancy);
    engine.seedBankParent[index] = Number.isInteger(parent) ? parent : 0;
    writeCohortTraits(engine, index, traitsFromArray(traitValues));
  }
  if (Array.isArray(data.gap)) {
    for (let i = 0; i < Math.min(data.gap.length, engine.gapField.length); i++) {
      const v = data.gap[i] as number;
      engine.gapField[i] = Number.isFinite(v) ? clamp(v, 0, 1) : 0;
    }
  }
  const stats = emptySeedStats();
  if (data.stats && typeof data.stats === 'object') {
    const saved = data.stats as Partial<SeedBankStats>;
    for (const key of [
      'produced', 'immigrated', 'germinated', 'decayed', 'predated',
      'recruitments', 'treeRecruitments', 'treeDeaths', 'extinctions',
    ] as const) {
      if (Number.isFinite(saved[key])) stats[key] = saved[key] as number;
    }
    for (const species of SEED_SPECIES_ORDER) {
      const recruited = saved.recruitmentsBySpecies?.[species];
      if (Number.isFinite(recruited)) stats.recruitmentsBySpecies[species] = recruited as number;
      const extinct = saved.extinctionsBySpecies?.[species];
      if (Number.isFinite(extinct)) stats.extinctionsBySpecies[species] = extinct as number;
    }
    if (Array.isArray(saved.recentEvents)) {
      stats.recentEvents = saved.recentEvents
        .filter((e) => e && Number.isFinite(e.t) && typeof e.species === 'string')
        .slice(-24);
    }
  }
  stats.animalDispersed = stats.animalDispersed ?? 0;
  stats.pollinatorSeedSet = stats.pollinatorSeedSet ?? 0;
  engine.seedStats = stats;
}

export { centreTraits };
