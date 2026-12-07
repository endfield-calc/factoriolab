import { inject, Injectable } from '@angular/core';
import {
  Constraint,
  ConstraintProperties,
  MIP,
  Model,
  Simplex,
  Status,
  Variable,
  VariableProperties,
} from 'glpk-ts';
import { StatusSimplex } from 'node_modules/glpk-ts/dist/status';
import { environment } from 'src/environments';

import { contains, spread } from '~/helpers';
import { getDomainTransferSources } from '~/helpers/domain-transfer';
import {
  EnvironmentChoice,
  solveEnvironmentCases,
} from '~/helpers/environment-cases';
import { environmentDemand, environmentSplitFurnace } from '~/helpers/environment-runs';
import { addEnvironmentLayout, environmentTolerance } from '~/helpers/environment-layout';
import { FormationLayout } from '~/helpers/formation-layout';
import { formationOutputUnits, optimizeFormation } from '~/helpers/formation-objectives';
import { AdjustedRecipe, Recipe } from '~/models/data/recipe';
import { AdjustedDataset } from '~/models/dataset';
import { MaximizeType } from '~/models/enum/maximize-type';
import { ObjectiveType } from '~/models/enum/objective-type';
import { ObjectiveUnit } from "~/models/enum/objective-unit";
import { SimplexResultType } from '~/models/enum/simplex-result-type';
import { MatrixResult } from '~/models/matrix-result';
import {
  isRecipeObjective,
  ObjectiveState,
  RecipeObjective,
} from '~/models/objective';
import { Rational, rational } from '~/models/rational';
import {
  CostKey,
  CostSettings,
  FACTORIO_FLUID_COST_RATIO,
} from '~/models/settings/cost-settings';
import { Settings } from '~/models/settings/settings';
import { Step } from '~/models/step';
import { Entities } from '~/models/utils';

import { RateService } from './rate.service';

const simplexConfig: Simplex.Options = environment.debug
  ? // istanbul ignore next: Don't test debug environment level
    {}
  : { msgLevel: 'off' };

interface FormationPriority {
  totals: number[];
  machines?: number[];
}

/** Array capacity is counted in whole positions, even when entered as a supply or limit. */
function recipeCapacity(recipe: Recipe, value: Rational): Rational {
  return recipe.flags.has('formation') && value.gt(rational.zero)
    ? value.floor()
    : value;
}

/** Let GLPK branch on total array production as well as on individual tiers. */
function addFormationOutputTotal(
  model: Model,
  sources: [Variable, Rational][],
): Variable | undefined {
  if (sources.length < 2) return;

  const coeffs = formationOutputUnits(sources);
  if (!coeffs) return;
  const total = model.addVar({ type: 'integer', lb: 0 });
  model.addConstr({ coeffs: [...coeffs, [total, -1]], lb: 0, ub: 0 });
  return total;
}

export interface ItemValues {
  /** Sum of value from output objectives */
  out: Rational;
  /** Sum of values from input objectives */
  in?: Rational;
  /** Sum of values from max objectives */
  max?: Rational;
  /** Smallest value from limit objectives */
  lim?: Rational;
}

export interface MatrixState {
  objectives: ObjectiveState[];
  /**
   * Output & Maximize recipe objectives
   *  * Limits moved to `recipeLimits`
   *  * Inputs added to `itemValues`
   */
  recipeObjectives: RecipeObjective[];
  steps: Step[];
  /** Recipes used in the matrix */
  recipes: Entities<AdjustedRecipe>;
  /** Items used in the matrix */
  itemValues: Entities<ItemValues>;
  /** Recipe limits */
  recipeLimits: Entities<Rational>;
  /** Items that have no included recipe */
  unproduceableIds: Set<string>;
  /** Items that are explicitly excluded */
  excludedIds: Set<string>;
  /** All items that are included */
  itemIds: string[];
  data: AdjustedDataset;
  maximizeType: MaximizeType;
  requireMachinesOutput: boolean;
  costs: CostSettings;
  hasSurplusCost: boolean;
  /** Synthetic device recipes participating in the material balance. */
  environmentRunIds?: string[];
  environmentOverrides?: Entities<Rational>;
}

export interface MatrixSolution {
  resultType: SimplexResultType;
  formationPreferencesComplete?: boolean;
  /** GLPK simplex return code */
  returnCode?: Simplex.ReturnCode | MIP.ReturnCode;
  /** GLPK model simplex status */
  simplexStatus?: StatusSimplex;
  /** If simplex solution is unbounded, the recipe that represents the ray */
  unboundedRecipeId?: string;
  /** Runtime in ms */
  time: number;
  /** Overall simplex solution cost */
  cost: Rational;
  /** Items in tableau */
  itemIds: string[];
  /** Recipes in tableau */
  recipeIds: string[];
  /** Items identified as unproduceable */
  unproduceableIds: Set<string>;
  /** Items excluded */
  excludedIds: Set<string>;
  /** Surplus items, may be empty */
  surplus: Entities<Rational>;
  /** Unproduceable items (no recipe), may be empty */
  unproduceable: Entities<Rational>;
  /** Excluded items, may be empty */
  excluded: Entities<Rational>;
  /** Recipe values of the solution */
  recipes: Entities<Rational>;
}

export interface GlpkResult {
  surplus: Entities<Rational>;
  formationPreferencesComplete?: boolean;
  recipes: Entities<Rational>;
  unproduceable: Entities<Rational>;
  excluded: Entities<Rational>;
  cost: Rational;
  returnCode: Simplex.ReturnCode | MIP.ReturnCode;
  status: Status;
  unboundedRecipeId?: string;
  error: boolean;
  time: number;
}

@Injectable({ providedIn: 'root' })
export class SimplexService {
  rateSvc = inject(RateService);

  addItemValue(
    obj: Entities<ItemValues>,
    id: string,
    value = rational.zero,
    key: keyof ItemValues = 'out',
  ): void {
    if (obj[id]) {
      const current = obj[id][key];
      if (current) obj[id][key] = current.add(value);
      else obj[id][key] = value;
    } else obj[id] = { ...{ out: rational.zero }, [key]: value };
  }

  solve(
    objectives: ObjectiveState[],
    settings: Settings,
    data: AdjustedDataset,
    paused: boolean,
  ): MatrixResult {
    if (paused) return { steps: [], resultType: SimplexResultType.Paused };

    if (objectives.length === 0)
      return { steps: [], resultType: SimplexResultType.Skipped };

    // TODO 这里是丑陋的硬编码，需要重构
    if (settings.modId === 'aef') {
      // 跨地区传输
      const transferNum = new Rational(1n, 3600n);
      const disableTransfer = new Set(
        getDomainTransferSources(data).map((id) => `domain_key_${id}`),
      );
      const availableTransfer = new Set(
        getDomainTransferSources(data, settings.locationIds).map(
          (id) => `domain_key_${id}`,
        ),
      );
      const useTransfer = new Set<string>();
      objectives = objectives.filter((it) => {
        if (it.type !== ObjectiveType.DomainTransfer) return true;
        if (availableTransfer.has(it.targetId) && disableTransfer.delete(it.targetId))
          useTransfer.add(it.targetId);
        return false;
      });
      useTransfer.forEach((it) => {
        objectives.push({
          id: it + '-1',
          targetId: it,
          type: ObjectiveType.Limit,
          unit: ObjectiveUnit.Items,
          value: transferNum,
        });
        objectives.push({
          id: it + '-2',
          targetId: it,
          type: ObjectiveType.Input,
          unit: ObjectiveUnit.Items,
          value: transferNum,
        });
      });
      disableTransfer.forEach((it) => {
        objectives.push({
          id: it,
          targetId: it,
          type: ObjectiveType.Limit,
          unit: ObjectiveUnit.Items,
          value: rational.zero,
        });
      });
    }

    // Get matrix state
    const state = this.getState(objectives, settings, data);

    // Get solution for matrix state
    const solution = this.getSolution(state);

    if (solution.resultType === SimplexResultType.Solved) {
      // Update steps with solution
      this.updateSteps(solution, state);
    }

    const result: MatrixResult = {
      steps: state.steps,
      resultType: solution.resultType,
      ...(solution.formationPreferencesComplete == null
        ? {}
        : { formationPreferencesComplete: solution.formationPreferencesComplete }),
      returnCode: solution.returnCode,
      simplexStatus: solution.simplexStatus,
      unboundedRecipeId: solution.unboundedRecipeId,
      time: solution.time,
      cost: solution.cost,
    };
    if (state.environmentRunIds?.length) {
      const active = new Set<string>();
      if (solution.resultType === SimplexResultType.Solved) {
        const totals = new Map<string, number>();
        const addDemand = (recipe: Recipe, value: Rational): void => {
          const id = environmentDemand(recipe)?.runId;
          if (id) totals.set(id, (totals.get(id) ?? 0) + value.toNumber());
        };
        for (const [id, value] of Object.entries(solution.recipes))
          if (!state.environmentRunIds.includes(id)) addDemand(state.recipes[id], value);
        for (const objective of state.recipeObjectives) addDemand(objective.recipe, objective.value);
        for (const [id, count] of totals) if (count > environmentTolerance) active.add(id);
        for (const id of state.environmentRunIds) {
          if (solution.recipes[id]?.nonzero()) active.add(id);
        }
      } else {
        state.environmentRunIds.forEach((id) => active.add(id));
      }
      result.environmentRuns = Object.fromEntries(
        state.environmentRunIds
          .filter((id) =>
            active.has(id) ||
            (id === environmentSplitFurnace && state.environmentOverrides?.[id] != null),
          )
          .map((id) => [
            id,
            solution.resultType === SimplexResultType.Solved
              ? solution.recipes[id] ?? rational.zero
              : state.environmentOverrides?.[id] ?? rational.zero,
          ]),
      );
    }
    return result;
  }

  //#region Setup
  getState(
    objectives: ObjectiveState[],
    settings: Settings,
    data: AdjustedDataset,
  ): MatrixState {
    // Set up state object
    const state: MatrixState = {
      objectives,
      recipeObjectives: objectives.filter(
        (o): o is RecipeObjective =>
          isRecipeObjective(o) &&
          [ObjectiveType.Output, ObjectiveType.Maximize].includes(o.type),
      ),
      steps: [],
      recipes: {},
      itemValues: {},
      recipeLimits: {},
      unproduceableIds: new Set(),
      excludedIds: settings.excludedItemIds,
      itemIds: data.itemIds.filter((i) => !settings.excludedItemIds.has(i)),
      maximizeType: settings.maximizeType,
      requireMachinesOutput: settings.requireMachinesOutput,
      costs: settings.costs,
      data,
      hasSurplusCost: settings.costs.surplus.gt(rational.zero),
    };

    // Add item objectives to matrix state
    for (const obj of objectives) {
      if (isRecipeObjective(obj)) {
        switch (obj.type) {
          case ObjectiveType.Output:
          case ObjectiveType.Maximize: {
            for (const itemId of Object.keys(obj.recipe.out)) {
              this.addItemValue(state.itemValues, itemId);
              this.parseItemRecursively(itemId, state);
            }

            this.parseRecipeRecursively(obj.recipe, state);

            break;
          }
          case ObjectiveType.Input: {
            // Parse inputs and add them as though they were item objective inputs
            const capacity = recipeCapacity(obj.recipe, obj.value);
            for (const itemId of Object.keys(obj.recipe.out).filter((i) =>
              obj.recipe.produces.has(i),
            )) {
              const rate = capacity.mul(obj.recipe.output[itemId]);
              this.addItemValue(state.itemValues, itemId, rate, 'in');
            }
            break;
          }
          case ObjectiveType.Limit: {
            /**
             * Add recipe objective count to recipe limits if current limit is
             * null or greater than this objective's value
             */
            const current = state.recipeLimits[obj.targetId];
            if (current == null || current.gt(obj.value)) {
              state.recipeLimits[obj.targetId] = obj.value;
            }
            break;
          }
        }
      } else {
        switch (obj.type) {
          case ObjectiveType.Output: {
            // Add item objective value to output and parse item for recipes
            this.addItemValue(state.itemValues, obj.targetId, obj.value);
            this.parseItemRecursively(obj.targetId, state);
            break;
          }
          case ObjectiveType.Input: {
            // Add item objective value to input, no need to add recipes
            this.addItemValue(state.itemValues, obj.targetId, obj.value, 'in');
            break;
          }
          case ObjectiveType.Maximize: {
            /**
             * Add item objective value to maximize and parse item for recipes
             * Add item to standard output values with 0-value
             */
            this.addItemValue(state.itemValues, obj.targetId, obj.value, 'max');
            this.addItemValue(state.itemValues, obj.targetId);
            this.parseItemRecursively(obj.targetId, state);
            break;
          }
          case ObjectiveType.Limit: {
            /**
             * Add item objective value to limits if current limit is null or
             * greater than this objective's value, no need to add recipes
             * Add item to standard output values with 0-value
             */
            this.addItemValue(state.itemValues, obj.targetId);
            this.parseItemRecursively(obj.targetId, state);
            const current = state.itemValues[obj.targetId].lim;
            if (current == null || current.gt(obj.value)) {
              state.itemValues[obj.targetId].lim = obj.value;
            }
            break;
          }
        }
      }
    }

    if (settings.modId === 'aef') this.addEnvironmentRuns(state, settings);

    // Simplify all maximize values to a ratio
    this.simplifyMaximizeValues(state);

    // Include any output-only items to calculate surplus
    this.addSurplusVariables(state);

    // Parse items that are unproduceable (no recipe available)
    this.parseUnproduceable(state);

    return state;
  }

  /**
   * Add the gas-consuming devices and recursively visit their own inputs.
   * Visiting the gas supply may reveal further environment-dependent recipes.
   */
  addEnvironmentRuns(state: MatrixState, settings: Settings): void {
    const runs = new Set<string>();
    const inspected = new Set<Recipe>();
    let added = true;
    while (added) {
      added = false;
      const recipes = [
        ...Object.values(state.recipes),
        ...state.recipeObjectives.map((objective) => objective.recipe),
      ];
      for (const recipe of recipes) {
        if (inspected.has(recipe)) continue;
        inspected.add(recipe);
        const id = environmentDemand(recipe)?.runId;
        if (id) runs.add(id);
      }
      for (const id of runs) {
        if (state.recipes[id]) continue;
        const recipe = state.data.adjustedRecipe[id];
        if (!recipe) throw new Error(`Missing environment recipe: ${id}`);
        state.recipes[id] = recipe;
        this.parseRecipeRecursively(recipe, state);
        for (const inputId of Object.keys(recipe.in)) {
          if (state.itemIds.includes(inputId))
            this.parseItemRecursively(inputId, state);
        }
        added = true;
      }
    }
    if (runs.size) {
      state.environmentRunIds = [...runs];
      state.environmentOverrides = settings.environmentOverrides;
    }
  }

  /** Find matching recipes for an item that have not yet been parsed */
  recipeMatches(itemId: string, state: MatrixState): Recipe[] {
    const map = state.hasSurplusCost
      ? state.data.itemAvailableIoRecipeIds
      : state.data.itemAvailableRecipeIds;
    const recipes = map[itemId]
      .filter((r) => !state.recipes[r])
      .map((r) => state.data.adjustedRecipe[r]);

    recipes.forEach((r) => (state.recipes[r.id] = r));

    return recipes;
  }

  /** Find matching item inputs for a recipe that have not yet been parsed */
  itemMatches(recipe: Recipe, state: MatrixState): string[] {
    const itemIds = new Set<string>();
    Object.keys(recipe.in)
      .filter((i) => state.itemValues[i]?.out == null)
      .forEach((i) => itemIds.add(i));
    if (state.hasSurplusCost) {
      Object.keys(recipe.out)
        .filter((i) => state.itemValues[i]?.out == null)
        .forEach((i) => itemIds.add(i));
    }
    for (const itemId of itemIds) this.addItemValue(state.itemValues, itemId);

    return Array.from(itemIds);
  }

  /** Look for item inputs for a recipe, recursively */
  parseRecipeRecursively(recipe: Recipe, state: MatrixState): void {
    const matches = this.itemMatches(recipe, state);
    for (const itemId of matches.filter((m) => state.itemIds.includes(m))) {
      this.parseItemRecursively(itemId, state);
    }
  }

  /** Look for recipes that output a passed item, recursively */
  parseItemRecursively(itemId: string, state: MatrixState): void {
    const matches = this.recipeMatches(itemId, state);
    for (const recipe of matches) {
      this.parseRecipeRecursively(recipe, state);
    }
  }

  simplifyMaximizeValues(state: MatrixState): void {
    const itemVals = Object.keys(state.itemValues).map(
      (i) => state.itemValues[i],
    );
    const total = itemVals.reduce((r, val) => {
      if (val.max) return r.add(val.max);
      return r;
    }, rational.zero);

    itemVals.forEach((val) => {
      if (val.max) val.max = val.max.div(total);
    });
  }

  /** Include items that only function as outputs to calculate surplus values */
  addSurplusVariables(state: MatrixState): void {
    const recipes = Object.keys(state.recipes).map((r) => state.recipes[r]);
    for (const recipe of recipes) {
      for (const id of Object.keys(recipe.out).filter(
        (o) => state.itemValues[o]?.out == null,
      )) {
        this.addItemValue(state.itemValues, id);
      }
    }
  }

  /**
   * Determines which items in the matrix are unproduceable (not produced by any
   * recipe)
   */
  parseUnproduceable(state: MatrixState): void {
    const itemIds = Object.keys(state.itemValues);
    const recipeSet = new Set(Object.keys(state.recipes));
    state.unproduceableIds = new Set(
      itemIds.filter((i) =>
        state.data.itemAvailableRecipeIds[i].every((r) => !recipeSet.has(r)),
      ),
    );
  }
  //#endregion

  //#region Simplex
  /** Convert state to canonical tableau, solve using simplex, and parse solution */
  getSolution(state: MatrixState): MatrixSolution {
    const glpkResult = this.glpk(state);

    if (glpkResult.error) {
      // No solution found
      return {
        resultType: SimplexResultType.Failed,
        returnCode: glpkResult.returnCode,
        simplexStatus: glpkResult.status,
        unboundedRecipeId: glpkResult.unboundedRecipeId,
        surplus: {},
        unproduceable: {},
        excluded: {},
        recipes: {},
        time: 0,
        cost: rational.zero,
        itemIds: [],
        recipeIds: [],
        unproduceableIds: new Set(),
        excludedIds: new Set(),
      };
    }

    const itemIds = Object.keys(state.itemValues);
    const recipeIds = Object.keys(state.recipes);
    const { unproduceableIds, excludedIds } = state;
    const { surplus, unproduceable, excluded, recipes } = glpkResult;

    return {
      resultType: SimplexResultType.Solved,
      ...(glpkResult.formationPreferencesComplete == null
        ? {}
        : { formationPreferencesComplete: glpkResult.formationPreferencesComplete }),
      surplus,
      recipes,
      unproduceable,
      excluded,
      time: glpkResult.time,
      itemIds,
      recipeIds,
      unproduceableIds,
      excludedIds,
      cost: glpkResult.cost,
    };
  }

  itemCost(itemId: string, costKey: CostKey, state: MatrixState): number {
    const base =
      state.data.itemEntities[itemId]?.stack == null &&
      state.data.flags.has('fluidCostRatio')
        ? FACTORIO_FLUID_COST_RATIO
        : rational.one;
    const cost = state.costs[costKey];
    return base.mul(cost).toNumber();
  }

  glpk(state: MatrixState): GlpkResult {
    // Fixed machine targets are exact. A fractional number of array positions is infeasible.
    if (
      state.recipeObjectives.some(
        (objective) =>
          objective.type === ObjectiveType.Output &&
          objective.recipe.flags.has('formation') &&
          !objective.value.isInteger(),
      )
    ) {
      return {
        returnCode: 'ok',
        status: 'no_feasible',
        error: true,
        time: 0,
        cost: rational.zero,
        surplus: {},
        recipes: {},
        unproduceable: {},
        excluded: {},
      };
    }
    const itemIds = Object.keys(state.itemValues);
    const recipeIds = Object.keys(state.recipes);

    const m = new Model({ sense: 'min' });
    // Variables for recipes
    const recipeVarEntities: Entities<Variable> = {};
    // Variables for recipe output objectives, where lb and ub represent
    // objective quantity (no surplus allowed on recipe objectives)
    const recipeObjectiveVarEntities: Entities<Variable> = {};
    // Variables for (free) inputs, where ub represents input quantity
    const inputVarEntities: Entities<Variable> = {};
    // Variables for items that cannot be produced by any recipe
    const unproduceableVarEntities: Entities<Variable> = {};
    // Variables for items that have been excluded
    const excludedVarEntities: Entities<Variable> = {};
    // Variables for surplus values
    const surplusVarEntities: Entities<Variable> = {};
    // Variables for maximize item objectives
    const maximizeItemVarEntities: Entities<Variable> = {};
    // Variables for maximize recipe objectives
    const maximizeRecipeVarEntities: Entities<Variable> = {};
    // Track net output of items, for item output constraints
    const itemConstrEntities: Entities<Constraint> = {};
    // Track consumption of items, for item limit constraints
    const inputLimitConstrEntities: Entities<Constraint> = {};
    // Track number of machines for recipe maximization constraints
    const recipeObjectiveConstrEntities: Entities<Constraint> = {};
    // Variable for maximization ratio
    let hasIntegerConstraints = false;
    const environmentChoices: EnvironmentChoice[] = [];
    let formationLayout: FormationLayout | undefined;
    const config: VariableProperties = {
      obj: state.costs.maximize.toNumber(),
      lb: 0,
      name: 'maximize',
    };
    const maximizeVar = m.addVar(config);

    // Used to track quantities from maximization ratio
    let maximizeFactor = rational.zero;

    // Add recipe vars to model
    for (const recipeId of recipeIds) {
      const recipe = state.recipes[recipeId];
      const config: VariableProperties = {
        obj: (recipe.cost ?? rational.zero).toNumber(),
        lb: 0,
        name: recipeId,
      };

      // Add limit, if any
      const limit = state.recipeLimits[recipeId];
      if (limit) {
        config.ub = recipeCapacity(recipe, limit).toNumber();
      }

      if (state.environmentRunIds?.includes(recipeId)) {
        const override = state.environmentOverrides?.[recipeId];
        if (override != null) {
          config.ub = override.toNumber();
        } else {
          config.type = 'integer';
          hasIntegerConstraints = true;
        }
      }

      if (recipe.flags.has('formation') || recipeId.startsWith('transfer_')) {
        config.type = 'integer';
        hasIntegerConstraints = true;
      }

      recipeVarEntities[recipeId] = m.addVar(config);
    }

    // Add recipe objective vars to model
    for (const obj of state.recipeObjectives) {
      const config: VariableProperties = {
        lb: 0,
        name: obj.id,
      };

      if (
        obj.recipe.flags.has('formation') ||
        obj.recipe.id.startsWith('transfer_')
      ) {
        config.type = 'integer';
        hasIntegerConstraints = true;
      }

      // Set ub/lb if type is output, maximize will be set up later
      if (obj.type === ObjectiveType.Output) {
        config.ub = obj.value.toNumber();
        config.lb = obj.value.toNumber();
      }

      recipeObjectiveVarEntities[obj.id] = m.addVar(config);

      if (obj.type === ObjectiveType.Maximize) {
        switch (state.maximizeType) {
          case MaximizeType.Weight: {
            const varConfig: VariableProperties = {
              obj: obj.value.mul(state.costs.maximize).toNumber(),
              lb: 0,
              name: obj.id,
            };
            maximizeRecipeVarEntities[obj.id] = m.addVar(varConfig);
            const coeffs: [Variable, number][] = [
              [recipeObjectiveVarEntities[obj.id], 1],
              [maximizeRecipeVarEntities[obj.id], -1],
            ];
            const constrConfig: ConstraintProperties = {
              coeffs,
              lb: 0,
              name: obj.id,
            };
            recipeObjectiveConstrEntities[obj.id] = m.addConstr(constrConfig);
            break;
          }
          case MaximizeType.Ratio: {
            maximizeFactor = maximizeFactor.add(obj.value);
            const coeffs: [Variable, number][] = [
              [recipeObjectiveVarEntities[obj.id], 1],
              [maximizeVar, obj.value.inverse().toNumber()],
            ];
            const config: ConstraintProperties = {
              coeffs,
              lb: 0,
              name: obj.id,
            };
            recipeObjectiveConstrEntities[obj.id] = m.addConstr(config);
            break;
          }
        }
      }
    }

    if (state.environmentRunIds?.length) {
      const runIds = new Set(state.environmentRunIds);
      const sources = [
        ...recipeIds.filter((id) => !runIds.has(id)).map((id) => ({
          recipe: state.recipes[id],
          variable: recipeVarEntities[id],
        })),
        ...state.recipeObjectives.map((objective) => ({
          recipe: objective.recipe,
          variable: recipeObjectiveVarEntities[objective.id],
        })),
      ];
      const layout = addEnvironmentLayout(m, sources, recipeVarEntities, state.environmentOverrides);
      environmentChoices.push(...layout.choices);
      hasIntegerConstraints ||= layout.integer;
      formationLayout = layout.formation;
    }

    const limitedMachines: Variable[] = [];
    // ===== 硬编码机器数量上限与整数约束 =====
    if (state.data.modId === 'aef') {
      // TODO 目前的循环和硬编码都挺抽象的，之后要调整
      const machineLimits = state.objectives
        .filter((it) => it.type === ObjectiveType.MachineLimit)
        .map<[string, Rational]>((it) => [it.targetId, it.value]);
      const blackRecipe: Record<string, string[]> = {
        xiranite_oven_1: ['xiranite_enr_powder'],
      };

      for (const [machineId, limit] of machineLimits) {
        const coeffs: [Variable, number][] = [];

        // 处理普通配方变量
        for (const recipeId of recipeIds) {
          if (state.recipes[recipeId].producers.includes(machineId)) {
            if (!blackRecipe[machineId]?.includes(recipeId)) {
              recipeVarEntities[recipeId].type = 'integer';
              limitedMachines.push(recipeVarEntities[recipeId]);
            }
            coeffs.push([recipeVarEntities[recipeId], 1]);
            hasIntegerConstraints = true;
          }
        }

        // 处理配方目标变量（ObjectiveType.Output / Maximize）
        for (const obj of state.recipeObjectives) {
          if (obj.recipe.producers.includes(machineId)) {
            if (!blackRecipe[machineId]?.includes(obj.recipe.id)) {
              recipeObjectiveVarEntities[obj.id].type = 'integer';
              limitedMachines.push(recipeObjectiveVarEntities[obj.id]);
            }
            coeffs.push([recipeObjectiveVarEntities[obj.id], 1]);
            hasIntegerConstraints = true;
          }
        }

        if (coeffs.length > 0) {
          m.addConstr({
            coeffs,
            ub: limit.toNumber(),
            name: `machine-limit-${machineId}`,
          });
        }
      }

      // 净水节点限制
      if (
        recipeVarEntities['sewage-treat'] &&
        recipeVarEntities['sewage-treat-export']
      ) {
        const varSewageTreat = recipeVarEntities['sewage-treat'];
        varSewageTreat.ub = 3;
        const varSewageTreatExport = recipeVarEntities['sewage-treat-export'];
        varSewageTreatExport.ub = 1;
        const constraint = m.addConstr({
          ub: 3,
        });

        constraint.add(varSewageTreat, 1);
        constraint.add(varSewageTreatExport, 3);
      }
    }
    // ===== 结束：硬编码机器数量上限与整数约束 =====

    // Add unproduceable vars to model
    for (const itemId of state.unproduceableIds) {
      const obj = this.itemCost(itemId, 'unproduceable', state);
      const config: VariableProperties = {
        obj,
        lb: 0,
        name: itemId,
      };
      unproduceableVarEntities[itemId] = m.addVar(config);
    }

    // Add excluded vars to model
    for (const itemId of state.excludedIds) {
      const obj = this.itemCost(itemId, 'excluded', state);
      const config: VariableProperties = {
        obj,
        lb: 0,
        name: itemId,
      };
      excludedVarEntities[itemId] = m.addVar(config);
    }

    // Add input/output vars to model
    for (const itemId of itemIds) {
      const obj = this.itemCost(itemId, 'surplus', state);
      const config: VariableProperties = {
        obj,
        lb: 0,
        name: itemId,
      };
      surplusVarEntities[itemId] = m.addVar(config);

      const values = state.itemValues[itemId];
      if (values.in) {
        const inputConfig: VariableProperties = {
          lb: 0,
          ub: values.in.toNumber(),
          name: itemId,
        };
        inputVarEntities[itemId] = m.addVar(inputConfig);
      }
    }

    // Add net output and input item constraints to model
    const recipeObjectiveOutput: Entities<Entities<Rational>> = {};
    const formationOutputsByItem: Entities<[Variable, Rational][]> = {};
    const formationTotals: Variable[] = [];
    let multiWayOutputs = 0;
    for (const itemId of itemIds) {
      const values = state.itemValues[itemId];
      const netCoeffs: [Variable, number][] = [];
      const inputCoeffs: [Variable, number][] = [];
      const formationOutputs: [Variable, Rational][] = [];
      function addNetRate(
        variable: Variable,
        recipe: Recipe,
        rate: Rational,
      ): void {
        netCoeffs.push([variable, rate.toNumber()]);
        if (recipe.flags.has('formation') && rate.gt(rational.zero))
          formationOutputs.push([variable, rate]);
      }
      const ioRecipeIds = [
        ...state.data.itemAvailableIoRecipeIds[itemId],
        ...(state.environmentRunIds ?? []),
      ];
      ioRecipeIds.forEach((recipeId) => {
        const recipe = state.recipes[recipeId];
        if (recipe == null) return;

        const val = recipe.output[itemId];
        if (val?.nonzero()) {
          addNetRate(recipeVarEntities[recipeId], recipe, val);
        }

        if (recipe.in[itemId]) {
          inputCoeffs.push([
            recipeVarEntities[recipeId],
            recipe.in[itemId].div(recipe.time).toNumber(),
          ]);
        }
      });

      for (const obj of state.recipeObjectives) {
        const recipe = obj.recipe;
        const val = recipe.output[itemId];
        if (val?.nonzero()) {
          if (val.gt(rational.zero) && state.requireMachinesOutput) {
            if (recipeObjectiveOutput[itemId] == null)
              recipeObjectiveOutput[itemId] = {};
            recipeObjectiveOutput[itemId][obj.id] = val;
          } else {
            addNetRate(recipeObjectiveVarEntities[obj.id], recipe, val);
          }
        }

        if (recipe.in[itemId]) {
          inputCoeffs.push([
            recipeObjectiveVarEntities[obj.id],
            recipe.in[itemId].div(recipe.time).toNumber(),
          ]);
        }
      }

      const total = addFormationOutputTotal(m, formationOutputs);
      if (total) {
        formationTotals.push(total);
        if (formationOutputs.length > 2) multiWayOutputs++;
      }
      if (formationOutputs.length)
        formationOutputsByItem[itemId] = formationOutputs;

      // Add unproduceable coeff
      if (state.unproduceableIds.has(itemId)) {
        netCoeffs.push([unproduceableVarEntities[itemId], 1]);
      }

      // Add excluded coeff
      if (state.excludedIds.has(itemId)) {
        netCoeffs.push([excludedVarEntities[itemId], 1]);
      }

      // Add input coeff
      if (values.in) {
        netCoeffs.push([inputVarEntities[itemId], 1]);
      }

      // Add surplus coeff
      netCoeffs.push([surplusVarEntities[itemId], -1]);

      // Add maximize coeff
      if (values.max != null) {
        switch (state.maximizeType) {
          case MaximizeType.Weight: {
            const config: VariableProperties = {
              obj: values.max.mul(state.costs.maximize).toNumber(),
              lb: 0,
              name: itemId,
            };
            maximizeItemVarEntities[itemId] = m.addVar(config);
            netCoeffs.push([maximizeItemVarEntities[itemId], -1]);
            break;
          }
          case MaximizeType.Ratio: {
            maximizeFactor = maximizeFactor.add(values.max);
            netCoeffs.push([maximizeVar, values.max.inverse().toNumber()]);
            break;
          }
        }
      }

      const netConfig: ConstraintProperties = {
        coeffs: netCoeffs,
        lb: values.out.toNumber(),
        ub: values.out.toNumber(),
        name: itemId,
      };
      itemConstrEntities[itemId] = m.addConstr(netConfig);

      if (values.lim) {
        const inputConfig: ConstraintProperties = {
          coeffs: inputCoeffs,
          ub: values.lim.toNumber(),
          name: itemId,
        };
        inputLimitConstrEntities[itemId] = m.addConstr(inputConfig);
      }
    }

    /**
     * Scale maximize cost based on summed values from max objectives. This
     * helps prevent increases in values of maximize objectives from overtaking
     * the maximize cost and resulting in no production as the optimal solution.
     */
    maximizeVar.obj = maximizeVar.obj * maximizeFactor.toNumber();

    // Run GLPK simplex
    const start = Date.now();
    let priority: FormationPriority | undefined;
    if (formationLayout && multiWayOutputs > 1) {
      const devices = [
        ...(state.environmentRunIds ?? [])
          .filter((id) => id !== environmentSplitFurnace)
          .map((id) => recipeVarEntities[id]),
        formationLayout.forges,
      ].filter((v) => v.type !== 'continuous');
      priority = {
        totals: [...formationTotals, ...limitedMachines, ...devices].map((v) => v.id),
      };
      // Shared machine caps couple many equal-price layouts to the automatic gas bill.
      // Retain the original search for fixed bills and custom tier prices.
      if (
        limitedMachines.length &&
        state.environmentOverrides?.[environmentSplitFurnace] == null &&
        new Set(Object.values(formationOutputsByItem).flat().map(([v]) => v.obj)).size === 1
      ) {
        formationLayout.tightenPacking?.();
        priority.machines = [...limitedMachines, ...formationTotals, ...devices].map((v) => v.id);
      }
    }
    const picked = formationLayout
      ? optimizeFormation({
          model: m,
          layout: formationLayout,
          choices: environmentChoices,
          solve: (limitTime, presolve) =>
            this.glpkSimplex(m, hasIntegerConstraints, true, true, limitTime, presolve, priority),
          outputs: formationOutputsByItem,
          routes: [
            ...recipeIds
              .filter((id) =>
                !state.recipes[id].flags.has('formation') &&
                !state.environmentRunIds?.includes(id) &&
                recipeVarEntities[id].type !== 'continuous',
              )
              .map((id) => recipeVarEntities[id]),
            ...state.recipeObjectives
              .filter((objective) =>
                !objective.recipe.flags.has('formation') &&
                recipeObjectiveVarEntities[objective.id].type !== 'continuous',
              )
              .map((objective) => recipeObjectiveVarEntities[objective.id]),
          ],
        })
      : environmentChoices.length
      ? solveEnvironmentCases(
          m,
          environmentChoices,
          hasIntegerConstraints,
          () => this.glpkSimplex(m, hasIntegerConstraints, true),
        )
      : undefined;
    const [returnCode, status] = picked
      ? [picked.returnCode, picked.status]
      : this.glpkSimplex(
          m,
          hasIntegerConstraints,
          Boolean(state.environmentRunIds?.length),
        );
    const time = Date.now() - start;
    const surplus: Entities<Rational> = {};
    const unproduceable: Entities<Rational> = {};
    const excluded: Entities<Rational> = {};
    const recipes: Entities<Rational> = {};
    const cost = rational(
      picked?.cost ?? (hasIntegerConstraints && returnCode === 'ok' && status === 'optimal'
        ? m.valueMIP
        : m.value),
    );

    if (returnCode !== 'ok' || status !== 'optimal') {
      let ray: Constraint | Variable | undefined;
      try {
        ray = m.ray;
      } catch {
        // Ignore error
      }

      let unboundedRecipeId: string | undefined;
      if (ray && contains(recipeVarEntities, ray)) {
        unboundedRecipeId = ray.name;
      }

      return {
        returnCode,
        status,
        unboundedRecipeId,
        time,
        surplus,
        unproduceable,
        excluded,
        recipes,
        cost,
        error: true,
      };
    }

    const getValue = (variable: Variable): number => {
      return picked?.values
        ? picked.values[variable.id - 1]
        : hasIntegerConstraints ? variable.valueMIP : variable.value;
    };

    // Parse solution
    for (const itemId of itemIds) {
      const values = state.itemValues[itemId];
      const val = rational(getValue(surplusVarEntities[itemId]));
      if (val.nonzero()) surplus[itemId] = val;

      if (recipeObjectiveOutput[itemId]) {
        for (const objId of Object.keys(recipeObjectiveOutput[itemId])) {
          const outRat = recipeObjectiveOutput[itemId][objId];
          const recipeVal = getValue(recipeObjectiveVarEntities[objId]);
          const recipeValRat = rational(recipeVal);
          const val = recipeValRat.mul(outRat);
          values.out = values.out.add(val);
        }
      }

      if (values.max != null) {
        switch (state.maximizeType) {
          case MaximizeType.Ratio: {
            const maxVal = getValue(maximizeVar);
            const maxRat = rational(maxVal);
            const val = maxRat.mul(values.max);
            // Add maximize output to items output
            values.out = values.out.add(val);
            break;
          }
          case MaximizeType.Weight: {
            const maxVal = getValue(maximizeItemVarEntities[itemId]);
            const val = rational(maxVal);
            // Add maximize output to items output
            values.out = values.out.add(val);
            break;
          }
        }
      }
    }

    for (const recipeId of recipeIds) {
      const raw = getValue(recipeVarEntities[recipeId]);
      const val = rational(raw);
      if (val.nonzero()) recipes[recipeId] = val;
    }

    for (const itemId of state.unproduceableIds) {
      const val = rational(getValue(unproduceableVarEntities[itemId]));
      if (val.nonzero()) unproduceable[itemId] = val;
    }

    for (const itemId of state.excludedIds) {
      const val = rational(getValue(excludedVarEntities[itemId]));
      if (val.nonzero()) excluded[itemId] = val;
    }

    // Update recipe objective counts to account for maximizations
    state.recipeObjectives = state.recipeObjectives.map((o) =>
      spread(o, {
        value: rational(getValue(recipeObjectiveVarEntities[o.id])),
      }),
    );

    return {
      returnCode,
      status,
      ...(picked?.formationPreferencesComplete == null
        ? {}
        : { formationPreferencesComplete: picked.formationPreferencesComplete }),
      time,
      surplus,
      unproduceable,
      excluded,
      recipes,
      cost,
      error: false,
    };
  }

  /** Simplex method wrapper mainly for test mocking */
  glpkSimplex(
    model: Model,
    useIntopt = false,
    environmentConstraints = false,
    strictObjective = false,
    limitTime?: number,
    presolve = false,
    priority?: FormationPriority,
  ): [Simplex.ReturnCode | MIP.ReturnCode, Status] {
    const deadline = limitTime == null ? Infinity : performance.now() + limitTime;
    const remaining = (): number | undefined =>
      Number.isFinite(deadline) ? Math.max(1, Math.ceil(deadline - performance.now())) : undefined;
    let returnCode: Simplex.ReturnCode | MIP.ReturnCode =
      model.simplex({ ...simplexConfig, ...(limitTime == null ? {} : { limitTime }) });
    if (useIntopt && returnCode === 'ok') {
      if (performance.now() >= deadline) return ['time_limit', model.status];
      if (environmentConstraints && model.status === 'unbounded') {
        // An unbounded relaxation can still have no integer-feasible solution.
        const coefficients = model.vars.map((variable) => variable.obj);
        try {
          model.vars.forEach((variable) => (variable.obj = 0));
          const feasibilityCode = model.simplex({
            ...simplexConfig,
            ...(limitTime == null ? {} : { limitTime: remaining() }),
          });
          if (feasibilityCode !== 'ok' || (model.status as Status) !== 'optimal')
            return [feasibilityCode, model.status];
          if (performance.now() >= deadline) return ['time_limit', model.status];
          const mipCode = model.intopt({
            tolInt: 1e-9,
            ...(strictObjective ? { tolObj: 1e-15 } : {}),
            ...(limitTime == null ? {} : { limitTime: remaining() }),
          });
          const mipStatus = model.statusMIP;
          if (mipCode === 'ok' && mipStatus === 'optimal')
            return [returnCode, 'unbounded'];
          return [mipCode, mipStatus];
        } finally {
          model.vars.forEach((variable, index) => (variable.obj = coefficients[index]));
        }
      }
      if (environmentConstraints && model.status !== 'optimal')
        return [returnCode, model.status];
      // During the cost search, branch on capped machines before individual outputs.
      // Presolve renumbers columns, so only use original IDs on the full model.
      const machines = !presolve && limitTime == null ? priority?.machines : undefined;
      const columns = machines ?? priority?.totals;
      const callback: MIP.Options['callback'] = !presolve && columns?.length
        ? (tree): void => {
            if (tree.reason !== 'branch') return;
            const id = columns.find((column) => tree.canBranch(column));
            if (id != null) tree.branchUpon(id, 'general');
          }
        : undefined;
      returnCode = model.intopt(
        environmentConstraints
          ? {
              tolInt: 1e-9,
              ...(strictObjective ? { tolObj: 1e-15 } : {}),
              ...(presolve ? { presolve: true } : {}),
              // Reprocessing the full factory at each node costs more than it saves here.
              ...(machines ? { preprocessing: 'none' as const } : {}),
              ...(callback ? { callback } : {}),
              ...(limitTime == null ? {} : { limitTime: remaining() }),
            }
          : undefined,
      );
      return [returnCode, model.statusMIP];
    }
    return [returnCode, model.status];
  }
  //#endregion

  //#region Solution
  /** Update steps with matrix solution */
  updateSteps(solution: MatrixSolution, state: MatrixState): void {
    for (const itemId of Object.keys(state.itemValues)) {
      this.addItemStep(itemId, solution, state);
    }

    this.assignRecipes(solution, state);
    for (const recipe of Object.keys(solution.recipes).map(
      (r) => state.recipes[r],
    )) {
      this.addRecipeStep(recipe, solution, state);
    }

    for (const objective of state.recipeObjectives) {
      this.addRecipeStep(objective.recipe, solution, state, objective);
    }

    // Move output steps to the top of the list
    state.steps.sort(
      (a, b) => (a.output != null ? 0 : 1) - (b.output != null ? 0 : 1),
    );
  }

  /** Update steps with item from matrix solution */
  addItemStep(
    itemId: string,
    solution: MatrixSolution,
    state: MatrixState,
  ): void {
    const values = state.itemValues[itemId];
    const steps = state.steps;
    let output = rational.zero;
    state.data.itemAvailableIoRecipeIds[itemId].forEach((recipeId) => {
      const recipeAmt = solution.recipes[recipeId];
      if (recipeAmt == null) return;

      const recipe = state.recipes[recipeId];
      if (recipe?.out[itemId] == null) return;

      const amount = recipe.out[itemId]
        .mul(solution.recipes[recipe.id])
        .div(recipe.time);
      output = output.add(amount);
    });

    const input = state.itemValues[itemId].in;
    if (input) output = output.add(input);

    for (const objective of state.recipeObjectives) {
      const recipe = objective.recipe;
      if (!recipe.out[itemId]) continue;
      output = output.add(
        recipe.out[itemId].mul(objective.value).div(recipe.time),
      );
    }

    if (solution.unproduceable[itemId])
      output = output.add(solution.unproduceable[itemId]);

    if (solution.excluded[itemId])
      output = output.add(solution.excluded[itemId]);

    if (output.nonzero()) {
      // Simplify amounts via float parsing
      output = output.simplify();
      const step: Step = {
        id: steps.length.toString(),
        itemId,
        items: output,
      };
      if (values.out.gt(rational.zero)) {
        step.output = values.out;
        step.parents = { '': step.output };
      }

      steps.push(step);

      if (solution.surplus[itemId]?.nonzero()) {
        /**
         * Check for floating point errors in surplus amount. If surplus only
         * differs from output by a rounding error, set surplus to the output
         * amount, since that is the more reliable value.
         */
        const diff = output.sub(solution.surplus[itemId]).simplify();
        step.surplus = diff.isZero() ? step.items : solution.surplus[itemId];
      }
    }
  }

  /** Attempt to intelligently assign recipes to steps with no recipe */
  assignRecipes(solution: MatrixSolution, state: MatrixState): void {
    const steps = state.steps;
    const recipes = Object.keys(solution.recipes).map((r) => state.recipes[r]);
    recipes.push(...state.recipeObjectives.map((p) => p.recipe));
    // Check for exact id matches
    for (const step of steps.filter((s) => s.recipeId == null)) {
      const i = recipes.findIndex(
        (r) => r.id === step.itemId && r.produces.has(step.itemId),
      );
      if (i !== -1) {
        step.recipeId = recipes[i].id;
        recipes.splice(i, 1);
      }
    }

    // Find best recipe match for remaining steps
    const potentials: Entities<string[]> = {};
    for (const step of steps.filter((s) => s.recipeId == null)) {
      if (step.itemId) {
        const itemId = step.itemId;
        potentials[itemId] = recipes
          .filter((r) => r.output[itemId]?.gt(rational.zero))
          .sort((a, b) => b.output[itemId].sub(a.output[itemId]).toNumber())
          .map((r) => r.id);
      }
    }

    // Sort only based on output recipes, ignore input recipes
    const order = Object.keys(potentials).sort(
      (a, b) => potentials[a].length - potentials[b].length,
    );
    for (const itemId of order) {
      for (const option of potentials[itemId]) {
        if (!steps.some((s) => s.recipeId === option)) {
          const step = steps.find((s) => s.itemId === itemId);
          if (step) {
            step.recipeId = option;
            break;
          }
        }
      }
    }
  }

  /** Update steps with recipe from matrix solution */
  addRecipeStep(
    recipe: AdjustedRecipe,
    solution: MatrixSolution,
    state: MatrixState,
    recipeObjective?: RecipeObjective,
  ): void {
    const steps = state.steps;
    // Don't assign to any step that already has a recipe or objective assigned
    // (Those steps should have non-nullish machines)
    const options = steps.filter((s) => s.machines == null);
    // Look for a step that was selected to be associated with this recipe
    let step = options.find((s) => s.recipeId === recipe.id);
    if (!step) {
      // Look for any existing step that could be a match
      step = options.find(
        (s) =>
          s.recipeId == null &&
          s.itemId != null &&
          recipe.produces.has(s.itemId),
      );
    }

    if (!step) {
      // No step was found, need to create a new one for this recipe/objective
      const index = steps.findIndex(
        (s) => s.itemId && recipe.produces.has(s.itemId),
      );
      step = {
        id: steps.length.toString(),
      };
      if (index !== -1 && index < steps.length - 1) {
        steps.splice(index + 1, 0, step);
      } else {
        steps.push(step);
      }
    }

    step.recipeId = recipe.id;
    step.recipe = recipe;
    if (recipeObjective) {
      step.machines = recipeObjective.value;
      step.recipeObjectiveId = recipeObjective.id;
    } else {
      step.machines = solution.recipes[recipe.id].add(
        step.machines ?? rational.zero,
      );
    }

    this.rateSvc.adjustPowerPollution(step, recipe, state.data);
  }
  //#endregion
}
