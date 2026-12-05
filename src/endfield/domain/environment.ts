import {
  AdjustedRecipe,
  finalizeRecipe,
  parseRecipe,
  Recipe,
} from '~/data/schema/recipe';
import { Rational, rational } from '~/rational/rational';
import {
  EnvironmentDemand,
  EnvironmentModelContext,
} from '~/solver/environment';
import { AdjustedDataset } from '~/state/settings/dataset';
import { Settings } from '~/state/settings/settings';

import { calculateEndfieldRecipeCost } from './cost';
import { EndfieldData } from './game-data';

/** Virtual recipes are visible in calculated steps, never in the recipe picker. */
export function addEndfieldEnvironmentRecipes(
  data: AdjustedDataset,
  metadata: EndfieldData['environment'],
  settings: Pick<Settings, 'availableRecipeIds' | 'costs'>,
  electric: Rational,
): AdjustedDataset {
  if (!metadata) return data;
  const recipeRecord = { ...data.recipeRecord };
  const adjustedRecipe = { ...data.adjustedRecipe };
  const recipeIcons = { ...data.iconRecord.recipe };
  const available = [...settings.availableRecipeIds].map(
    (id) => data.recipeRecord[id],
  );
  const formation = available.some((recipe) => recipe?.flags.has('formation'));
  const gases = new Set(available.map((recipe) => recipe?.gasEnv));
  for (const run of metadata.runs) {
    // Use the same available routes as the solver, including regional and activity limits.
    if (run.gasEnv == null ? !formation : !gases.has(run.gasEnv)) continue;
    const machine = data.itemRecord[run.machineId];
    const gas = data.itemRecord[run.gasItemId];
    if (!machine || !gas || !data.machineRecord[run.machineId])
      throw new Error(`Missing environment device or gas: ${run.id}`);
    if (recipeRecord[run.id])
      throw new Error(`Duplicate environment recipe: ${run.id}`);
    const parsed = parseRecipe({
      id: run.id,
      name: run.gasEnv == null ? machine.name : `${machine.name} (${gas.name})`,
      icon: run.machineId,
      time: 60,
      in: { [run.gasItemId]: run.consumptionPerMinute },
      out: {},
      producers: [run.machineId],
    });
    const selectedMachine = data.machineRecord[run.machineId];
    const recipe: AdjustedRecipe = {
      ...parsed,
      cost: calculateEndfieldRecipeCost({
        usage: selectedMachine.usage,
        area:
          selectedMachine.size == null
            ? undefined
            : rational(selectedMachine.size[0] * selectedMachine.size[1]),
        recycling: false,
        weights: settings.costs,
        electric,
      }),
      effects: {
        consumption: rational.one,
        pollution: rational.one,
        productivity: rational.one,
        quality: rational.zero,
        speed: rational.one,
      },
      produces: new Set(),
      output: {},
    };
    finalizeRecipe(recipe);
    recipeRecord[run.id] = recipe;
    adjustedRecipe[run.id] = recipe;
    recipeIcons[run.id] = data.iconRecord.item[run.machineId];
  }
  return {
    ...data,
    recipeRecord,
    adjustedRecipe,
    iconRecord: { ...data.iconRecord, recipe: recipeIcons },
  };
}

/** Build one environment model per independent base. */
export function createEndfieldEnvironment(
  data: AdjustedDataset,
  metadata: EndfieldData['environment'],
  overrides: Readonly<Record<string, Rational>>,
  availableRecipeIds: ReadonlySet<string>,
): EnvironmentModelContext | undefined {
  if (!metadata) return undefined;
  const runs: Record<string, AdjustedRecipe> = {};
  const gases = new Map<number, string>();
  let forge: string | undefined;
  for (const run of metadata.runs) {
    const recipe = data.adjustedRecipe[run.id];
    if (!recipe) continue;
    runs[run.id] = recipe;
    if (run.gasEnv != null) gases.set(run.gasEnv, run.id);
    else if (forge != null)
      throw new Error('Multiple formation environment runs');
    else forge = run.id;
  }
  const fieldCapacity = metadata.fieldSize[0] * metadata.fieldSize[1];
  if (!Number.isSafeInteger(fieldCapacity) || fieldCapacity <= 0)
    throw new Error('Invalid environment field size');
  if (metadata.fieldSize[0] !== 5 || metadata.fieldSize[1] !== 5)
    throw new Error('Unsupported environment field geometry');
  return {
    runs,
    formationRunId: forge,
    overrides,
    fieldCapacity,
    demand: (recipe: Recipe): EnvironmentDemand | undefined => {
      if (!availableRecipeIds.has(recipe.id)) return;
      if (recipe.gasEnv != null) {
        const runId = gases.get(recipe.gasEnv);
        if (!runId)
          throw new Error(`Unknown gas environment: ${recipe.gasEnv}`);
        return { runId };
      }
      if (!recipe.flags.has('formation')) return undefined;
      const id = recipe.producers?.[0];
      const formation = id == null ? undefined : metadata.formations[id];
      if (id == null || formation == null || forge == null)
        throw new Error(`Missing formation environment: ${recipe.id}`);
      return {
        runId: forge,
        formation: { id, projections: formation.projections },
      };
    },
  };
}
