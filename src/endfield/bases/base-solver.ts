import { Model, Simplex, Status, Variable } from 'glpk-ts';

import { AdjustedRecipe } from '~/data/schema/recipe';
import {
  EndfieldState,
  ResourceId,
  resourceIds,
  resourceObjectiveId,
  resourceRecipes,
} from '~/endfield/domain/model';
import { compileEndfieldRules } from '~/endfield/domain/rules';
import {
  EndfieldTransferData,
  transferBatches,
} from '~/endfield/domain/transfer';
import { Rational, rational } from '~/rational/rational';
import {
  addEnvironmentLayout,
  EnvironmentChoice,
  EnvironmentModelContext,
  EnvironmentOutcome,
  satisfiesChoice,
  solveEnvironmentCases,
  validateEnvironmentActivity,
} from '~/solver/environment';
import {
  FormationLayout,
  formationOutputUnits,
} from '~/solver/formation-layout';
import {
  FORMATION_COST_TOLERANCE,
  formationBranching,
  solveFormationPlan,
} from '~/solver/formation-plan';
import type { GlpkReturnCode } from '~/solver/glpk-result';
import {
  addModelRow,
  bindModelRules,
  CalculationModelContext,
  checkedModelValue,
  finiteNumber,
  INTEGER_TOLERANCE,
  ModelBinding,
  modelQuantity,
  ModelRow,
  validateModelSolution,
} from '~/solver/model-extension';
import { releaseGlpkModel } from '~/solver/model-lifecycle';
import type { SimplexResultType } from '~/solver/simplex-result-type';
import { SimplexSolution } from '~/solver/simplex-solution';
import { SimplexState } from '~/solver/simplex-state';
import type { Solver } from '~/solver/solver';
import type { Step } from '~/solver/step';
import {
  ObjectiveSettings,
  ObjectiveState,
  RecipeObjective,
} from '~/state/objectives/objective';
import { ObjectiveType } from '~/state/objectives/objective-type';
import { ObjectiveUnit } from '~/state/objectives/objective-unit';
import type { GlpkAlgorithm } from '~/state/preferences/glpk-algorithm';
import type { RecipeSettings } from '~/state/recipes/recipe-settings';
import type { AdjustedDataset } from '~/state/settings/dataset';
import type { Settings } from '~/state/settings/settings';

import { isAvailable } from './base-availability';
import { baseMaximization, BaseOrders, baseOrders } from './base-objectives';

export interface BasePlanBase {
  readonly id: string;
  /** Net local production to deposit, in items per second. */
  readonly targets: Readonly<Record<string, Rational>>;
  /** Normalized limits, machine orders and maximization weights. */
  readonly objectives?: readonly ObjectiveState[];
  readonly requireMachinesOutput?: boolean;
  readonly environmentOverrides: Readonly<Record<string, Rational>>;
}

export interface BasePlanRegion {
  readonly data: AdjustedDataset;
  readonly settings: Settings;
  readonly recipeSettings: Readonly<Record<string, RecipeSettings>>;
  readonly fixed: readonly ObjectiveSettings[];
  /** Resource item IDs that can be mined in this region. */
  readonly mineIds: ReadonlySet<string>;
  /** Forced physical extraction rates for this region, in items per second. */
  readonly resourceRates: Readonly<Record<ResourceId, Rational>>;
  readonly environment?: EnvironmentModelContext;
}

export interface BasePlanInput {
  readonly solver: Solver;
  readonly bases: readonly BasePlanBase[];
  readonly regionId: string;
  readonly region: BasePlanRegion;
  readonly state: EndfieldState;
  readonly glpkAlgorithm: GlpkAlgorithm;
  readonly transfer?: EndfieldTransferData;
  readonly paused?: boolean;
  readonly simplexConfig?: Simplex.Options;
}

export interface WarehouseFlow {
  /** Material withdrawn from the shared regional warehouse, items per second. */
  readonly input: Readonly<Record<string, Rational>>;
  /** Material deposited in the shared regional warehouse, items per second. */
  readonly output: Readonly<Record<string, Rational>>;
}

export interface BasePlanBaseResult {
  readonly steps: Step[];
  readonly warehouse: WarehouseFlow;
  readonly environmentRuns: Readonly<Record<string, Rational>>;
}

export interface BasePlanRegionResult {
  readonly supplySteps: Step[];
  readonly supplyWarehouse: WarehouseFlow;
  /** Final positive regional inventory rate, items per second. */
  readonly inventory: Readonly<Record<string, Rational>>;
  /** Actual external material supplied, items per second. */
  readonly external: Readonly<Record<string, Rational>>;
}

export interface BasePlanTransfer {
  readonly from: string;
  readonly to: string;
  readonly itemId: string;
  readonly rate: Rational;
}

export interface BasePlanResult {
  readonly resultType: SimplexResultType;
  /** A numerical consistency check failed; this does not prove infeasibility. */
  readonly numericalFailure?: true;
  /** Whether all formation layout preferences were optimized. */
  readonly formationPreferencesComplete?: boolean;
  readonly bases: Readonly<Record<string, BasePlanBaseResult>>;
  readonly regions: Readonly<Record<string, BasePlanRegionResult>>;
  readonly transfers: readonly BasePlanTransfer[];
  readonly returnCode?: GlpkReturnCode;
  readonly simplexStatus?: Status;
  readonly time?: number;
  readonly cost?: Rational;
}

type Terms = [Variable, number][];

interface ProductionGraph {
  readonly pending: string[];
  readonly discovered: Set<string>;
  readonly recipes: Set<string>;
  readonly disposal: Set<string>;
  readonly runs: Set<string>;
}

interface OwnedRecipe {
  readonly recipe: AdjustedRecipe;
  readonly variable: Variable;
  readonly objective?: ObjectiveSettings;
}

function ordered(item: OwnedRecipe): boolean {
  return !!item.objective && !item.objective.fixedSupply;
}

function delivered(
  item: OwnedRecipe,
  base: BasePlanBase,
): item is OwnedRecipe & { objective: ObjectiveSettings } {
  return (
    ordered(item) &&
    (item.objective?.type === ObjectiveType.Maximize ||
      !!base.requireMachinesOutput)
  );
}

interface BaseModel {
  readonly base: BasePlanBase;
  readonly orders?: BaseOrders;
  readonly maxima: Map<string, Variable>;
  readonly graph: ProductionGraph;
  readonly recipes: OwnedRecipe[];
  readonly runs: Record<string, Variable>;
  readonly environment?: EnvironmentModelContext;
}

interface RegionModel {
  readonly terms: Map<string, Terms>;
  readonly exactTerms: Map<string, [Variable, Rational][]>;
  readonly supplies: OwnedRecipe[];
  readonly inventory: Record<string, Variable>;
  readonly targetInventory: Record<string, Variable>;
  readonly retained: Map<string, [Variable, Rational][]>;
  readonly deliveries: Map<string, Rational>;
  readonly external: Record<string, Variable>;
}

interface CalculatedFlow {
  readonly warehouse: WarehouseFlow;
  /** Inputs indistinguishable from local cancellation at float precision. */
  readonly roundoffInputs: ReadonlySet<string>;
}

// Recycling and maximization choices share a search budget across all owners.
const LOCAL_SEARCH_MS = 2000;

function requiredEntry<T>(map: ReadonlyMap<string, T>, id: string): T {
  const value = map.get(id);
  if (value == null) throw new Error(`Missing model entry: ${id}`);
  return value;
}

function addRate(
  result: Record<string, Rational>,
  id: string,
  value: Rational,
): void {
  result[id] = (result[id] ?? rational.zero).add(value);
}

/** Keep a physical tail unless simplification is within one float rounding. */
function simplifyRate(value: Rational): Rational {
  const number = value.toNumber();
  if (!Number.isFinite(number)) return value;
  const simplified = value.simplify();
  const rounding = Number.EPSILON * Math.abs(number);
  return Math.abs(simplified.toNumber() - number) <= rounding
    ? simplified
    : value;
}

class NumericalSolutionError extends Error {}

function flow(
  recipes: readonly OwnedRecipe[],
  values: ReadonlyMap<Variable, number>,
): CalculatedFlow {
  const net: Record<string, Rational> = {};
  const positive = new Set<string>();
  const negative = new Set<string>();
  const uncertainty: Record<string, number> = {};
  for (const { recipe, variable } of recipes) {
    const raw = checkedModelValue(values, variable);
    const count = modelQuantity(raw);
    for (const [id, rate] of Object.entries(recipe.output)) {
      addRate(net, id, rate.mul(count));
      if (count.nonzero() && rate.gt(rational.zero)) positive.add(id);
      if (count.nonzero() && rate.lt(rational.zero)) negative.add(id);
      const conversion = Math.abs(count.toNumber() - raw);
      uncertainty[id] =
        (uncertainty[id] ?? 0) +
        Math.abs(rate.toNumber()) *
          (conversion + Number.EPSILON * Math.abs(raw) * 4);
    }
  }
  const input: Record<string, Rational> = {};
  const output: Record<string, Rational> = {};
  const roundoffInputs = new Set<string>();
  for (const [id, rate] of Object.entries(net)) {
    // GLPK returns floating point results; use the same simplification as Step generation.
    const simplified = simplifyRate(rate);
    if (simplified.gt(rational.zero)) output[id] = simplified;
    else if (simplified.lt(rational.zero)) {
      input[id] = simplified.inverse();
      if (
        positive.has(id) &&
        negative.has(id) &&
        rate.abs().lte(modelQuantity(uncertainty[id] ?? 0))
      )
        roundoffInputs.add(id);
    }
  }
  return { warehouse: { input, output }, roundoffInputs };
}

/** Construct native Steps directly from the joint solution, without a second LP. */
function buildSteps(
  solver: Solver,
  region: BasePlanRegion,
  owned: readonly OwnedRecipe[],
  warehouse: WarehouseFlow,
  values: ReadonlyMap<Variable, number>,
  glpkAlgorithm: GlpkAlgorithm,
): Step[] {
  const recipes: Record<string, AdjustedRecipe> = {};
  const recipeValues: Record<string, Rational> = {};
  const recipeObjectives: RecipeObjective[] = [];
  for (const { recipe, variable, objective } of owned) {
    const count = modelQuantity(checkedModelValue(values, variable));
    if (!count.nonzero()) continue;
    if (objective) {
      recipeObjectives.push({
        ...objective,
        recipe,
        value: count,
        unit: ObjectiveUnit.Machines,
      });
    } else {
      recipes[recipe.id] = recipe;
      addRate(recipeValues, recipe.id, count);
    }
  }
  const itemValues: SimplexState['itemValues'] = {};
  const io: Record<string, string[]> = {};
  const include = (id: string): void => {
    itemValues[id] ??= { out: warehouse.output[id] ?? rational.zero };
    io[id] ??= [];
  };
  for (const id of [
    ...Object.keys(warehouse.input),
    ...Object.keys(warehouse.output),
  ])
    include(id);
  for (const recipe of Object.values(recipes)) {
    for (const id of new Set([
      ...Object.keys(recipe.in),
      ...Object.keys(recipe.out),
    ])) {
      include(id);
      io[id].push(recipe.id);
    }
  }
  for (const objective of recipeObjectives)
    for (const id of new Set([
      ...Object.keys(objective.recipe.in),
      ...Object.keys(objective.recipe.out),
    ]))
      include(id);
  for (const [id, amount] of Object.entries(warehouse.input))
    itemValues[id].in = amount;
  const state: SimplexState = {
    objectives: [],
    recipeObjectives,
    steps: [],
    recipes,
    itemValues,
    recipeLimits: {},
    unproduceableIds: new Set(),
    excludedIds: new Set(),
    itemIds: Object.keys(itemValues),
    data: { ...region.data, itemAvailableIoRecipeIds: io },
    maximizeType: region.settings.maximizeType,
    requireMachinesOutput: false,
    costs: region.settings.costs,
    hasSurplusCost: region.settings.costs.surplus.gt(rational.zero),
    glpkAlgorithm,
  };
  const solution: SimplexSolution = {
    resultType: 'solved',
    time: 0,
    cost: rational.zero,
    itemIds: Object.keys(itemValues),
    recipeIds: Object.keys(recipes),
    unproduceableIds: new Set(),
    excludedIds: new Set(),
    surplus: {},
    unproduceable: {},
    excluded: {},
    recipes: recipeValues,
  };
  const steps = solver.buildSteps(solution, state);
  for (const step of steps) {
    if (!step.itemId || !step.items) continue;
    let gross = warehouse.input[step.itemId] ?? rational.zero;
    for (const { recipe, variable } of owned) {
      const output = recipe.out[step.itemId];
      if (output)
        gross = gross.add(
          output
            .div(recipe.time)
            .mul(modelQuantity(checkedModelValue(values, variable))),
        );
    }
    if (gross.nonzero()) step.items = simplifyRate(gross);
  }
  return steps;
}

/** Solve the selected region's bases together against their shared warehouse. */
export function solveBasePlan(input: BasePlanInput): BasePlanResult {
  const empty = (resultType: SimplexResultType): BasePlanResult => ({
    resultType,
    bases: {},
    regions: {},
    transfers: [],
  });
  if (input.paused) return empty('paused');
  const { region, regionId } = input;
  const ids = new Set<string>();
  const activeBases: (BasePlanBase & { orders: BaseOrders })[] = [];
  for (const base of input.bases) {
    if (ids.has(base.id)) throw new Error(`Duplicate base: ${base.id}`);
    ids.add(base.id);
    const orders = baseOrders(base, region);
    if (!orders) return empty('failed');
    let active = orders.machines.length > 0 || orders.maximize.size > 0;
    for (const [id, value] of Object.entries(base.targets)) {
      if (value.isZero()) continue;
      // A saved target can disappear when its event closes. Keep the saved
      // state editable and report a failed calculation to the caller.
      if (!region.data.itemRecord[id]) return empty('failed');
      if (value.lt(rational.zero))
        throw new Error(`Negative base target: ${id}`);
      if (value.nonzero()) active = true;
    }
    for (const [id, value] of Object.entries(base.environmentOverrides))
      if (value.lt(rational.zero))
        throw new Error(`Negative environment override: ${id}`);
    if (active) activeBases.push({ ...base, orders });
  }
  for (const id of resourceIds) {
    const rate = region.resourceRates[id];
    if (rate == null || rate.lt(rational.zero))
      throw new Error(`Invalid resource rate: ${regionId}/${id}`);
  }
  if (
    !activeBases.length &&
    resourceIds.every((id) => region.resourceRates[id].isZero())
  )
    return empty('skipped');

  const createGraph = (): ProductionGraph => ({
    pending: [],
    discovered: new Set(),
    recipes: new Set(),
    disposal: new Set(),
    runs: new Set(),
  });
  const regionItems = new Set<string>();
  const addItem = (
    graph: ProductionGraph,
    id: string,
    discover = true,
  ): void => {
    if (!region.data.itemRecord[id])
      throw new Error(`Unknown item ${id} in region ${regionId}`);
    regionItems.add(id);
    if (discover && !graph.discovered.has(id)) {
      graph.discovered.add(id);
      if (!region.settings.excludedItemIds.has(id)) graph.pending.push(id);
    }
  };
  interface Supply {
    resourceId: (typeof resourceIds)[number];
    objective: ObjectiveSettings;
    recipe: AdjustedRecipe;
  }
  const supplies: Supply[] = [];
  for (const id of resourceIds) {
    if (!region.resourceRates[id].nonzero() || !region.mineIds.has(id))
      continue;
    const objective = region.fixed.find(
      (entry) => entry.id === resourceObjectiveId(id),
    );
    if (
      !objective?.recipe ||
      objective.type !== ObjectiveType.Output ||
      objective.unit !== ObjectiveUnit.Machines
    )
      throw new Error(`Missing adjusted resource objective: ${regionId}/${id}`);
    const recipe = objective.recipe;
    if (!recipe.output[id]?.gt(rational.zero))
      throw new Error(`Invalid resource output: ${regionId}/${id}`);
    if (!isAvailable(region, recipe.id, objective.machineId)) continue;
    supplies.push({
      resourceId: id,
      objective: { ...objective, fixedSupply: true },
      recipe,
    });
    for (const itemId of new Set([
      ...Object.keys(recipe.in),
      ...Object.keys(recipe.out),
    ]))
      regionItems.add(itemId);
  }

  // Each base can start production only for its own goals and their inputs.
  const expand = (
    graph: ProductionGraph,
    explicit: AdjustedRecipe[] = [],
  ): void => {
    const { data, environment } = region;
    const include = (recipe: AdjustedRecipe): void => {
      for (const ingredient of Object.keys(recipe.in))
        addItem(graph, ingredient);
      for (const product of Object.keys(recipe.out))
        addItem(graph, product, false);
      const demand = environment?.demand(recipe);
      if (demand && environment && !graph.runs.has(demand.runId)) {
        const run = environment.runs[demand.runId];
        if (!run)
          throw new Error(`Missing environment recipe: ${demand.runId}`);
        graph.runs.add(demand.runId);
        for (const ingredient of Object.keys(run.in))
          addItem(graph, ingredient);
        for (const product of Object.keys(run.out))
          addItem(graph, product, false);
      }
    };
    for (const recipe of explicit) include(recipe);
    while (graph.pending.length) {
      const item = graph.pending.pop();
      if (item == null) break;
      for (const id of data.itemAvailableRecipeIds[item] ?? []) {
        if (graph.recipes.has(id)) continue;
        const recipe = data.adjustedRecipe[id];
        if (
          !recipe ||
          !isAvailable(region, id, region.recipeSettings[id]?.machineId)
        )
          continue;
        const mine = resourceIds.find((key) => resourceRecipes[key] === id);
        if (mine) continue;
        graph.recipes.add(id);
        include(recipe);
      }
    }
    // A disposal recipe has no product to discover from a target. Only offer
    // treatment for waste this owner can produce, without opening new inputs.
    for (const producer of [
      ...explicit,
      ...Array.from(graph.recipes, (id) => data.adjustedRecipe[id]),
    ]) {
      if (!producer.output['liquid_sewage']?.gt(rational.zero)) continue;
      for (const sink of data.itemAvailableIoRecipeIds['liquid_sewage']) {
        if (graph.recipes.has(sink)) continue;
        const recipe = data.adjustedRecipe[sink];
        if (
          !recipe?.in['liquid_sewage'] ||
          (Object.keys(recipe.out).length && sink !== 'sewage-treat-export') ||
          !isAvailable(region, sink, region.recipeSettings[sink]?.machineId)
        )
          continue;
        graph.recipes.add(sink);
        graph.disposal.add(sink);
        for (const product of Object.keys(recipe.out))
          addItem(graph, product, false);
      }
      break;
    }
  };
  const baseGraphs = new Map<string, ProductionGraph>();
  for (const base of activeBases) {
    const graph = createGraph();
    for (const [id, target] of Object.entries(base.targets))
      if (target.nonzero()) addItem(graph, id);
    for (const id of base.orders.maximize.keys()) addItem(graph, id);
    expand(
      graph,
      base.orders.machines.map(
        (row) => region.data.adjustedRecipe[row.targetId],
      ),
    );
    baseGraphs.set(base.id, graph);
  }
  const supportGraph = createGraph();
  for (const { recipe } of supplies)
    for (const id of Object.keys(recipe.in)) addItem(supportGraph, id);
  expand(supportGraph);

  const model = new Model({ sense: 'min' });
  try {
    const rows: ModelRow[] = [];
    const bindings: ModelBinding[] = [];
    const environmentIntegers = new Set<Variable>();
    const choices: EnvironmentChoice[] = [];
    const layouts: FormationLayout[] = [];
    const regionModel: RegionModel = {
      terms: new Map(),
      exactTerms: new Map(),
      supplies: [],
      inventory: {},
      targetInventory: {},
      retained: new Map(),
      deliveries: new Map(),
      external: {},
    };
    const addMaterial = (
      id: string,
      variable: Variable,
      output: Rational,
    ): void => {
      const terms = regionModel.terms.get(id) ?? [];
      terms.push([variable, finiteNumber(output, `output ${id}`)]);
      regionModel.terms.set(id, terms);
      const exact = regionModel.exactTerms.get(id) ?? [];
      exact.push([variable, output]);
      regionModel.exactTerms.set(id, exact);
    };
    const addRecipe = (
      recipe: AdjustedRecipe,
      variable: Variable,
      retain = false,
    ): void => {
      for (const [id, output] of Object.entries(recipe.output)) {
        if (!output.nonzero()) continue;
        // Keep every positive net output of maximized devices out of circulating stock.
        if (retain && output.gt(rational.zero)) {
          const retained = regionModel.retained.get(id) ?? [];
          retained.push([variable, output]);
          regionModel.retained.set(id, retained);
          continue;
        }
        addMaterial(id, variable, output);
      }
    };
    const maximize = baseMaximization(
      model,
      rows,
      activeBases.map((base) => base.orders),
      region.settings,
    );
    const baseModels = new Map<string, BaseModel>();
    const failed = (): BasePlanResult => ({
      ...empty('failed'),
      bases: Object.fromEntries(
        input.bases.map((base) => {
          const entry = baseModels.get(base.id);
          return [
            base.id,
            {
              steps: [],
              warehouse: { input: {}, output: {} },
              environmentRuns: Object.fromEntries(
                Object.keys(entry?.runs ?? {}).map((id) => [
                  id,
                  base.environmentOverrides[id] ?? rational.zero,
                ]),
              ),
            },
          ];
        }),
      ),
    });
    for (const base of activeBases) {
      const graph = requiredEntry(baseGraphs, base.id);
      const environment = region.environment;
      const owned: BaseModel = {
        base,
        orders: base.orders,
        maxima: new Map(),
        graph,
        recipes: [],
        runs: {},
        environment: environment && {
          ...environment,
          overrides: base.environmentOverrides,
        },
      };
      baseModels.set(base.id, owned);
      const addMachine = (id: string, row?: ObjectiveState): void => {
        const recipe = region.data.adjustedRecipe[id];
        const fixed =
          row?.type === ObjectiveType.Output ? row.value : undefined;
        const upper = row ? fixed : base.orders.machineLimits.get(id);
        const variable = model.addVar({
          name: row ? `order:${base.id}:${row.id}` : `base:${base.id}:${id}`,
          lb: fixed ? finiteNumber(fixed, id) : 0,
          ub: upper && finiteNumber(upper, id),
          obj: finiteNumber(recipe.cost ?? rational.zero, `cost ${id}`),
        });
        const settings = region.recipeSettings[id];
        const objective = row && { ...settings, ...row, recipe };
        owned.recipes.push({ recipe, variable, objective });
        const maximized = row?.type === ObjectiveType.Maximize;
        if (maximized) maximize.add(variable, row.value, true);
        addRecipe(recipe, variable, maximized);
        bindings.push({
          description: {
            ref: row
              ? { kind: 'objective', id: JSON.stringify([base.id, row.id]) }
              : { kind: 'recipe', id: JSON.stringify([base.id, id]) },
            recipeId: id,
            machineId: settings?.machineId,
          },
          variable,
          fixed,
          upper,
        });
      };
      for (const id of graph.recipes) addMachine(id);
      for (const row of base.orders.machines) addMachine(row.targetId, row);
      if (owned.environment)
        for (const id of graph.runs) {
          const recipe = owned.environment.runs[id];
          const override = owned.environment.overrides[id];
          const variable = model.addVar({
            name: `base:${base.id}:${id}`,
            lb: 0,
            obj: finiteNumber(recipe.cost ?? rational.zero, `cost ${id}`),
            ...(override == null
              ? { type: 'integer' as const }
              : { ub: finiteNumber(override, `override ${id}`) }),
          });
          if (override == null) environmentIntegers.add(variable);
          owned.runs[id] = variable;
          owned.recipes.push({ recipe, variable });
          addRecipe(recipe, variable);
        }
    }

    // Shared source support is rooted only in forced source inputs.
    const owners = [...baseModels.values()];
    let support: BaseModel | undefined;
    if (supportGraph.discovered.size) {
      const graph = supportGraph;
      const environment = region.environment;
      support = {
        base: {
          id: `support:${regionId}`,
          targets: {},
          environmentOverrides: {},
        },
        graph,
        maxima: new Map(),
        recipes: [],
        runs: {},
        environment: environment && { ...environment, overrides: {} },
      };
      owners.push(support);
      for (const id of graph.recipes) {
        const recipe = region.data.adjustedRecipe[id];
        const variable = model.addVar({
          name: `support:${regionId}:${id}`,
          lb: 0,
          obj: finiteNumber(recipe.cost ?? rational.zero, `cost ${id}`),
        });
        const entry = { recipe, variable };
        support.recipes.push(entry);
        regionModel.supplies.push(entry);
        addRecipe(recipe, variable);
        bindings.push({
          description: {
            ref: {
              kind: 'recipe',
              id: JSON.stringify(['support', regionId, id]),
            },
            recipeId: id,
            machineId: region.recipeSettings[id]?.machineId,
          },
          variable,
        });
      }
      if (support.environment)
        for (const id of graph.runs) {
          const recipe = support.environment.runs[id];
          const variable = model.addVar({
            name: `support:${regionId}:${id}`,
            lb: 0,
            type: 'integer',
            obj: finiteNumber(recipe.cost ?? rational.zero, `cost ${id}`),
          });
          environmentIntegers.add(variable);
          support.runs[id] = variable;
          const entry = { recipe, variable };
          support.recipes.push(entry);
          regionModel.supplies.push(entry);
          addRecipe(recipe, variable);
        }
    }

    const quotaTerms = new Map<string, Terms>();
    const regionalSources: OwnedRecipe[] = [];
    for (const supply of supplies) {
      const recipients: (BaseModel | undefined)[] = [
        undefined,
        ...[...baseModels.values()].filter(
          (entry) =>
            entry.base.targets[supply.resourceId]?.gt(rational.zero) ||
            entry.orders?.maximize.has(supply.resourceId),
        ),
      ];
      for (const owner of recipients) {
        const variable = model.addVar({
          name: `supply:${regionId}:${owner?.base.id ?? 'shared'}:${supply.resourceId}`,
          lb: 0,
        });
        const entry: OwnedRecipe = {
          recipe: supply.recipe,
          variable,
          objective: supply.objective,
        };
        if (owner) owner.recipes.push(entry);
        else regionModel.supplies.push(entry);
        regionalSources.push(entry);
        addRecipe(supply.recipe, variable);
        const terms = quotaTerms.get(supply.resourceId) ?? [];
        terms.push([
          variable,
          finiteNumber(
            supply.recipe.output[supply.resourceId],
            `resource output ${supply.resourceId}`,
          ),
        ]);
        quotaTerms.set(supply.resourceId, terms);
        bindings.push({
          description: {
            ref: {
              kind: 'objective',
              id: JSON.stringify([
                regionId,
                owner?.base.id ?? null,
                supply.resourceId,
              ]),
            },
            recipeId: supply.recipe.id,
            machineId: supply.objective.machineId,
          },
          variable,
        });
      }
    }
    for (const id of resourceIds) {
      const rate = finiteNumber(
        region.resourceRates[id],
        `resource rate ${regionId}/${id}`,
      );
      addModelRow(
        model,
        {
          name: `resource:${regionId}:${id}`,
          coeffs: quotaTerms.get(id) ?? [],
          lb: rate,
          ub: rate,
        },
        rows,
      );
    }

    const tolPrimal = Math.min(input.simplexConfig?.tolPrimal ?? 1e-10, 1e-10);
    const deliveryChecks: ((
      values: ReadonlyMap<Variable, number>,
    ) => boolean)[] = [];
    for (const entry of owners) {
      const { base, orders } = entry;
      const mandatory = new Set(
        Object.keys(base.targets).filter((id) => base.targets[id].nonzero()),
      );
      const optional = new Map<string, Variable[]>();
      for (const [id, weight] of orders?.maximize ?? []) {
        const variable = model.addVar({
          name: `retain:${base.id}:${id}`,
          lb: 0,
        });
        maximize.add(variable, weight, false);
        entry.maxima.set(id, variable);
        // Scored stock leaves the shared balance once and reappears only in final inventory.
        addMaterial(id, variable, rational(-1));
        optional.set(id, [variable]);
        const retained = regionModel.retained.get(id) ?? [];
        retained.push([variable, rational.one]);
        regionModel.retained.set(id, retained);
      }
      for (const item of entry.recipes) {
        if (!delivered(item, base)) continue;
        for (const id of item.recipe.produces) {
          if (item.objective.type === ObjectiveType.Maximize) {
            const variables = optional.get(id) ?? [];
            variables.push(item.variable);
            optional.set(id, variables);
          } else {
            mandatory.add(id);
            const rate = item.recipe.output[id].mul(item.objective.value);
            regionModel.deliveries.set(
              id,
              (regionModel.deliveries.get(id) ?? rational.zero).add(rate),
            );
          }
        }
      }

      for (const id of new Set([...mandatory, ...optional.keys()])) {
        // A committed machine's positive output cancels its own delivery obligation.
        // Only the remaining local net flow can cover other orders.
        const terms: Terms = [];
        for (const item of entry.recipes) {
          const rate = item.recipe.output[id];
          if (
            !rate?.nonzero() ||
            (rate.gt(rational.zero) && delivered(item, base))
          )
            continue;
          terms.push([item.variable, finiteNumber(rate, id)]);
        }
        const canWithdraw = terms.some(([, n]) => n < 0);
        const retained = entry.maxima.get(id);
        if (retained) terms.push([retained, -1]);
        const target = finiteNumber(
          base.targets[id] ?? rational.zero,
          `base target ${id}`,
        );
        const variables = optional.get(id);
        if (!mandatory.has(id) && canWithdraw) {
          // A zero score leaves this base free to withdraw the material for other work.
          choices.push([
            [{ row: model.addConstr({ coeffs: terms }), lb: 0 }],
            requiredEntry(optional, id).map((row) => ({ row, ub: 0 })),
          ]);
        } else {
          addModelRow(
            model,
            {
              name: `target:${base.id}:${id}`,
              coeffs: terms,
              lb: target,
            },
            rows,
          );
        }
        deliveryChecks.push((values) => {
          if (
            !mandatory.has(id) &&
            variables?.every((v) => checkedModelValue(values, v) === 0)
          )
            return true;
          // Check net delivery after local cancellation. Even a small shortfall
          // can change whether a whole transfer batch is required.
          let net = -target;
          let magnitude = target;
          for (const [variable, rate] of terms) {
            if (variable === retained) continue;
            const amount = checkedModelValue(values, variable) * rate;
            net += amount;
            magnitude += Math.abs(amount);
          }
          const score = retained ? checkedModelValue(values, retained) : 0;
          // Exact LP approximates decimals. Bound that allowance by both the
          // requested delivery and primal tolerance, never by the size of a loop.
          const tolerance = variables ? 0 : Math.min(tolPrimal, target * 1e-9);
          return (
            (score === 0 || net > 0) &&
            net + Number.EPSILON * 8 * magnitude + tolerance >= score
          );
        });
      }
      for (const [id, limit] of orders?.itemLimits ?? []) {
        // Limits count material entering the machines, including anything returned.
        const terms: Terms = [];
        for (const { recipe, variable } of entry.recipes) {
          const inputRate = (recipe.grossInput ?? recipe.in)[id];
          if (inputRate?.nonzero())
            terms.push([
              variable,
              finiteNumber(inputRate.div(recipe.time), id),
            ]);
        }
        if (terms.length)
          addModelRow(
            model,
            {
              name: `usage:${entry.base.id}:${id}`,
              coeffs: terms,
              ub: finiteNumber(limit, id),
            },
            rows,
          );
      }
      if (entry.environment && Object.keys(entry.runs).length) {
        choices.push(
          ...addEnvironmentLayout(
            model,
            entry.environment,
            entry.recipes
              .filter(({ recipe }) => !entry.runs[recipe.id])
              .map(({ recipe, variable }) => ({ recipe, variable })),
            entry.runs,
            rows,
            environmentIntegers,
            layouts,
          ),
        );
      }
    }

    // Overstock transfers enter this warehouse directly. The source region is
    // a catalog selection and has no production or inventory in this model.
    const transfers: (BasePlanTransfer & { variable: Variable })[] = [];
    const transferRecipeIds = new Set<string>();
    for (const { id, itemId, quantity } of transferBatches(
      input.transfer,
      input.state,
      new Set([regionId]),
    )) {
      if (!regionItems.has(itemId)) continue;
      const rate = quantity.div(rational(3600));
      const variable = model.addVar({
        name: id,
        lb: 0,
        obj: finiteNumber(region.settings.costs.machine, 'transfer cost'),
      });
      addMaterial(itemId, variable, rate);
      transferRecipeIds.add(id);
      bindings.push({
        description: { ref: { kind: 'recipe', id }, recipeId: id },
        variable,
      });
      transfers.push({
        from: input.state.transferSource,
        to: regionId,
        itemId,
        rate,
        variable,
      });
    }

    const formations = new Set<string>();
    for (const entry of baseModels.values())
      for (const { recipe } of entry.recipes)
        if (
          recipe.flags.has('formation') ||
          entry.environment?.demand(recipe)?.formation
        )
          formations.add(recipe.id);
    const rules: CalculationModelContext = {
      recipeSettings: {},
      compile: (variables) =>
        compileEndfieldRules(input.state, variables, {
          transferRecipeIds,
          isFormation: (id) => formations.has(id),
        }),
    };
    const extension = bindModelRules(model, rules, bindings, rows);
    if (extension.infeasible)
      return { ...failed(), simplexStatus: 'no_feasible' };

    let recyclingOwners = 0;
    const localChecks = [...deliveryChecks];
    const batchRetry: { row: Variable; ub: number }[] = [];
    const priceChoices = new Set<EnvironmentChoice>();
    const addPriceChoice = (choice: EnvironmentChoice): void => {
      choices.push(choice);
      priceChoices.add(choice);
    };
    for (const entry of owners) {
      const { base, graph } = entry;
      const sources = entry === support ? regionalSources : [];
      const production: OwnedRecipe[] = [];
      const disposal: Terms = [];
      for (const item of entry.recipes) {
        const { recipe, variable } = item;
        if (ordered(item)) {
          production.push(item);
        } else if (graph.disposal.has(recipe.id)) {
          disposal.push([variable, recipe.output['liquid_sewage'].toNumber()]);
        } else if (
          recipe.id === 'sewage-treat-export' &&
          recipe.in['liquid_sewage']
        ) {
          // Only the part making a requested product can justify producing
          // wastewater. The same node may also treat unavoidable excess.
          const productive = model.addVar({ lb: 0 });
          addModelRow(
            model,
            {
              name: `recovery:${base.id}`,
              coeffs: [
                [productive, 1],
                [variable, -1],
              ],
              ub: 0,
            },
            rows,
          );
          const rate = recipe.output['liquid_sewage'].toNumber();
          disposal.push([variable, rate], [productive, -rate]);
          production.push({ recipe, variable: productive });
        } else production.push(item);
      }
      const integral = (variable: Variable): boolean =>
        extension.integerVariables.has(variable) ||
        environmentIntegers.has(variable);
      const balances = new Map<string, [Variable, Rational][]>();
      const producers = new Map<string, OwnedRecipe[]>();
      const freeOutputs = new Set<string>();
      for (const [id, variable] of entry.maxima)
        balances.set(id, [[variable, rational(-1)]]);
      for (const item of [...production, ...sources]) {
        const { variable, recipe } = item;
        for (const [id, rate] of Object.entries(recipe.output)) {
          if (rate.isZero()) continue;
          if (rate.gt(rational.zero)) {
            if (sources.includes(item) || delivered(item, base)) continue;
            if (ordered(item)) freeOutputs.add(id);
            else {
              const entries = producers.get(id) ?? [];
              entries.push(item);
              producers.set(id, entries);
            }
          }
          const terms = balances.get(id) ?? [];
          terms.push([variable, rate]);
          balances.set(id, terms);
        }
      }
      const termsOf = (id: string): Terms =>
        (balances.get(id) ?? []).map(([v, n]) => [v, finiteNumber(n, id)]);
      const targetOf = (id: string): number =>
        finiteNumber(base.targets[id] ?? rational.zero, id);
      const fixed = new Set<string>();
      for (const [id, items] of producers) {
        if (
          freeOutputs.has(id) ||
          !items.every(
            ({ recipe, variable }) =>
              recipe.produces.size === 1 && !integral(variable),
          )
        )
          continue;
        fixed.add(id);
        addModelRow(
          model,
          {
            name: `local-export:${base.id}:${id}`,
            coeffs: termsOf(id),
            ub: targetOf(id),
          },
          rows,
        );
      }

      const net = (
        values: ReadonlyMap<Variable, number>,
        terms: Terms,
      ): number =>
        terms.reduce(
          (sum, [v, n]) => sum + n * checkedModelValue(values, v),
          0,
        );

      // A co-product may leave this owner only as an unavoidable surplus.
      // Nonnegative shadow prices certify this even across recycling loops:
      // surplus has zero value, and reducing an active split would lose value.
      // These weights never enter the plan's cost.
      const continuous = production.filter(
        (item) =>
          !ordered(item) &&
          item.recipe.produces.size &&
          !integral(item.variable),
      );
      if (continuous.some(({ recipe }) => recipe.produces.size > 1)) {
        recyclingOwners++;
        const prices = new Map<string, Variable>();
        for (const [id, items] of producers) {
          if (items.every(({ variable }) => integral(variable))) continue;
          // A terminal by-product without a local order is always surplus.
          if (
            !targetOf(id) &&
            !requiredEntry(balances, id).some(([, n]) => n.lt(rational.zero))
          )
            continue;
          const price = model.addVar({ lb: 0 });
          prices.set(id, price);
          if (fixed.has(id)) continue;
          const coeffs = termsOf(id);
          const ub = targetOf(id);
          // Clear the auxiliary price before asking the solver to change production.
          addPriceChoice([
            [{ row: price, ub: 0 }],
            [{ row: model.addConstr({ coeffs }), ub }],
          ]);
          localChecks.push(
            (values) =>
              checkedModelValue(values, price) === 0 ||
              net(values, coeffs) <= ub + 1e-10,
          );
        }
        for (const { recipe, variable } of continuous) {
          const coeffs: Terms = [];
          for (const [id, n] of Object.entries(recipe.output)) {
            const price = prices.get(id);
            if (price && n.nonzero()) coeffs.push([price, finiteNumber(n, id)]);
          }
          const lb = recipe.produces.size > 1 ? 1 : 0;
          if (!lb && coeffs.every(([, n]) => n >= 0)) continue;
          addPriceChoice([
            [{ row: model.addConstr({ coeffs }), lb }],
            [{ row: variable, ub: 0 }],
          ]);
          localChecks.push(
            (values) =>
              checkedModelValue(values, variable) === 0 ||
              net(values, coeffs) >= lb - 1e-8,
          );
        }
      }
      for (const item of production) {
        if (ordered(item)) continue;
        const { recipe, variable } = item;
        if (
          !recipe.produces.size ||
          (!integral(variable) && recipe.produces.size > 1)
        )
          continue;
        if ([...recipe.produces].some((id) => fixed.has(id))) continue;
        const options: EnvironmentChoice = [[{ row: variable, ub: 0 }]];
        const caps = [...recipe.produces].map((id) => {
          const terms = requiredEntry(balances, id);
          let coeffs = termsOf(id);
          let ub = targetOf(id);
          let strict = false;
          if (integral(variable)) {
            const rate = recipe.output[id];
            const units = terms.every(([v]) => integral(v))
              ? formationOutputUnits(terms.map(([v, n]) => [v, n.abs()]))
              : undefined;
            if (units) {
              // A discrete producer may leave strictly less than one more batch.
              const unit = terms[0][1].abs().div(rational(units[0][1]));
              coeffs = units.map(([v, n], i) => [
                v,
                terms[i][1].lt(rational.zero) ? -n : n,
              ]);
              ub = (base.targets[id] ?? rational.zero)
                .add(rate)
                .div(unit)
                .ceil()
                .sub(rational.one)
                .toNumber();
            } else {
              // Continuous demand has no smallest increment. Verify the open
              // endpoint on the refined solution instead of reserving a gap.
              ub += rate.toNumber();
              strict = true;
            }
          }
          options.push([{ row: model.addConstr({ coeffs }), ub }]);
          return { coeffs, ub, strict };
        });
        choices.push(options);
        localChecks.push((values) => {
          const count = checkedModelValue(values, variable);
          if (count === 0) return true;
          const allowed = caps.some(({ coeffs, ub, strict }) => {
            const output = net(values, coeffs);
            if (!strict) return output <= ub + 1e-10;
            // Subtraction of two flows can leave a complete batch a few ulps below its limit.
            const magnitude = coeffs.reduce(
              (sum, [v, n]) => sum + Math.abs(n * checkedModelValue(values, v)),
              Math.abs(ub),
            );
            return output + Number.EPSILON * 8 * magnitude < ub;
          });
          if (!allowed && caps.some((cap) => cap.strict))
            batchRetry.push({ row: variable, ub: count - 1 });
          return allowed;
        });
      }

      // Disposal cannot create demand or consume another owner's input.
      if (disposal.length) {
        const id = 'liquid_sewage';
        const target = targetOf(id);
        const coeffs = [...termsOf(id), ...disposal];
        choices.push([
          [{ row: model.addConstr({ coeffs }), lb: target }],
          [{ row: model.addConstr({ coeffs: disposal }), lb: 0 }],
        ]);
        localChecks.push(
          (values) =>
            net(values, disposal) >= -1e-10 ||
            net(values, coeffs) >= target - 1e-10,
        );
      }
    }

    if (maximize.active) {
      // A continuous score can land exactly one whole batch below production.
      // Retry the smaller count under the existing unproven-candidate policy.
      const retry: EnvironmentChoice = [];
      retry.retry = (): typeof batchRetry => batchRetry;
      choices.push(retry);
    }

    for (const id of regionItems) {
      const excluded = region.settings.excludedItemIds.has(id);
      // A recipe in another region still rules out unlimited external supply.
      const unproduceable =
        region.data.noRecipeItemIds.has(id) &&
        !region.data.itemRecipeIds[id]?.length;
      const isLimitedResource = resourceIds.includes(id as ResourceId);
      if (!isLimitedResource && (excluded || unproduceable)) {
        const cost = excluded
          ? region.settings.costs.excluded
          : region.settings.costs.unproduceable;
        regionModel.external[id] = model.addVar({
          name: `external:${regionId}:${id}`,
          lb: 0,
          obj: finiteNumber(cost, `external cost ${id}`),
        });
      }
      regionModel.inventory[id] = model.addVar({
        name: `inventory:${regionId}:${id}`,
        lb: 0,
        obj: finiteNumber(
          region.settings.costs.surplus,
          `inventory cost ${id}`,
        ),
      });
      const terms = [
        ...(regionModel.terms.get(id) ?? []),
        [regionModel.inventory[id], -1] as [Variable, number],
      ];
      const target = activeBases.reduce(
        (sum, base) => sum.add(base.targets[id] ?? rational.zero),
        regionModel.deliveries.get(id) ?? rational.zero,
      );
      if (target.gt(rational.zero)) {
        regionModel.targetInventory[id] = model.addVar({
          name: `target-inventory:${regionId}:${id}`,
          lb: 0,
          ub: finiteNumber(target, `target inventory ${id}`),
        });
        terms.push([regionModel.targetInventory[id], -1]);
      }
      if (regionModel.external[id]) terms.push([regionModel.external[id], 1]);
      const exact = [
        ...(regionModel.exactTerms.get(id) ?? []),
        [regionModel.inventory[id], rational(-1)] as [Variable, Rational],
      ];
      if (regionModel.targetInventory[id])
        exact.push([regionModel.targetInventory[id], rational(-1)]);
      if (regionModel.external[id])
        exact.push([regionModel.external[id], rational.one]);
      regionModel.exactTerms.set(id, exact);
      addModelRow(
        model,
        { name: `warehouse:${regionId}:${id}`, coeffs: terms, lb: 0, ub: 0 },
        rows,
      );
    }

    const integers = new Set([
      ...extension.integerVariables,
      ...environmentIntegers,
    ]);
    const mip = integers.size > 0;
    const branching = formationBranching(
      layouts,
      extension.integerVariables,
      environmentIntegers,
      owners.flatMap((entry) => Object.values(entry.runs)),
    );
    const checkedRows = (): ModelRow[] => [
      ...rows,
      ...layouts.flatMap((layout) => layout.dynamicRows),
    ];
    let optimalityUncertain = false;
    const materialMismatch = (
      values: ReadonlyMap<Variable, number>,
    ): string | undefined => {
      for (const [id, terms] of regionModel.exactTerms) {
        let balance = rational.zero;
        let uncertainty = 0;
        for (const [variable, coefficient] of terms) {
          const value = checkedModelValue(values, variable);
          const quantity = modelQuantity(value);
          balance = balance.add(coefficient.mul(quantity));
          const numericCoefficient = coefficient.toNumber();
          const conversion = Math.abs(quantity.toNumber() - value);
          const floatingError =
            Number.isInteger(value) && Number.isInteger(numericCoefficient)
              ? 0
              : Number.EPSILON * Math.abs(value) * 4;
          uncertainty +=
            Math.abs(numericCoefficient) * (conversion + floatingError);
        }
        if (balance.abs().gt(modelQuantity(uncertainty)))
          return `${regionId}/${id}`;
      }
      return undefined;
    };
    const smallBound = rational(1n, 10000000n);
    const hasSmallTarget =
      activeBases.some((base) =>
        [
          ...Object.values(base.targets),
          ...base.orders.machines
            .filter((row) => row.type === ObjectiveType.Output)
            .map((row) => row.value),
        ].some((value) => value.gt(rational.zero) && value.lt(smallBound)),
      ) ||
      resourceIds.some(
        (id) =>
          region.resourceRates[id].gt(rational.zero) &&
          region.resourceRates[id].lt(smallBound),
      );
    const algorithm = maximize.preciseRatio ? 'exact' : input.glpkAlgorithm;
    const boundedSearch = recyclingOwners > 1 || maximize.active;
    const splitPrices =
      recyclingOwners > 1 && mip && !hasSmallTarget && algorithm !== 'exact';
    let firstPriceBranch = true;
    const simplexOptions: Simplex.Options = {
      msgLevel: 'off',
      ...input.simplexConfig,
      tolPrimal,
    };
    let smallInfeasibilityUncertain = false;
    const optionsUntil = (deadline?: number): Simplex.Options =>
      deadline == null
        ? simplexOptions
        : {
            ...simplexOptions,
            limitTime: Math.min(
              Math.max(0, deadline - Date.now()),
              simplexOptions.limitTime ?? Infinity,
            ),
          };
    const deadlineFor = (limitTime?: number): number | undefined => {
      const limit = limitTime == null ? Infinity : Date.now() + limitTime;
      if (boundedSearch) return Math.min(started + LOCAL_SEARCH_MS, limit);
      return limitTime == null ? undefined : limit;
    };
    const solveLinear = (
      options: Simplex.Options,
      deadline?: number,
    ): GlpkReturnCode => {
      const code = model[algorithm](options);
      if (
        algorithm === 'exact' &&
        transfers.length &&
        !maximize.preciseRatio &&
        code === 'ok' &&
        model.status === 'optimal'
      ) {
        // GLPK exact can approximate a target just above the local quota by the
        // quota itself. Recheck the original bounds before choosing integer batches.
        const values = new Map(model.vars.map((v) => [v, v.value]));
        if (!deliveryChecks.every((check) => check(values)))
          return model.simplex(optionsUntil(deadline));
      }
      return code;
    };
    const solve = (
      limitTime?: number,
      preferMachines = false,
      pending?: EnvironmentChoice[],
    ): EnvironmentOutcome => {
      const deadline = deadlineFor(limitTime);
      if (deadline != null && deadline <= Date.now())
        return ['time_limit', 'undefined'];
      const checkPrices = splitPrices && limitTime == null && pending != null;
      const options = optionsUntil(deadline);
      if (checkPrices) {
        // Presolve the first child, then reuse its basis for the short price LPs.
        options.presolve ??= firstPriceBranch;
        options.pricing ??= 'std';
        // Small price differences accumulate across the full production volume.
        options.tolDual ??= 1e-9;
        firstPriceBranch = false;
      }
      let code: GlpkReturnCode = solveLinear(options, deadline);
      let status = model.status;
      // A price LP rejected only by roundoff at the root would lose every branch.
      // This threshold triggers exact verification, never acceptance.
      const nearInfeasibleRoot =
        splitPrices &&
        pending == null &&
        limitTime == null &&
        code === 'ok' &&
        status === 'no_feasible' &&
        [...model.vars, ...model.constrs].every(({ value, lb, ub }) => {
          const tolerance = 1e-7 * (1 + Math.abs(value));
          return (
            (lb == null || value >= lb - tolerance) &&
            (ub == null || value <= ub + tolerance)
          );
        });
      if (
        nearInfeasibleRoot ||
        (hasSmallTarget &&
          (status === 'no_feasible' || code === 'no_primal_feasible'))
      ) {
        if (algorithm !== 'exact') {
          code = model.exact(optionsUntil(deadline));
          status = model.status;
        }
        if (hasSmallTarget && (code !== 'ok' || status !== 'optimal'))
          smallInfeasibilityUncertain = true;
      }
      if (code === 'ok' && status === 'optimal' && mip) {
        // Near a price boundary leave the choice to the ordinary integer solve.
        if (checkPrices) {
          const split = pending.find(
            (choice) =>
              priceChoices.has(choice) &&
              !satisfiesChoice(choice, false, 1e-12),
          );
          if (split) return [code, status, split];
        }
        code = model.intopt({
          ...(limitTime == null || preferMachines ? branching : undefined),
          msgLevel: 'off',
          // A tiny positive import still needs a full hourly batch.
          tolInt:
            environmentIntegers.size || transfers.length
              ? 1e-9
              : INTEGER_TOLERANCE,
          ...(layouts.length ? { tolObj: FORMATION_COST_TOLERANCE } : {}),
          ...(deadline == null
            ? {}
            : { limitTime: optionsUntil(deadline).limitTime }),
        });
        status = model.statusMIP;
      }
      return [code, status];
    };
    const capture = (
      limitTime?: number,
      fixedRoute = false,
    ): ReturnType<typeof validateModelSolution> => {
      const deadline = deadlineFor(limitTime);
      try {
        const initial = validateModelSolution(
          model,
          checkedRows(),
          integers,
          extension.integerRows,
          mip,
          fixedRoute,
        );
        let selected = initial;
        if (mip) {
          // MIP permits small negative continuous columns. Fix the integer
          // layout, then solve the same joint model at tighter LP precision.
          const bounds = [...integers].map((variable) => ({
            variable,
            lower: variable.lb,
            upper: variable.ub,
          }));
          try {
            for (const { variable } of bounds) {
              const value = checkedModelValue(initial.values, variable);
              variable.bounds = [value, value];
            }
            const code = solveLinear(optionsUntil(deadline), deadline);
            if (code !== 'ok' || model.status !== 'optimal') {
              throw new NumericalSolutionError(
                'Unable to refine integer solution',
              );
            }
            selected = validateModelSolution(
              model,
              checkedRows(),
              integers,
              extension.integerRows,
              false,
              fixedRoute,
            );
            if (
              Math.abs(selected.cost - initial.cost) >
              1e-7 * (1 + Math.abs(initial.cost))
            )
              optimalityUncertain = true;
          } finally {
            for (const { variable, lower, upper } of bounds)
              variable.bounds = [lower, upper];
          }
        }
        let values = new Map(selected.values);
        for (const [variable, value] of values)
          if (value < 0 && variable.lb != null && variable.lb >= 0)
            values.set(variable, 0);
        const mismatch = materialMismatch(values);
        if (mismatch) {
          // Ordinary feasibility tolerances can hide a tiny deficit beside a
          // large flow. Re-solve only this suspicious joint candidate exactly.
          const bounds = mip
            ? [...integers].map((variable) => ({
                variable,
                lower: variable.lb,
                upper: variable.ub,
              }))
            : [];
          try {
            for (const { variable } of bounds) {
              const value = checkedModelValue(values, variable);
              variable.bounds = [value, value];
            }
            const code = model.exact(optionsUntil(deadline));
            if (code !== 'ok' || model.status !== 'optimal')
              throw new NumericalSolutionError(
                `Exact material check failed: ${mismatch}`,
              );
            selected = validateModelSolution(
              model,
              checkedRows(),
              integers,
              extension.integerRows,
              false,
              fixedRoute,
            );
            values = new Map(selected.values);
            for (const [variable, value] of values)
              if (value < 0 && variable.lb != null && variable.lb >= 0)
                values.set(variable, 0);
            const remaining = materialMismatch(values);
            if (remaining)
              throw new NumericalSolutionError(
                `Exact material mismatch: ${remaining}`,
              );
            if (mip) optimalityUncertain = true;
          } finally {
            for (const { variable, lower, upper } of bounds)
              variable.bounds = [lower, upper];
          }
        }
        for (const row of checkedRows()) {
          let activity = 0;
          let scale = 0;
          for (const [variable, coefficient] of row.coeffs) {
            const term = checkedModelValue(values, variable) * coefficient;
            activity += term;
            scale += Math.abs(term);
          }
          // Scale by actual activity and bounds, without an absolute floor:
          // a tiny withdrawal still needs a real source.
          const reference = Math.max(
            scale,
            Math.abs(row.lower ?? 0),
            Math.abs(row.upper ?? 0),
          );
          const tolerance = 1e-9 * reference;
          if (
            (row.lower != null && activity < row.lower - tolerance) ||
            (row.upper != null && activity > row.upper + tolerance)
          )
            throw new NumericalSolutionError(
              `Refined solution violates ${row.name}`,
            );
        }
        for (const entry of owners) {
          if (!entry.environment) continue;
          const sources = entry.recipes
            .filter(({ recipe }) => !entry.runs[recipe.id])
            .map(({ recipe, variable }) => ({ recipe, variable }));
          if (
            !validateEnvironmentActivity(
              entry.environment,
              sources,
              entry.runs,
              (variable) => checkedModelValue(values, variable),
            )
          ) {
            throw new NumericalSolutionError(
              `Refined environment activity is inconsistent: ${entry.base.id}`,
            );
          }
        }
        // Collect all invalid batch counts before the single restricted retry.
        let localValid = true;
        for (const check of localChecks) if (!check(values)) localValid = false;
        if (!localValid)
          throw new NumericalSolutionError(
            'Refined solution exceeds local demand',
          );
        for (const id of resourceIds) {
          const expected = finiteNumber(
            region.resourceRates[id],
            `resource rate ${regionId}/${id}`,
          );
          if (!expected) continue;
          const actual = regionalSources.reduce(
            (sum, { recipe, variable }) =>
              sum +
              (recipe.id === resourceRecipes[id]
                ? (recipe.output[id]?.toNumber() ?? 0) *
                  checkedModelValue(values, variable)
                : 0),
            0,
          );
          if (Math.abs(actual - expected) > expected * 1e-8)
            throw new NumericalSolutionError(
              `Refined solution misses resource rate ${regionId}/${id}`,
            );
        }
        const cost = model.vars.reduce(
          (sum, variable) =>
            sum + variable.obj * checkedModelValue(values, variable),
          0,
        );
        return { cost, values };
      } catch (error) {
        if (error instanceof NumericalSolutionError) throw error;
        throw new NumericalSolutionError(String(error));
      }
    };
    const probe = (limitTime?: number): [GlpkReturnCode, Status] => {
      const objectives = model.vars.map((variable) => variable.obj);
      try {
        model.vars.forEach((variable) => (variable.obj = 0));
        const [code, status] = solve(limitTime);
        return [code, status];
      } finally {
        model.vars.forEach(
          (variable, index) => (variable.obj = objectives[index]),
        );
      }
    };
    const started = Date.now();
    let code: GlpkReturnCode;
    let status: Status;
    let checked: ReturnType<typeof capture> | undefined;
    let formationPreferencesComplete: boolean | undefined;
    let numericalFailure = false;
    let incumbent: ReturnType<typeof capture> | undefined;
    const checkedCapture = (
      limitTime?: number,
      fixedRoute = false,
    ): ReturnType<typeof capture> | undefined => {
      batchRetry.length = 0;
      try {
        const candidate = capture(limitTime, fixedRoute);
        // Timed layout refinements optimize geometry, not the economic objective.
        if (
          boundedSearch &&
          limitTime == null &&
          (!incumbent || candidate.cost < incumbent.cost)
        )
          incumbent = candidate;
        return candidate;
      } catch (error) {
        if (!(error instanceof NumericalSolutionError)) throw error;
        numericalFailure = true;
        return undefined;
      }
    };
    if (layouts.length) {
      const result = solveFormationPlan(
        model,
        layouts,
        choices,
        solve,
        checkedCapture,
        probe,
        integers,
      );
      code = result.returnCode;
      status = result.status;
      checked = result.selected;
      formationPreferencesComplete = result.formationPreferencesComplete;
      if (result.numericalUnresolved) {
        if (checked) optimalityUncertain = true;
        else numericalFailure = true;
      }
    } else if (choices.length) {
      const result = solveEnvironmentCases(
        model,
        choices,
        mip,
        (pending) => solve(undefined, false, pending),
        checkedCapture,
        probe,
      );
      code = result.returnCode;
      status = result.status;
      checked = result.selected;
      if (result.numericalUnresolved) {
        if (checked) optimalityUncertain = true;
        else numericalFailure = true;
      }
    } else {
      [code, status] = solve();
      if (code === 'ok' && status === 'optimal') checked = checkedCapture();
    }
    const time = Date.now() - started;
    if (code === 'time_limit' && !checked && incumbent) {
      checked = incumbent;
      optimalityUncertain = true;
      if (layouts.length) formationPreferencesComplete = false;
    }
    if (!checked) {
      if (code === 'time_limit') return { ...failed(), returnCode: code, time };
      if (numericalFailure || smallInfeasibilityUncertain)
        return { ...failed(), numericalFailure: true, time };
      return { ...failed(), returnCode: code, simplexStatus: status, time };
    }

    const baseFlows = new Map(
      [...baseModels].map(([id, owner]) => [
        id,
        flow(owner.recipes, checked.values),
      ]),
    );
    const supplyFlow = flow(regionModel.supplies, checked.values);
    const requestedItems = new Set(
      input.bases.flatMap((base) =>
        Object.entries(base.targets)
          .filter(([, value]) => value.gt(rational.zero))
          .map(([id]) => id),
      ),
    );
    const cleanFlow = (
      entry: CalculatedFlow,
      ownerId?: string,
    ): WarehouseFlow => {
      const input = { ...entry.warehouse.input };
      for (const id of entry.roundoffInputs) {
        if (requestedItems.has(id) || resourceIds.includes(id as ResourceId))
          continue;
        const otherBaseSupplies = [...baseFlows].some(
          ([otherId, other]) =>
            otherId !== ownerId && other.warehouse.output[id]?.nonzero(),
        );
        const sharedSupply =
          ownerId != null && supplyFlow.warehouse.output[id]?.nonzero();
        const external =
          regionModel.external[id] &&
          checkedModelValue(checked.values, regionModel.external[id]) > 0;
        const transferred = transfers.some(
          (transfer) =>
            transfer.itemId === id &&
            checkedModelValue(checked.values, transfer.variable) > 0,
        );
        // With no regional source, an uncertainty-sized cancellation tail
        // cannot be a real steady-state warehouse withdrawal.
        if (!otherBaseSupplies && !sharedSupply && !external && !transferred)
          delete input[id];
      }
      return { input, output: entry.warehouse.output };
    };
    const bases: Record<string, BasePlanBaseResult> = {};
    for (const base of input.bases) {
      const owner = baseModels.get(base.id);
      if (!owner) {
        bases[base.id] = {
          steps: [],
          warehouse: { input: {}, output: {} },
          environmentRuns: {},
        };
        continue;
      }
      const warehouse = cleanFlow(requiredEntry(baseFlows, base.id), base.id);
      const environmentRuns: Record<string, Rational> = {};
      for (const [id, variable] of Object.entries(owner.runs)) {
        const active = owner.recipes.some(
          (entry) =>
            !owner.runs[entry.recipe.id] &&
            owner.environment?.demand(entry.recipe)?.runId === id &&
            checkedModelValue(checked.values, entry.variable) > 0,
        );
        if (
          active ||
          (owner.environment?.formationRunId === id &&
            owner.base.environmentOverrides[id] != null)
        )
          environmentRuns[id] = modelQuantity(
            checkedModelValue(checked.values, variable),
          );
      }
      bases[base.id] = {
        steps: buildSteps(
          input.solver,
          region,
          owner.recipes,
          warehouse,
          checked.values,
          input.glpkAlgorithm,
        ),
        warehouse,
        environmentRuns,
      };
    }
    const supplyWarehouse = cleanFlow(supplyFlow);
    const inventory: Record<string, Rational> = {};
    const external: Record<string, Rational> = {};
    for (const [item, variable] of Object.entries(regionModel.inventory)) {
      const target = regionModel.targetInventory[item];
      let value = modelQuantity(checkedModelValue(checked.values, variable));
      if (target)
        value = value.add(
          modelQuantity(checkedModelValue(checked.values, target)),
        );
      for (const [v, rate] of regionModel.retained.get(item) ?? [])
        value = value.add(
          modelQuantity(checkedModelValue(checked.values, v)).mul(rate),
        );
      if (value.gt(rational.zero)) inventory[item] = value;
    }
    for (const [item, variable] of Object.entries(regionModel.external)) {
      const value = modelQuantity(checkedModelValue(checked.values, variable));
      if (value.gt(rational.zero)) external[item] = value;
    }
    const result: BasePlanRegionResult = {
      supplySteps: buildSteps(
        input.solver,
        region,
        regionModel.supplies,
        supplyWarehouse,
        checked.values,
        input.glpkAlgorithm,
      ),
      supplyWarehouse,
      inventory,
      external,
    };
    return {
      resultType: 'solved',
      ...(formationPreferencesComplete == null
        ? {}
        : { formationPreferencesComplete }),
      bases,
      regions: { [regionId]: result },
      transfers: transfers.flatMap(({ variable, ...transfer }) => {
        const amount = modelQuantity(
          checkedModelValue(checked.values, variable),
        );
        return amount.nonzero()
          ? [{ ...transfer, rate: transfer.rate.mul(amount) }]
          : [];
      }),
      returnCode: code,
      simplexStatus:
        optimalityUncertain || smallInfeasibilityUncertain
          ? 'feasible'
          : status,
      time,
      cost: rational(checked.cost),
    };
  } finally {
    releaseGlpkModel(model);
  }
}
