import { rational } from '~/rational/rational';
import type {
  CalculationVariable,
  LinearRule,
  ModelRules,
  ModelVariableRef,
} from '~/solver/model-extension';

import { EndfieldState, ovenId } from './model';

interface ProductionAvailability {
  readonly recipeIds: ReadonlySet<string>;
  readonly machineIds: ReadonlySet<string>;
}

export function availableProduction(
  availability: ProductionAvailability,
  recipeId: string,
  machineId?: string,
): boolean {
  return (
    availability.recipeIds.has(recipeId) &&
    (machineId == null || availability.machineIds.has(machineId))
  );
}

/** Only variables actually present in the model can consume a shared budget. */
export function compileEndfieldRules(
  state: EndfieldState,
  variables: readonly CalculationVariable[],
  input: {
    readonly transferRecipeIds: ReadonlySet<string>;
    readonly isFormation?: (recipeId: string) => boolean;
    readonly availability?: ProductionAvailability;
  },
): ModelRules {
  const { availability, transferRecipeIds } = input;
  const constraints: LinearRule[] = [];
  const integers: ModelVariableRef[] = [];
  const integerKeys = new Set<string>();
  const addInteger = (ref: ModelVariableRef): void => {
    const key = JSON.stringify([ref.kind, ref.id]);
    if (!integerKeys.has(key)) {
      integers.push(ref);
      integerKeys.add(key);
    }
  };
  const terms = (
    selected: readonly CalculationVariable[],
  ): LinearRule['terms'] =>
    selected.map(({ ref }) => ({ ref, coefficient: 1 }));

  for (const variable of variables) {
    if (input.isFormation?.(variable.recipeId)) addInteger(variable.ref);
  }

  if (availability != null) {
    for (const variable of variables) {
      if (
        !availableProduction(
          availability,
          variable.recipeId,
          variable.machineId,
        )
      )
        constraints.push({
          id: `ef:availability:${variable.ref.kind}:${variable.ref.id}`,
          terms: [{ ref: variable.ref, coefficient: 1 }],
          upper: rational.zero,
        });
    }
  }

  const limit = state.machineLimits.limits[ovenId];
  if (limit.lt(rational.zero))
    throw new Error(`Invalid machine limit: ${ovenId}`);
  if (state.machineLimits.enabled) {
    const selected = variables.filter(
      (variable) => variable.machineId === ovenId,
    );
    constraints.push({
      id: `ef:machine:${ovenId}`,
      terms: terms(selected),
      upper: limit,
    });
    for (const variable of selected) {
      if (variable.recipeId !== 'xiranite_enr_powder') addInteger(variable.ref);
    }
  }

  const transfer = variables.filter((variable) =>
    transferRecipeIds.has(variable.recipeId),
  );
  for (const variable of transfer) addInteger(variable.ref);
  constraints.push({
    id: `ef:transfer:${state.transferSource}`,
    terms: terms(transfer),
    upper: state.transferEnabled ? rational.one : rational.zero,
  });

  const water = variables.filter(
    (variable) => variable.recipeId === 'sewage-treat',
  );
  const waterExport = variables.filter(
    (variable) => variable.recipeId === 'sewage-treat-export',
  );
  // All machine counts are nonnegative, so this also bounds local by 3 and
  // export by 1, including when either side has no variables.
  constraints.push({
    id: 'ef:water:shared',
    terms: [
      ...terms(water),
      ...waterExport.map(({ ref }) => ({ ref, coefficient: 3 as const })),
    ],
    upper: rational(3),
  });
  return { constraints, integers };
}
