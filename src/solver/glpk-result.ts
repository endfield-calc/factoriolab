import { Interior, MIP, Simplex, Status } from 'glpk-ts';

import { Rational } from '~/rational/rational';

export type GlpkReturnCode =
  | Simplex.ReturnCode
  | Interior.ReturnCode
  | MIP.ReturnCode;

export interface GlpkResult {
  /** Whether all layout preferences were resolved after finding a feasible plan. */
  formationPreferencesComplete?: boolean;
  surplus: Record<string, Rational>;
  recipes: Record<string, Rational>;
  unproduceable: Record<string, Rational>;
  excluded: Record<string, Rational>;
  cost: Rational;
  returnCode: GlpkReturnCode;
  status: Status;
  unboundedRecipeId?: string;
  error: boolean;
  time: number;
}
