import {
  AdjustedRecipe,
  finalizeRecipe,
  parseRecipe,
} from '~/data/schema/recipe';
import { Rational, rational } from '~/rational/rational';
import { AdjustedDataset } from '~/state/settings/dataset';
import { Settings } from '~/state/settings/settings';

import { EndfieldState } from './model';

export interface EndfieldTransferData {
  schemaVersion: 1;
  sources: { domainId: string; locationId: string; capacity: number }[];
  items: { itemId: string; value: number; sourceDomainIds: string[] }[];
}

export function transferSourceOptions(
  transfer: EndfieldTransferData | undefined,
  locations: ReadonlySet<string>,
): EndfieldTransferData['sources'] {
  return (transfer?.sources ?? []).filter((source) =>
    Array.from(locations).some((location) => location !== source.locationId),
  );
}

/** One hourly batch of excess stock. Only the source's catalog and capacity matter. */
export function transferBatches(
  transfer: EndfieldTransferData | undefined,
  state: EndfieldState,
  locations: ReadonlySet<string>,
): { id: string; itemId: string; quantity: Rational }[] {
  if (!state.transferEnabled || !transfer) return [];
  const source = transferSourceOptions(transfer, locations).find(
    (candidate) => candidate.locationId === state.transferSource,
  );
  if (!source) return [];
  return transfer.items
    .filter((item) => item.sourceDomainIds.includes(source.domainId))
    .map(({ itemId, value }) => {
      if (
        !Number.isFinite(value) ||
        value <= 0 ||
        !Number.isFinite(source.capacity) ||
        source.capacity <= 0
      )
        throw new Error(`Invalid transfer capacity: ${itemId}`);
      return {
        id: `__endfield_transfer_${source.locationId}_${itemId}`,
        itemId,
        quantity: rational(source.capacity).div(rational(value)),
      };
    });
}

/** Add transfer recipes only to the adjusted calculation data, never to the catalog. */
export function addEndfieldTransferRecipes(
  data: AdjustedDataset,
  settings: Settings,
  state: EndfieldState,
  transfer: EndfieldTransferData | undefined,
): { data: AdjustedDataset; recipeIds: ReadonlySet<string> } {
  const recipeIds = new Set<string>();
  const batches = transferBatches(transfer, state, settings.locationIds);
  if (!batches.length) return { data, recipeIds };
  const source = state.transferSource;
  const recipeRecord = { ...data.recipeRecord };
  const adjustedRecipe = { ...data.adjustedRecipe };
  const itemAvailableRecipeIds = { ...data.itemAvailableRecipeIds };
  const itemAvailableIoRecipeIds = { ...data.itemAvailableIoRecipeIds };
  const recipeIcons = { ...data.iconRecord.recipe };
  for (const { id, itemId, quantity } of batches) {
    if (!data.itemRecord[itemId]) continue;
    if (recipeRecord[id]) throw new Error(`Duplicate transfer recipe: ${id}`);
    const parsed = parseRecipe({
      id,
      name: `${data.itemRecord[itemId].name} (${data.locationRecord[source]?.name ?? source})`,
      icon: itemId,
      time: 3600,
      in: {},
      out: { [itemId]: quantity.toFraction(false) },
    });
    const recipe: AdjustedRecipe = {
      ...parsed,
      cost: settings.costs.machine,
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
    recipeRecord[id] = recipe;
    adjustedRecipe[id] = recipe;
    recipeIds.add(id);
    recipeIcons[id] = data.iconRecord.item[itemId];
    itemAvailableRecipeIds[itemId] = [...itemAvailableRecipeIds[itemId], id];
    itemAvailableIoRecipeIds[itemId] = [
      ...itemAvailableIoRecipeIds[itemId],
      id,
    ];
  }
  return {
    recipeIds,
    data: {
      ...data,
      recipeRecord,
      adjustedRecipe,
      itemAvailableRecipeIds,
      itemAvailableIoRecipeIds,
      iconRecord: { ...data.iconRecord, recipe: recipeIcons },
    },
  };
}
