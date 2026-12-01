import { Rational } from '~/rational/rational';

import type { EndfieldData } from '../domain/game-data';
import type { BasePlanInput, BasePlanRegion } from './base-solver';

export interface BaseJob extends Omit<BasePlanInput, 'solver' | 'regions'> {
  regions: Record<string, Omit<BasePlanRegion, 'environment'>>;
  metadata: EndfieldData['environment'];
  wasmUrl: string;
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
