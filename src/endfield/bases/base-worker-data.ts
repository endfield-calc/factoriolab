import type { Simplex } from 'glpk-ts';

import { Rational } from '~/rational/rational';
import type { ModelSimplexState } from '~/solver/model-extension';

import type { DraftContextData } from '../adapters/draft-model';
import type { EndfieldData } from '../domain/game-data';
import type { BasePlanInput, BasePlanRegion } from './base-solver';

export interface BaseJob extends Omit<BasePlanInput, 'solver' | 'regions'> {
  regions: Record<string, Omit<BasePlanRegion, 'environment'>>;
  metadata: EndfieldData['environment'];
  wasmUrl: string;
}

export interface DraftJob {
  wasmUrl: string;
  simplexConfig: Simplex.Options;
  prepared: Omit<ModelSimplexState, 'modelContext'>;
  context: DraftContextData;
}

/** Structured clone keeps BigInt/Set and shared references, but strips Rational's prototype. */
export function reviveRationals(
  data: unknown,
  seen = new WeakSet<object>(),
): void {
  if (data == null || typeof data !== 'object' || seen.has(data)) return;
  seen.add(data);
  if (
    'p' in data &&
    'q' in data &&
    typeof data.p === 'bigint' &&
    typeof data.q === 'bigint'
  ) {
    Object.setPrototypeOf(data, Rational.prototype);
    return;
  }
  for (const value of Object.values(data)) reviveRationals(value, seen);
}
