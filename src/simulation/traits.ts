/**
 * Heritable plant traits (tranche 9A).
 *
 * Every plant carries a small genome of quantitative traits. Preset /
 * brush plants draw theirs from the plants RNG stream; seed offspring
 * inherit from one parent (selfing / wind / spore species) or the mean
 * of two parents (outcrossing species with a mate in range, gated by
 * pollinator availability where the species depends on pollinators),
 * plus bounded mutation. Clonal daughters inherit the parent genome
 * with a quarter-strength mutation. All traits are clamped to the
 * species ranges below (relative ranges shared by all species; the
 * species' absolute tolerances in SPECIES_TRAITS provide the offset),
 * so selection can shift a population within its range but never
 * outside it.
 */
import { clamp, hash2D } from './constants';
import type { SeededRng } from './rng';
import type { PlantSpecies } from './types';

export interface PlantTraits {
  /** Growth-rate multiplier (node extension, biomass gain). */
  growthRate: number;
  /** Added to species shadeTolerance (-0.18..0.18). */
  shadeToleranceOffset: number;
  /** Added to species wetTolerance (-0.15..0.15). */
  wetToleranceOffset: number;
  /** Subtracted from species waterNeed: drought-adapted plants need less. */
  droughtToleranceOffset: number;
  /** Added to species pH optimum (-0.5..0.5 pH units). */
  phOptimumOffset: number;
  /** Leaf-size multiplier (morphology + light interception). */
  leafSize: number;
  /** Root depth multiplier (architecture target depth / segment length). */
  rootDepth: number;
  /** Root lateral-spread multiplier (primary fan + lateral angle). */
  rootSpread: number;
  /** Seed-size multiplier; seed number trades off inversely. */
  seedSize: number;
  /** Lifespan multiplier on the species lifespan. */
  lifespanFactor: number;
}

export const TRAIT_KEYS = [
  'growthRate',
  'shadeToleranceOffset',
  'wetToleranceOffset',
  'droughtToleranceOffset',
  'phOptimumOffset',
  'leafSize',
  'rootDepth',
  'rootSpread',
  'seedSize',
  'lifespanFactor',
] as const;

export type TraitKey = (typeof TRAIT_KEYS)[number];

/** Bounded species ranges for every heritable trait: [min, max, centre]. */
export const TRAIT_RANGES: Record<TraitKey, readonly [number, number, number]> = {
  growthRate: [0.75, 1.3, 1.0],
  shadeToleranceOffset: [-0.18, 0.18, 0],
  wetToleranceOffset: [-0.15, 0.15, 0],
  droughtToleranceOffset: [-0.15, 0.15, 0],
  phOptimumOffset: [-0.5, 0.5, 0],
  leafSize: [0.75, 1.3, 1.0],
  rootDepth: [0.7, 1.4, 1.0],
  rootSpread: [0.7, 1.4, 1.0],
  seedSize: [0.6, 1.7, 1.0],
  lifespanFactor: [0.72, 1.28, 1.0],
};

export function clampTraits(traits: PlantTraits): PlantTraits {
  const out = { ...traits };
  for (const key of TRAIT_KEYS) {
    const [lo, hi, centre] = TRAIT_RANGES[key];
    out[key] = Number.isFinite(out[key]) ? clamp(out[key], lo, hi) : centre;
  }
  return out;
}

export function centreTraits(): PlantTraits {
  const out = {} as PlantTraits;
  for (const key of TRAIT_KEYS) out[key] = TRAIT_RANGES[key][2];
  return out;
}

/** Triangular draw in [-1, 1] (mean 0): cheap bounded pseudo-normal. */
function triangular(rng: SeededRng): number {
  return rng.next() + rng.next() - 1;
}

/**
 * Founding genome for a preset / brush / immigrant plant: centred on
 * the species range with standing variation at ~55% of the half-range,
 * so initial populations already carry selectable variance.
 */
export function randomTraits(rng: SeededRng): PlantTraits {
  const out = {} as PlantTraits;
  for (const key of TRAIT_KEYS) {
    const [lo, hi, centre] = TRAIT_RANGES[key];
    const half = Math.min(centre - lo, hi - centre);
    out[key] = clamp(centre + triangular(rng) * half * 0.85, lo, hi);
  }
  return out;
}

/**
 * Deterministic founding genome from a hash (snapshot migration):
 * synthesises trait variation for pre-9A plants without consuming any
 * RNG stream, so migrated worlds keep their saved RNG sequence.
 */
export function hashedTraits(saltA: number, saltB: number): PlantTraits {
  const out = {} as PlantTraits;
  TRAIT_KEYS.forEach((key, i) => {
    const [lo, hi, centre] = TRAIT_RANGES[key];
    const half = Math.min(centre - lo, hi - centre);
    const u = hash2D(saltA * 12.9898 + i * 78.233, saltB * 3.7 + i * 1.31);
    const v = hash2D(saltB * 26.651 + i * 11.17, saltA * 5.3 + i * 2.71);
    out[key] = clamp(centre + (u + v - 1) * half * 0.85, lo, hi);
  });
  return out;
}

/**
 * Offspring genome: parental mean (one or two parents) plus bounded
 * mutation. Mutation sigma is ~7% of the trait half-range for seed
 * offspring (strength 1) and a quarter of that for clonal daughters.
 */
export function inheritTraits(
  rng: SeededRng,
  parent: PlantTraits,
  mate: PlantTraits | null,
  mutationStrength = 1,
): PlantTraits {
  const out = {} as PlantTraits;
  for (const key of TRAIT_KEYS) {
    const [lo, hi, centre] = TRAIT_RANGES[key];
    const half = Math.min(centre - lo, hi - centre);
    const inherited = mate ? (parent[key] + mate[key]) / 2 : parent[key];
    const mutation = triangular(rng) * half * 0.14 * mutationStrength;
    out[key] = clamp(inherited + mutation, lo, hi);
  }
  return out;
}

/** Weighted trait mean when seed cohorts merge in a bank column. */
export function blendTraits(
  existing: PlantTraits,
  existingWeight: number,
  incoming: PlantTraits,
  incomingWeight: number,
): PlantTraits {
  const total = existingWeight + incomingWeight;
  if (total <= 0) return { ...incoming };
  const out = {} as PlantTraits;
  for (const key of TRAIT_KEYS) {
    out[key] = (existing[key] * existingWeight + incoming[key] * incomingWeight) / total;
  }
  return clampTraits(out);
}

export function traitsToArray(traits: PlantTraits): number[] {
  return TRAIT_KEYS.map((key) => traits[key]);
}

export function traitsFromArray(values: ArrayLike<number>, offset = 0): PlantTraits {
  const out = {} as PlantTraits;
  TRAIT_KEYS.forEach((key, i) => {
    out[key] = values[offset + i];
  });
  return clampTraits(out);
}

/** Species name kept for call-site readability of range documentation. */
export type { PlantSpecies };
