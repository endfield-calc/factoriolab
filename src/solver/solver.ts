import { inject, Service } from '@angular/core';
import {
  Constraint,
  Model,
  Simplex,
  Status,
  Variable,
  VariableProperties,
} from 'glpk-ts';

import { AdjustedRecipe, Recipe } from '~/data/schema/recipe';
import { Rational, rational } from '~/rational/rational';
import {
  isRecipeObjective,
  ObjectiveState,
  RecipeObjective,
} from '~/state/objectives/objective';
import { ObjectiveType } from '~/state/objectives/objective-type';
import { GlpkAlgorithm } from '~/state/preferences/glpk-algorithm';
import {
  CostKey,
  FACTORIO_FLUID_COST_RATIO,
} from '~/state/settings/cost-settings';
import { AdjustedDataset, Dataset } from '~/state/settings/dataset';
import { MaximizeType } from '~/state/settings/maximize-type';
import { Settings } from '~/state/settings/settings';
import { fnPropsNotNullish } from '~/utils/nullish';
import { spread } from '~/utils/object';
import { contains } from '~/utils/record';

import {
  addEnvironmentLayout,
  ENVIRONMENT_TOLERANCE,
  EnvironmentChoice,
  solveEnvironmentCases,
  validateEnvironmentActivity,
} from './environment';
import { FormationLayout } from './formation-layout';
import {
  FORMATION_COST_TOLERANCE,
  formationBranching,
  solveFormationPlan,
} from './formation-plan';
import { GlpkReturnCode } from './glpk-result';
import { ItemValues } from './item-values';
import {
  addModelRow,
  bindModelRules,
  CalculationModelContext,
  checkedModelValue,
  finiteNumber,
  INTEGER_TOLERANCE,
  ModelBinding,
  ModelGlpkResult,
  modelQuantity,
  ModelRow,
  ModelRowProperties,
  ModelSimplexState,
  validateModelSolution,
} from './model-extension';
import { releaseGlpkModel } from './model-lifecycle';
import { SIMPLEX_CONFIG } from './simplex-config';
import { SimplexResult } from './simplex-result';
import { SimplexSolution } from './simplex-solution';
import { SimplexState } from './simplex-state';
import { Step } from './step';

@Service()
export class Solver {
  private readonly simplexConfig = inject<Simplex.Options>(SIMPLEX_CONFIG);

  solve(
    objectives: ObjectiveState[],
    settings: Settings,
    data: AdjustedDataset,
    paused: boolean,
    glpkAlgorithm: GlpkAlgorithm,
    modelContext?: CalculationModelContext,
  ): SimplexResult {
    if (paused) return { steps: [], resultType: 'paused' };

    if (objectives.length === 0) return { steps: [], resultType: 'skipped' };

    return this.solvePrepared(
      this.getState(objectives, settings, data, glpkAlgorithm, modelContext),
    );
  }

  /** Run the same solver locally or in a worker after recipe discovery. */
  solvePrepared(state: ModelSimplexState): SimplexResult {
    const solution = this.getSolution(state);

    if (solution.resultType === 'solved') {
      // Update steps with solution
      this.updateSteps(solution, state);
    }

    const result: SimplexResult = {
      steps: state.steps,
      resultType: solution.resultType,
      returnCode: solution.returnCode,
      simplexStatus: solution.simplexStatus,
      unboundedRecipeId: solution.unboundedRecipeId,
      time: solution.time,
      cost: solution.cost,
      ...(solution.formationPreferencesComplete == null
        ? {}
        : {
            formationPreferencesComplete: solution.formationPreferencesComplete,
          }),
    };
    const environment = state.modelContext?.environment;
    if (state.environmentRunIds?.length && environment) {
      const active = new Set<string>();
      if (solution.resultType === 'solved') {
        const totals = new Map<string, number>();
        const add = (recipe: Recipe, value: Rational): void => {
          const id = environment.demand(recipe)?.runId;
          if (id) totals.set(id, (totals.get(id) ?? 0) + value.toNumber());
        };
        for (const [id, value] of Object.entries(solution.recipes))
          if (!state.environmentRunIds.includes(id))
            add(state.recipes[id], value);
        for (const objective of state.recipeObjectives)
          add(objective.recipe, objective.value);
        for (const [id, value] of totals)
          if (value > ENVIRONMENT_TOLERANCE) active.add(id);
        for (const id of state.environmentRunIds)
          if (
            solution.recipes[id]?.nonzero() ||
            (environment.formationRunId === id &&
              environment.overrides[id] != null)
          )
            active.add(id);
      } else state.environmentRunIds.forEach((id) => active.add(id));
      result.environmentRuns = Object.fromEntries(
        state.environmentRunIds
          .filter((id) => active.has(id))
          .map((id) => [
            id,
            solution.resultType === 'solved'
              ? (solution.recipes[id] ?? rational.zero)
              : (environment.overrides[id] ?? rational.zero),
          ]),
      );
    }
    return result;
  }

  private addItemValue(
    obj: Record<string, ItemValues>,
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

  //#region Setup
  getState(
    objectives: ObjectiveState[],
    settings: Settings,
    data: AdjustedDataset,
    glpkAlgorithm: GlpkAlgorithm,
    modelContext?: CalculationModelContext,
  ): ModelSimplexState {
    if (modelContext) {
      for (const objective of objectives)
        if (
          isRecipeObjective(objective) &&
          [
            ObjectiveType.Output,
            ObjectiveType.Input,
            ObjectiveType.Maximize,
            ObjectiveType.Limit,
          ].includes(objective.type) &&
          objective.value.lt(rational.zero)
        )
          throw new Error(
            `Negative machine count for objective ${objective.id}`,
          );
    }

    // Set up state object
    const state: ModelSimplexState = {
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
      glpkAlgorithm,
    };
    if (modelContext) state.modelContext = modelContext;

    // An input alone must not mark its upstream recipes as already visited.
    const inputs: [string, Rational][] = [];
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
            // Machine inputs are folded directly into the balance, before availability rows.
            if (
              modelContext?.isAvailable?.(obj.recipe.id, obj.machineId) ===
              false
            )
              break;
            const capacity = modelContext?.environment?.demand(obj.recipe)
              ?.formation
              ? obj.value.floor()
              : obj.value;
            for (const itemId of Object.keys(obj.recipe.out).filter((i) =>
              obj.recipe.produces.has(i),
            )) {
              const rate = capacity.mul(obj.recipe.output[itemId]);
              inputs.push([itemId, rate]);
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
            inputs.push([obj.targetId, obj.value]);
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

    this.addEnvironmentRuns(state);
    for (const [itemId, rate] of inputs)
      this.addItemValue(state.itemValues, itemId, rate, 'in');

    // Simplify all maximize values to a ratio
    this.simplifyMaximizeValues(state);

    // Include any output-only items to calculate surplus
    this.addSurplusVariables(state);

    // Parse items that are unproduceable (no recipe available)
    this.parseUnproduceable(state);

    return state;
  }

  /** Follow fuel production recursively: it may itself require another environment. */
  private addEnvironmentRuns(state: ModelSimplexState): void {
    const environment = state.modelContext?.environment;
    if (!environment) return;
    const runs = new Set<string>();
    const inspected = new Set<Recipe>();
    let added = true;
    while (added) {
      added = false;
      for (const recipe of [
        ...Object.values(state.recipes),
        ...state.recipeObjectives.map((objective) => objective.recipe),
      ]) {
        if (inspected.has(recipe)) continue;
        inspected.add(recipe);
        const demand = environment.demand(recipe);
        if (demand) runs.add(demand.runId);
      }
      for (const id of runs) {
        if (state.recipes[id]) continue;
        const recipe = environment.runs[id];
        if (!recipe) throw new Error(`Missing environment recipe: ${id}`);
        state.recipes[id] = recipe;
        this.parseRecipeRecursively(recipe, state);
        // The gas may already have been encountered as an objective; revisit
        // its supply graph even when itemMatches found no new item.
        for (const itemId of Object.keys(recipe.in))
          if (state.itemIds.includes(itemId))
            this.parseItemRecursively(itemId, state);
        added = true;
      }
    }
    if (runs.size) state.environmentRunIds = [...runs];
  }

  /** Find matching recipes for an item that have not yet been parsed */
  private recipeMatches(itemId: string, state: SimplexState): Recipe[] {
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
  private itemMatches(recipe: Recipe, state: SimplexState): string[] {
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
  private parseRecipeRecursively(recipe: Recipe, state: SimplexState): void {
    const matches = this.itemMatches(recipe, state);
    for (const itemId of matches.filter((m) => state.itemIds.includes(m))) {
      this.parseItemRecursively(itemId, state);
    }
  }

  /** Look for recipes that output a passed item, recursively */
  private parseItemRecursively(itemId: string, state: SimplexState): void {
    const matches = this.recipeMatches(itemId, state);
    for (const recipe of matches) {
      this.parseRecipeRecursively(recipe, state);
    }
  }

  private simplifyMaximizeValues(state: SimplexState): void {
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
  private addSurplusVariables(state: SimplexState): void {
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
  private parseUnproduceable(state: SimplexState): void {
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
  private getSolution(state: SimplexState): SimplexSolution {
    const glpkResult = this.glpk(state);

    if (glpkResult.error) {
      // No solution found
      return {
        resultType: 'failed',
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
      resultType: 'solved',
      ...(glpkResult.status === 'feasible'
        ? { simplexStatus: 'feasible' as const }
        : {}),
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
      ...(glpkResult.formationPreferencesComplete == null
        ? {}
        : {
            formationPreferencesComplete:
              glpkResult.formationPreferencesComplete,
          }),
    };
  }

  private itemCost(
    itemId: string,
    costKey: CostKey,
    state: ModelSimplexState,
  ): number {
    const base =
      state.data.itemRecord[itemId]?.stack == null &&
      state.data.flags.has('fluidCostRatio')
        ? FACTORIO_FLUID_COST_RATIO
        : rational.one;
    const cost = state.costs[costKey];
    return state.modelContext
      ? finiteNumber(base.mul(cost), `${costKey} cost of ${itemId}`)
      : base.mul(cost).toNumber();
  }

  private glpk(state: ModelSimplexState): ModelGlpkResult {
    const itemIds = Object.keys(state.itemValues);
    const recipeIds = Object.keys(state.recipes);

    const m = new Model({ sense: 'min' });
    try {
      const bindings: ModelBinding[] = [];
      const rows: ModelRow[] = [];
      const environmentIntegers = new Set<Variable>();
      const environmentRunIds = new Set(state.environmentRunIds ?? []);
      const environment = state.modelContext?.environment;
      const modelNumber = (value: Rational, label: string): number =>
        state.modelContext ? finiteNumber(value, label) : value.toNumber();
      const addRow = (properties: ModelRowProperties): Constraint =>
        state.modelContext
          ? addModelRow(m, properties, rows)
          : m.addConstr(properties);
      // Variables for recipes
      const recipeVarRecord: Record<string, Variable> = {};
      // Variables for recipe output objectives, where lb and ub represent
      // objective quantity (no surplus allowed on recipe objectives)
      const recipeObjectiveVarRecord: Record<string, Variable> = {};
      // Variables for (free) inputs, where ub represents input quantity
      const inputVarRecord: Record<string, Variable> = {};
      // Variables for items that cannot be produced by any recipe
      const unproduceableVarRecord: Record<string, Variable> = {};
      // Variables for items that have been excluded
      const excludedVarRecord: Record<string, Variable> = {};
      // Variables for surplus values
      const surplusVarRecord: Record<string, Variable> = {};
      // Variables for maximize item objectives
      const maximizeItemVarRecord: Record<string, Variable> = {};
      // Variables for maximize recipe objectives
      const maximizeRecipeVarRecord: Record<string, Variable> = {};
      // Track net output of items, for item output constraints
      const balances: { target: number; coeffs: [Variable, number][] }[] = [];
      // Track consumption of items, for item limit constraints
      const inputLimitConstrRecord: Record<string, Constraint> = {};
      // Track number of machines for recipe maximization constraints
      const recipeObjectiveConstrRecord: Record<string, Constraint> = {};
      // Variable for maximization ratio
      const config: VariableProperties = {
        obj: modelNumber(
          state.costs.maximize,
          'maximize objective coefficient',
        ),
        lb: 0,
        name: 'maximize',
      };
      const maximizeVar = m.addVar(config);

      // Used to track quantities from maximization ratio
      let maximizeFactor = rational.zero;

      // Add recipe vars to model
      for (const recipeId of recipeIds) {
        const config: VariableProperties = {
          obj: modelNumber(
            state.recipes[recipeId].cost ?? rational.zero,
            `objective coefficient of ${recipeId}`,
          ),
          lb: 0,
          name: recipeId,
        };

        // Add limit, if any
        if (state.recipeLimits[recipeId]) {
          config.ub = modelNumber(
            state.recipeLimits[recipeId],
            `upper bound of ${recipeId}`,
          );
        }

        if (environmentRunIds.has(recipeId)) {
          if (!environment)
            throw new Error('Missing environment model context');
          const override = environment.overrides[recipeId];
          if (override != null) {
            if (override.lt(rational.zero))
              throw new Error(`Negative environment override: ${recipeId}`);
            config.ub = finiteNumber(
              override,
              `environment override ${recipeId}`,
            );
          } else config.type = 'integer';
        }

        recipeVarRecord[recipeId] = m.addVar(config);
        if (environmentRunIds.has(recipeId) && config.type === 'integer')
          environmentIntegers.add(recipeVarRecord[recipeId]);
        if (state.modelContext && !environmentRunIds.has(recipeId)) {
          bindings.push({
            description: {
              ref: { kind: 'recipe', id: recipeId },
              recipeId,
              machineId: state.modelContext.recipeSettings[recipeId]?.machineId,
            },
            variable: recipeVarRecord[recipeId],
            upper: state.recipeLimits[recipeId],
          });
        }
      }

      // Add recipe objective vars to model
      for (const obj of state.recipeObjectives) {
        const config: VariableProperties = {
          lb: 0,
          name: obj.id,
        };

        // Set ub/lb if type is output, maximize will be set up later
        if (obj.type === ObjectiveType.Output) {
          const bound = modelNumber(obj.value, `bound of objective ${obj.id}`);
          config.ub = bound;
          config.lb = bound;
        }

        recipeObjectiveVarRecord[obj.id] = m.addVar(config);
        if (state.modelContext) {
          bindings.push({
            description: {
              ref: { kind: 'objective', id: obj.id },
              recipeId: obj.recipe.id,
              machineId: obj.machineId,
            },
            variable: recipeObjectiveVarRecord[obj.id],
            ...(obj.type === ObjectiveType.Output ? { fixed: obj.value } : {}),
          });
        }

        if (obj.type === ObjectiveType.Maximize) {
          switch (state.maximizeType) {
            case MaximizeType.Weight: {
              const varConfig: VariableProperties = {
                obj: modelNumber(
                  obj.value.mul(state.costs.maximize),
                  `maximize objective coefficient of ${obj.id}`,
                ),
                lb: 0,
                name: obj.id,
              };
              maximizeRecipeVarRecord[obj.id] = m.addVar(varConfig);
              const coeffs: [Variable, number][] = [
                [recipeObjectiveVarRecord[obj.id], 1],
                [maximizeRecipeVarRecord[obj.id], -1],
              ];
              const constrConfig: ModelRowProperties = {
                coeffs,
                lb: 0,
                name: obj.id,
              };
              recipeObjectiveConstrRecord[obj.id] = addRow(constrConfig);
              break;
            }
            case MaximizeType.Ratio: {
              maximizeFactor = maximizeFactor.add(obj.value);
              const coeffs: [Variable, number][] = [
                [recipeObjectiveVarRecord[obj.id], 1],
                [
                  maximizeVar,
                  modelNumber(
                    obj.value.inverse(),
                    `maximize coefficient of objective ${obj.id}`,
                  ),
                ],
              ];
              const config: ModelRowProperties = {
                coeffs,
                lb: 0,
                name: obj.id,
              };
              recipeObjectiveConstrRecord[obj.id] = addRow(config);
              break;
            }
          }
        }
      }

      const environmentSources = [
        ...recipeIds
          .filter((id) => !environmentRunIds.has(id))
          .map((id) => ({
            recipe: state.recipes[id],
            variable: recipeVarRecord[id],
          })),
        ...state.recipeObjectives.map((objective) => ({
          recipe: objective.recipe,
          variable: recipeObjectiveVarRecord[objective.id],
        })),
      ];
      const layouts: FormationLayout[] = [];
      const environmentChoices: EnvironmentChoice[] =
        state.modelContext?.environment && environmentRunIds.size
          ? addEnvironmentLayout(
              m,
              state.modelContext.environment,
              environmentSources,
              recipeVarRecord,
              rows,
              environmentIntegers,
              layouts,
            )
          : [];

      // Add unproduceable vars to model
      for (const itemId of state.unproduceableIds) {
        const obj = this.itemCost(itemId, 'unproduceable', state);
        const config: VariableProperties = {
          obj,
          lb: 0,
          name: itemId,
        };
        unproduceableVarRecord[itemId] = m.addVar(config);
      }

      // Add excluded vars to model
      for (const itemId of state.excludedIds) {
        const obj = this.itemCost(itemId, 'excluded', state);
        const config: VariableProperties = {
          obj,
          lb: 0,
          name: itemId,
        };
        excludedVarRecord[itemId] = m.addVar(config);
      }

      // Add input/output vars to model
      for (const itemId of itemIds) {
        const obj = this.itemCost(itemId, 'surplus', state);
        const config: VariableProperties = {
          obj,
          lb: 0,
          name: itemId,
        };
        surplusVarRecord[itemId] = m.addVar(config);

        const values = state.itemValues[itemId];
        if (values.in) {
          const inputConfig: VariableProperties = {
            lb: 0,
            ub: modelNumber(values.in, `input upper bound of ${itemId}`),
            name: itemId,
          };
          inputVarRecord[itemId] = m.addVar(inputConfig);
        }
      }

      // Add net output and input item constraints to model
      const recipeObjectiveOutput: Record<
        string,
        Record<string, Rational>
      > = {};
      for (const itemId of itemIds) {
        const values = state.itemValues[itemId];
        const netCoeffs: [Variable, number][] = [];
        const inputCoeffs: [Variable, number][] = [];
        // A fully returned input may be absent from the net I/O index.
        const matches = values.lim
          ? recipeIds
          : new Set([
              ...state.data.itemAvailableIoRecipeIds[itemId],
              ...environmentRunIds,
            ]);
        matches.forEach((recipeId) => {
          const recipe = state.recipes[recipeId];
          if (recipe == null) return;

          const val = recipe.output[itemId];
          if (val?.nonzero()) {
            netCoeffs.push([
              recipeVarRecord[recipeId],
              modelNumber(
                val,
                `output coefficient of ${recipeId} for ${itemId}`,
              ),
            ]);
          }

          const input = (recipe.grossInput ?? recipe.in)[itemId];
          if (values.lim && input) {
            inputCoeffs.push([
              recipeVarRecord[recipeId],
              modelNumber(
                input.div(recipe.time),
                `input coefficient of ${recipeId} for ${itemId}`,
              ),
            ]);
          }
        });

        for (const obj of state.recipeObjectives) {
          const recipe = obj.recipe;
          const val = recipe.output[itemId];
          if (val?.nonzero()) {
            if (
              val.gt(rational.zero) &&
              state.requireMachinesOutput &&
              !obj.fixedSupply
            ) {
              recipeObjectiveOutput[itemId] ??= {};
              recipeObjectiveOutput[itemId][obj.id] = val;
            } else {
              netCoeffs.push([
                recipeObjectiveVarRecord[obj.id],
                modelNumber(
                  val,
                  `output coefficient of objective ${obj.id} for ${itemId}`,
                ),
              ]);
            }
          }

          const input = (recipe.grossInput ?? recipe.in)[itemId];
          if (values.lim && input) {
            inputCoeffs.push([
              recipeObjectiveVarRecord[obj.id],
              modelNumber(
                input.div(recipe.time),
                `input coefficient of objective ${obj.id} for ${itemId}`,
              ),
            ]);
          }
        }

        // Add unproduceable coeff
        if (state.unproduceableIds.has(itemId)) {
          netCoeffs.push([unproduceableVarRecord[itemId], 1]);
        }

        // Add excluded coeff
        if (state.excludedIds.has(itemId)) {
          netCoeffs.push([excludedVarRecord[itemId], 1]);
        }

        // Add input coeff
        if (values.in) {
          netCoeffs.push([inputVarRecord[itemId], 1]);
        }

        // Add surplus coeff
        netCoeffs.push([surplusVarRecord[itemId], -1]);

        // Add maximize coeff
        if (values.max != null) {
          switch (state.maximizeType) {
            case MaximizeType.Weight: {
              const config: VariableProperties = {
                obj: modelNumber(
                  values.max.mul(state.costs.maximize),
                  `maximize objective coefficient of ${itemId}`,
                ),
                lb: 0,
                name: itemId,
              };
              maximizeItemVarRecord[itemId] = m.addVar(config);
              netCoeffs.push([maximizeItemVarRecord[itemId], -1]);
              break;
            }
            case MaximizeType.Ratio: {
              maximizeFactor = maximizeFactor.add(values.max);
              netCoeffs.push([
                maximizeVar,
                modelNumber(
                  values.max.inverse(),
                  `maximize coefficient of ${itemId}`,
                ),
              ]);
              break;
            }
          }
        }

        const outputBound = modelNumber(
          values.out,
          `output bound of ${itemId}`,
        );
        const netConfig: ModelRowProperties = {
          coeffs: netCoeffs,
          lb: outputBound,
          ub: outputBound,
          name: itemId,
        };
        addRow(netConfig);
        if (state.modelContext)
          balances.push({ target: outputBound, coeffs: netCoeffs });

        if (values.lim) {
          const inputConfig: ModelRowProperties = {
            coeffs: inputCoeffs,
            ub: modelNumber(values.lim, `input limit of ${itemId}`),
            name: itemId,
          };
          inputLimitConstrRecord[itemId] = addRow(inputConfig);
        }
      }

      /**
       * Scale maximize cost based on summed values from max objectives. This
       * helps prevent increases in values of maximize objectives from overtaking
       * the maximize cost and resulting in no production as the optimal solution.
       */
      const numericMaximizeFactor = modelNumber(
        maximizeFactor,
        'maximize factor',
      );
      const maximizeCost = maximizeVar.obj * numericMaximizeFactor;
      if (state.modelContext && !Number.isFinite(maximizeCost))
        throw new Error('Non-finite maximize objective coefficient');
      if (
        state.modelContext &&
        maximizeCost === 0 &&
        maximizeVar.obj !== 0 &&
        numericMaximizeFactor !== 0
      )
        throw new Error(
          'Unrepresentable maximize objective coefficient: numeric underflow',
        );
      maximizeVar.obj = maximizeCost;

      const extension = state.modelContext
        ? bindModelRules(m, state.modelContext, bindings, rows)
        : {
            integerVariables: new Set<Variable>(),
            integerRows: [],
            infeasible: false,
          };
      if (extension.infeasible) {
        return {
          status: 'no_feasible',
          time: 0,
          surplus: {},
          unproduceable: {},
          excluded: {},
          recipes: {},
          cost: rational.zero,
          error: true,
        };
      }

      const integers = new Set([
        ...extension.integerVariables,
        ...environmentIntegers,
      ]);
      const mip = integers.size > 0;
      // Fixed machines contribute through columns, not the item target.
      const demands = balances.map(({ target }) => Math.abs(target));
      for (const { type, value, recipe } of state.recipeObjectives) {
        if (type !== ObjectiveType.Output || value.isZero()) continue;
        for (const rate of Object.values(recipe.output))
          demands.push(Math.abs(rate.toNumber() * value.toNumber()));
      }
      const smallFlow = 1e-6;
      const smallTarget = demands.some((n) => n > 0 && n <= smallFlow);
      // GLPK exact approximates ordinary fractions. Keep double precision at
      // integer boundaries in mixed plans and verify the smaller flows below.
      const refinement =
        demands.every((n) => n <= smallFlow) && smallTarget
          ? 'exact'
          : 'simplex';
      // Scale the same nonnegative bounds to prevent MIP roundoff from supplying
      // tiny inputs through negative flows. Keep these rows during preprocessing.
      if (smallTarget && mip) {
        for (const variable of m.vars)
          if (variable.lb === 0 && variable.type === 'continuous')
            m.addConstr({ coeffs: [[variable, 1e5]], lb: 0 });
      }
      // A high-yield recipe may require less input than the absolute LP tolerance.
      const balanced = (read: (v: Variable) => number): boolean =>
        balances.every(({ target, coeffs }) => {
          let actual = 0;
          let scale = Math.abs(target);
          for (const [column, rate] of coeffs) {
            const flow = rate * read(column);
            actual += flow;
            scale = Math.max(scale, Math.abs(flow));
          }
          return Math.abs(actual - target) <= scale * 1e-8;
        });
      let optimalityUncertain = smallTarget && mip;
      const environmentRuns = Object.fromEntries(
        [...environmentRunIds].map((id) => [id, recipeVarRecord[id]]),
      );
      const branching = formationBranching(
        layouts,
        extension.integerVariables,
        environmentIntegers,
        Object.values(environmentRuns),
      );
      const start = Date.now();
      const solveLinear = (
        limitTime?: number,
        algorithm: GlpkAlgorithm = smallTarget ? 'exact' : state.glpkAlgorithm,
      ): [GlpkReturnCode, Status] => {
        const started = Date.now();
        const result = this.glpkSimplex(
          m,
          algorithm,
          environmentRunIds.size > 0,
          limitTime,
        );
        if (
          result[0] !== 'ok' ||
          result[1] !== 'optimal' ||
          algorithm === 'exact' ||
          balanced((v) => Math.max(0, v.value))
        )
          return result;
        const remaining =
          limitTime == null ? undefined : limitTime - (Date.now() - started);
        if (remaining != null && remaining <= 0)
          return ['time_limit', 'undefined'];
        return this.glpkSimplex(
          m,
          'exact',
          environmentRunIds.size > 0,
          remaining,
        );
      };
      const solveModel = (
        limitTime?: number,
        preferMachines = false,
      ): [GlpkReturnCode, Status] => {
        const started = Date.now();
        let [code, current] = solveLinear(limitTime);
        if (code === 'ok' && current === 'optimal' && mip) {
          const remaining =
            limitTime == null ? undefined : limitTime - (Date.now() - started);
          if (remaining != null && remaining <= 0)
            return ['time_limit', 'undefined'];
          code = m.intopt({
            ...(limitTime == null || preferMachines ? branching : undefined),
            ...(smallTarget ? { preprocessing: 'none' } : {}),
            msgLevel: 'off',
            tolInt: environmentIntegers.size ? 1e-9 : INTEGER_TOLERANCE,
            ...(layouts.length ? { tolObj: FORMATION_COST_TOLERANCE } : {}),
            ...(remaining == null ? {} : { limitTime: remaining }),
          });
          current = m.statusMIP;
        }
        return [code, current];
      };
      const capture = (
        limitTime?: number,
        fixedRoute = false,
      ): ReturnType<typeof validateModelSolution> | undefined => {
        const started = Date.now();
        try {
          const validationRows = layouts.length
            ? [...rows, ...layouts.flatMap((layout) => layout.dynamicRows)]
            : rows;
          let result = validateModelSolution(
            m,
            validationRows,
            integers,
            extension.integerRows,
            mip,
            fixedRoute,
          );
          const initialCost = result.cost;
          if (mip && environmentRunIds.size) {
            const bounds = [...integers].map((variable) => ({
              variable,
              lower:
                variable.lb ?? (variable.type === 'binary' ? 0 : undefined),
              upper:
                variable.ub ?? (variable.type === 'binary' ? 1 : undefined),
            }));
            try {
              for (const { variable } of bounds) {
                const value = checkedModelValue(result.values, variable);
                variable.bounds = [value, value];
              }
              const [code, status] = solveLinear(
                limitTime == null
                  ? undefined
                  : Math.max(0, limitTime - (Date.now() - started)),
                refinement,
              );
              if (code !== 'ok' || status !== 'optimal') return undefined;
              result = validateModelSolution(
                m,
                validationRows,
                integers,
                extension.integerRows,
                false,
                fixedRoute,
              );
              if (
                Math.abs(result.cost - initialCost) >
                1e-7 * (1 + Math.abs(initialCost))
              )
                optimalityUncertain = true;
            } finally {
              for (const { variable, lower, upper } of bounds)
                variable.bounds = [lower, upper];
            }
          }
          if (
            environment &&
            !validateEnvironmentActivity(
              environment,
              environmentSources,
              environmentRuns,
              (variable) => checkedModelValue(result.values, variable),
            )
          )
            return undefined;
          return result;
        } catch {
          return undefined;
        }
      };
      let returnCode: GlpkReturnCode;
      let status: Status;
      let formationPreferencesComplete: boolean | undefined;
      let selected: ReturnType<typeof validateModelSolution> | undefined;
      if (!layouts.length && !environmentChoices.length) {
        [returnCode, status] = solveModel();
        if (
          returnCode === 'ok' &&
          status === 'optimal' &&
          environmentRunIds.size
        ) {
          selected = capture();
          if (!selected) {
            returnCode = 'failure';
            status = 'undefined';
          }
        }
      } else {
        const probe = (limitTime?: number): [GlpkReturnCode, Status] => {
          // An unbounded LP need not contain an integer-feasible point.
          const coefficients = m.vars.map((variable) => variable.obj);
          try {
            m.vars.forEach((variable) => (variable.obj = 0));
            return solveModel(limitTime);
          } finally {
            m.vars.forEach(
              (variable, index) => (variable.obj = coefficients[index]),
            );
          }
        };
        const picked = layouts.length
          ? solveFormationPlan(
              m,
              layouts,
              environmentChoices,
              solveModel,
              capture,
              probe,
              integers,
            )
          : solveEnvironmentCases(
              m,
              environmentChoices,
              mip,
              () => solveModel(),
              capture,
              probe,
            );
        formationPreferencesComplete = picked.formationPreferencesComplete;
        returnCode = picked.returnCode;
        status = picked.status;
        selected = picked.selected;
        if (picked.numericalUnresolved && selected) optimalityUncertain = true;
        if (picked.numericalUnresolved && !selected) {
          returnCode = 'failure';
          status = 'undefined';
        }
      }
      const checked =
        selected ??
        (state.modelContext && returnCode === 'ok' && status === 'optimal'
          ? validateModelSolution(m, rows, integers, extension.integerRows, mip)
          : undefined);
      if (checked && !balanced((v) => checkedModelValue(checked.values, v))) {
        returnCode = 'failure';
        status = 'undefined';
      }
      const time = Date.now() - start;
      const surplus: Record<string, Rational> = {};
      const unproduceable: Record<string, Rational> = {};
      const excluded: Record<string, Rational> = {};
      const recipes: Record<string, Rational> = {};
      const lpCost = selected
        ? rational(selected.cost)
        : mip
          ? rational.zero
          : rational(m.value);
      if (returnCode !== 'ok' || status !== 'optimal') {
        let ray: Constraint | Variable | undefined;
        if (!mip) {
          try {
            ray = m.ray;
          } catch {
            // Ignore error
          }
        }

        let unboundedRecipeId: string | undefined;
        if (ray && contains(recipeVarRecord, ray)) {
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
          cost: lpCost,
          error: true,
        };
      }

      const cost = mip && checked ? rational(checked.cost) : lpCost;
      const valueOf = (variable: Variable): number => {
        if (!checked) return variable.value;
        return checkedModelValue(checked.values, variable);
      };
      // Tiny recipe counts also affect the low digits of larger stocks.
      const preserveFlows =
        environmentRunIds.size ||
        smallTarget ||
        (checked &&
          [...checked.values.values()].some((v) => v > 0 && v < smallFlow));
      const quantity = (value: number): Rational =>
        preserveFlows ? modelQuantity(value) : rational(value);

      // Parse solution
      for (const itemId of itemIds) {
        const values = state.itemValues[itemId];
        const val = quantity(valueOf(surplusVarRecord[itemId]));
        if (val.nonzero()) surplus[itemId] = val;
        if (values.in && state.modelContext?.actualInputIds?.has(itemId))
          values.in = quantity(valueOf(inputVarRecord[itemId]));

        if (recipeObjectiveOutput[itemId]) {
          for (const objId of Object.keys(recipeObjectiveOutput[itemId])) {
            const outRat = recipeObjectiveOutput[itemId][objId];
            const recipeVal = valueOf(recipeObjectiveVarRecord[objId]);
            const recipeValRat = quantity(recipeVal);
            const val = recipeValRat.mul(outRat);
            values.out = values.out.add(val);
          }
        }

        if (values.max != null) {
          switch (state.maximizeType) {
            case MaximizeType.Ratio: {
              const maxVal = valueOf(maximizeVar);
              const maxRat = quantity(maxVal);
              const val = maxRat.mul(values.max);
              // Add maximize output to items output
              values.out = values.out.add(val);
              break;
            }
            case MaximizeType.Weight: {
              const maxVal = valueOf(maximizeItemVarRecord[itemId]);
              const val = quantity(maxVal);
              // Add maximize output to items output
              values.out = values.out.add(val);
              break;
            }
          }
        }
      }

      for (const recipeId of recipeIds) {
        const val = quantity(valueOf(recipeVarRecord[recipeId]));
        if (val.nonzero()) recipes[recipeId] = val;
      }

      for (const itemId of state.unproduceableIds) {
        const val = quantity(valueOf(unproduceableVarRecord[itemId]));
        if (val.nonzero()) unproduceable[itemId] = val;
      }

      for (const itemId of state.excludedIds) {
        const val = quantity(valueOf(excludedVarRecord[itemId]));
        if (val.nonzero()) excluded[itemId] = val;
      }

      // Update recipe objective counts to account for maximizations
      state.recipeObjectives = state.recipeObjectives.map((o) =>
        spread(o, {
          value:
            preserveFlows && o.type === ObjectiveType.Output
              ? o.value
              : quantity(valueOf(recipeObjectiveVarRecord[o.id])),
        }),
      );

      return {
        returnCode,
        status: optimalityUncertain ? 'feasible' : status,
        ...(formationPreferencesComplete == null
          ? {}
          : { formationPreferencesComplete }),
        time,
        surplus,
        unproduceable,
        excluded,
        recipes,
        cost,
        error: false,
      };
    } finally {
      if (state.modelContext?.environment) releaseGlpkModel(m);
    }
  }

  /** Simplex method wrapper mainly for test mocking */
  private glpkSimplex(
    model: Model,
    glpkAlgorithm: GlpkAlgorithm,
    environmentConstraints = false,
    limitTime?: number,
  ): [GlpkReturnCode, Status] {
    const options = environmentConstraints
      ? {
          ...this.simplexConfig,
          tolPrimal: Math.min(this.simplexConfig.tolPrimal ?? 1e-7, 1e-9),
        }
      : this.simplexConfig;
    const returnCode = model[glpkAlgorithm](
      limitTime == null
        ? options
        : {
            ...options,
            limitTime: Math.min(limitTime, options.limitTime ?? limitTime),
          },
    );
    return [returnCode, model.status];
  }
  //#endregion

  //#region Solution
  /** Convert an already solved model into the standard production steps. */
  buildSteps(solution: SimplexSolution, state: SimplexState): Step[] {
    this.updateSteps(solution, state);
    return state.steps;
  }

  /** Update steps with matrix solution */
  private updateSteps(solution: SimplexSolution, state: SimplexState): void {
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
  private addItemStep(
    itemId: string,
    solution: SimplexSolution,
    state: SimplexState,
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
      if (output.abs().gte(rational(1n, 1000000n))) output = output.simplify();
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
        const diff = output.sub(solution.surplus[itemId]);
        const roundoff = diff.gt(rational.zero)
          ? diff.toNumber() <= Number.EPSILON * output.toNumber()
          : diff.simplify().isZero();
        step.surplus = roundoff ? step.items : solution.surplus[itemId];
      }
    }
  }

  /** Attempt to intelligently assign recipes to steps with no recipe */
  private assignRecipes(solution: SimplexSolution, state: SimplexState): void {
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
    const potentials = steps
      .filter((s) => s.recipeId == null)
      .filter(fnPropsNotNullish('itemId', 'items'))
      .sort((a, b) => b.items.sub(a.items).toNumber())
      .reduce<Record<string, string[]>>((res, step) => {
        const itemId = step.itemId;
        res[itemId] = recipes
          .filter((r) => r.output[itemId]?.gt(rational.zero))
          .sort((a, b) => b.output[itemId].sub(a.output[itemId]).toNumber())
          .map((r) => r.id);
        return res;
      }, {});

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
  private addRecipeStep(
    recipe: AdjustedRecipe,
    solution: SimplexSolution,
    state: SimplexState,
    recipeObjective?: RecipeObjective,
  ): void {
    const steps = state.steps;
    // Don't assign to any step that already has a recipe or objective assigned
    // (Those steps should have non-nullish machines)
    const options = steps.filter((s) => s.machines == null);
    // Look for a step that was selected to be associated with this recipe
    let step = options.find((s) => s.recipeId === recipe.id);
    // Look for any existing step that could be a match
    step ??= options.find(
      (s) =>
        s.recipeId == null && s.itemId != null && recipe.produces.has(s.itemId),
    );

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

    this.adjustPowerPollution(step, recipe, state.data);
  }

  private adjustPowerPollution(
    step: Step,
    recipe: Recipe,
    data: Dataset,
  ): void {
    if (step.machines?.nonzero() && !recipe.part) {
      if (recipe.drain?.nonzero() || recipe.consumption?.nonzero()) {
        // Reset power
        step.power = rational.zero;

        // Calculate drain
        if (recipe.drain?.nonzero()) {
          let machines = step.machines.ceil();
          if (data.flags.has('inactiveDrain')) {
            // In DSP drain is not cumulative; only add for inactive machines
            machines = machines.sub(step.machines);
          }

          step.power = step.power.add(machines.mul(recipe.drain));
        }
        // Calculate consumption
        if (recipe.consumption?.nonzero())
          step.power = step.power.add(step.machines.mul(recipe.consumption));
      }

      // Calculate pollution
      if (recipe.pollution?.nonzero())
        step.pollution = step.machines.mul(recipe.pollution);
    }
  }
  //#endregion
}
