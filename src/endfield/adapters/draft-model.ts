import type { CalculationModelContext } from '~/solver/model-extension';
import type { AdjustedDataset } from '~/state/settings/dataset';

import { createEndfieldEnvironment } from '../domain/environment';
import type { EndfieldData } from '../domain/game-data';
import type { EndfieldState } from '../domain/model';
import { availableProduction, compileEndfieldRules } from '../domain/rules';

export interface DraftContextData {
  state: EndfieldState;
  metadata: EndfieldData['environment'];
  availableRecipeIds: ReadonlySet<string>;
  transferRecipeIds: ReadonlySet<string>;
  recipeSettings: CalculationModelContext['recipeSettings'];
  availability: {
    recipeIds: ReadonlySet<string>;
    machineIds: ReadonlySet<string>;
  };
}

export function createDraftContext(
  data: AdjustedDataset,
  input: DraftContextData,
): CalculationModelContext {
  const { state, availability, transferRecipeIds, availableRecipeIds } = input;
  return {
    recipeSettings: input.recipeSettings,
    isAvailable: (id, machineId): boolean =>
      availableProduction(availability, id, machineId),
    environment: createEndfieldEnvironment(
      data,
      input.metadata,
      state.environmentOverrides,
      availableRecipeIds,
    ),
    compile: (variables) =>
      compileEndfieldRules(state, variables, {
        isFormation: (id) =>
          availableRecipeIds.has(id) &&
          data.recipeRecord[id]?.flags.has('formation'),
        availability,
        transferRecipeIds,
      }),
  };
}
