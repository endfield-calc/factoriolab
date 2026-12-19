import type { ObjectiveBase } from '~/state/objectives/objective';
import { ObjectiveType } from '~/state/objectives/objective-type';
import { ObjectiveUnit } from '~/state/objectives/objective-unit';

import { resourceIds, resourceRecipes } from '../domain/model';
import type { BasePlanRegion } from './base-solver';

export function isAvailable(
  region: BasePlanRegion,
  recipeId: string,
  machineId?: string,
): boolean {
  if (!region.settings.availableRecipeIds.has(recipeId)) return false;
  if (machineId == null) return true;
  const machine = region.data.machineRecord[machineId];
  return (
    machine != null &&
    region.settings.availableItemIds.has(machineId) &&
    (machine.locations == null ||
      machine.locations.some((location) =>
        region.settings.locationIds.has(location),
      ))
  );
}

/** Regional extraction, internal supply and virtual runs have separate owners. */
export function isBaseRecipeId(id: string): boolean {
  return (
    !id.startsWith('__') &&
    !id.startsWith('environment_run_') &&
    !resourceIds.some((key) => resourceRecipes[key] === id)
  );
}

export function isBaseRecipeAvailable(
  region: BasePlanRegion,
  recipeId: string,
): boolean {
  return (
    isBaseRecipeId(recipeId) &&
    region.data.adjustedRecipe[recipeId] != null &&
    isAvailable(region, recipeId, region.recipeSettings[recipeId]?.machineId)
  );
}

export function isBaseObjectiveAvailable(
  region: BasePlanRegion,
  { targetId, unit, type, value }: ObjectiveBase,
): boolean {
  if (unit === ObjectiveUnit.Machines)
    return isBaseRecipeAvailable(region, targetId);
  if (!region.data.itemRecord[targetId]) return false;
  // Limits can constrain imports. Explicit machines may use a recipe
  // excluded from automatic selection, so check all regional producers.
  if (type === ObjectiveType.Limit || value.isZero()) return true;
  return region.data.itemRecipeIds[targetId].some((recipeId) =>
    region.data.adjustedRecipe[recipeId].produces.has(targetId),
  );
}
