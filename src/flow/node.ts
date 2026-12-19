import { IconData } from '~/data/schema/icon-data';
import { Recipe } from '~/data/schema/recipe';

import { BaseData } from './base-data';

export interface Node extends BaseData {
  id: string;
  name: string;
  recipe?: Recipe;
  machines?: string;
  machineId?: string;

  stepId: string;
  icon: IconData;
  qualityIcon?: IconData;
  recipeIcon?: IconData;
  recipeQualityIcon?: IconData;
  recipeObjectiveId?: string;
  sourceLabel?: string;
  /** Processes folded into this node by the optional simplified view. */
  simplifiedRecipeNames?: string[];
  /** Part of this item's gross rate consumed within the collapsed line. */
  internalRate?: string;
  /** This node can collapse the upstream processes currently shown. */
  expanded?: boolean;
}
