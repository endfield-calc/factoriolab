import { ARKNIGHTS_ENDFIELD_ID } from '~/models/constants';
import { parseRecipe, Recipe } from '~/models/data/recipe';
import { Dataset } from '~/models/dataset';
import { Language } from '~/models/enum/language';
import { rational } from '~/models/rational';

const inert = 'environment_run_vaporizer_1_gas_inert';
const acid = 'environment_run_vaporizer_1_gas_acid';
export const environmentFurnace = 'environment_run_magic_spawner_1';
export const environmentSplitFurnace = 'environment_run_magic_spawner_2';

// FactoryMachineCraftTable.gasEnv distinguishes the ambient gas from ingredients.
const gasEnvironments: Record<string, string> = {
  'gas_copper_enr-gas_inert': inert,
  'gas_xiranite_enr-gas_inert': inert,
  'xiranite_powder-carbon_enr': inert,
  gas_copper_enr2: acid,
};

export function environmentDemand(
  recipe: Recipe,
): { gas?: string; formation?: string; projections?: number } | undefined {
  const gas = gasEnvironments[recipe.id];
  if (gas) return { gas };
  if (!recipe.flags.has('formation')) return;
  const formation = recipe.producers[0];
  const match = /^formation_magic_(ming|hui|heng)_(\d+)$/.exec(formation);
  if (!match) return;
  // Each equilibrium level requires a light and a dark projection.
  return {
    formation,
    projections: Number(match[2]) * (match[1] === 'heng' ? 2 : 1),
  };
}

const runs = [
  [inert, 'vaporizer_1', 'gas_inert', 'gas_inert'],
  [acid, 'vaporizer_1', 'gas_acid', 'gas_acid'],
  [
    environmentFurnace,
    'magic_spawner_1',
    'gas_xiranite',
    'formation_magic_ming_1',
  ],
  [
    environmentSplitFurnace,
    'magic_spawner_2',
    'gas_xiranite',
    'formation_magic_heng_1',
  ],
] as const;

export const environmentRunIds: string[] = runs.map(([id]) => id);

// FactoryBuildingTable names, in the same languages as the Endfield dataset.
const machineNames = {
  vaporizer_1: {
    en: 'Gas Dispersing Unit',
    zh: '气体散布机',
    ja: 'ガス散布機',
    ru: 'Модуль рассеивания газа',
  },
  magic_spawner_1: {
    en: 'Forge of Luminance',
    zh: '明晦炉',
    ja: '晦明炉',
    ru: 'Световая кузница',
  },
  magic_spawner_2: {
    en: 'Bipolar Forge of Luminance',
    zh: '分影明晦炉',
    ja: '双影晦明炉',
    ru: 'Двухполюсная световая кузница',
  },
};

export function registerEnvironmentRuns(
  data: Dataset,
  language: Language,
): void {
  if (data.modId !== ARKNIGHTS_ENDFIELD_ID) return;
  const lang =
    language === 'zh' || language === 'ja' || language === 'ru'
      ? language
      : 'en';
  for (const [id, producer, fuel, icon] of runs) {
    const gas = data.itemEntities[fuel];
    if (!gas) continue;
    const disperser = producer === 'vaporizer_1';
    const name = machineNames[producer][lang];
    const size = disperser ? 3 : 5;
    const machine = (data.machineEntities[producer] ??= {
      speed: rational.one,
      size: [size, size],
    });
    data.itemEntities[producer] ??= {
      id: producer,
      name,
      category: 'machine',
      row: 0,
      machine,
      icon,
    };
    // FactoryVaporizerTable and FactoryFormationStakeTable give the minimum feed
    // per device. A split forge shares its 6 units/min between both projections.
    data.recipeEntities[id] = parseRecipe({
      id,
      name: disperser ? `${name} (${gas.name})` : name,
      category: 'machine',
      row: 0,
      time: 10,
      producers: [producer],
      in: { [fuel]: 1 },
      out: {},
      icon,
    });
    // Only entity lookups and icons are public. The recipes have no product to select.
    for (const alias of [id, producer]) {
      if (!data.iconEntities[alias] && data.iconEntities[icon]) {
        data.iconEntities[alias] = { ...data.iconEntities[icon], id: alias };
        data.iconIds.push(alias);
      }
    }
  }
}
