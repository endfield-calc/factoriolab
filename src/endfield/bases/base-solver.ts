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
import type { EndfieldTransferData } from '~/endfield/domain/transfer';
import { Rational, rational } from '~/rational/rational';
import {
  addEnvironmentLayout,
  EnvironmentChoice,
  EnvironmentModelContext,
  LAYOUT_BOUNDARY_TOLERANCE,
  solveEnvironmentCases,
  validateEnvironmentActivity,
} from '~/solver/environment';
import type { FormationLayout } from '~/solver/formation-layout';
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
  RecipeObjective,
} from '~/state/objectives/objective';
import { ObjectiveType } from '~/state/objectives/objective-type';
import { ObjectiveUnit } from '~/state/objectives/objective-unit';
import type { GlpkAlgorithm } from '~/state/preferences/glpk-algorithm';
import type { RecipeSettings } from '~/state/recipes/recipe-settings';
import type { AdjustedDataset } from '~/state/settings/dataset';
import type { Settings } from '~/state/settings/settings';

export interface BasePlanBase {
  readonly id: string;
  readonly regionId: string;
  /** Net local production to deposit, in items per second. */
  readonly targets: Readonly<Record<string, Rational>>;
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
  readonly regions: Readonly<Record<string, BasePlanRegion>>;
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

interface RegionGraph {
  readonly id: string;
  readonly region: BasePlanRegion;
  readonly items: Set<string>;
  readonly pending: string[];
  readonly discovered: Set<string>;
  readonly recipes: Set<string>;
  readonly runs: Set<string>;
}

interface OwnedRecipe {
  readonly recipe: AdjustedRecipe;
  readonly variable: Variable;
  readonly objective?: ObjectiveSettings;
}

interface BaseModel {
  readonly base: BasePlanBase;
  readonly graph: RegionGraph;
  readonly recipes: OwnedRecipe[];
  readonly runs: Record<string, Variable>;
  readonly environment?: EnvironmentModelContext;
}

interface RegionModel {
  readonly graph: RegionGraph;
  readonly terms: Map<string, Terms>;
  readonly exactTerms: Map<string, [Variable, Rational][]>;
  readonly supplies: OwnedRecipe[];
  readonly inventory: Record<string, Variable>;
  readonly targetInventory: Record<string, Variable>;
  readonly external: Record<string, Variable>;
}

interface CalculatedFlow {
  readonly warehouse: WarehouseFlow;
  /** Inputs indistinguishable from local cancellation at float precision. */
  readonly roundoffInputs: ReadonlySet<string>;
}

const transferPrefix = '__endfield_transfer_';

function requiredEntry<T>(map: ReadonlyMap<string, T>, id: string): T {
  const value = map.get(id);
  if (value == null) throw new Error(`Missing model entry: ${id}`);
  return value;
}

function isAvailable(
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
  graph: RegionGraph,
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
  const { region } = graph;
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

/** Solve all active bases and their regional warehouses as one material model. */
export function solveBasePlan(input: BasePlanInput): BasePlanResult {
  const empty = (resultType: SimplexResultType): BasePlanResult => ({
    resultType,
    bases: {},
    regions: {},
    transfers: [],
  });
  if (input.paused) return empty('paused');
  const ids = new Set<string>();
  const activeBases: BasePlanBase[] = [];
  for (const base of input.bases) {
    if (ids.has(base.id)) throw new Error(`Duplicate base: ${base.id}`);
    ids.add(base.id);
    const region = input.regions[base.regionId];
    if (!region) throw new Error(`Missing base region: ${base.regionId}`);
    let active = false;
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
    if (active) activeBases.push(base);
  }
  for (const [regionId, region] of Object.entries(input.regions))
    for (const id of resourceIds) {
      const rate = region.resourceRates[id];
      if (rate == null || rate.lt(rational.zero))
        throw new Error(`Invalid resource rate: ${regionId}/${id}`);
    }
  if (
    !activeBases.length &&
    Object.values(input.regions).every((region) =>
      resourceIds.every((id) => region.resourceRates[id].isZero()),
    )
  )
    return empty('skipped');

  const createGraph = (id: string, region: BasePlanRegion): RegionGraph => ({
    id,
    region,
    items: new Set(),
    pending: [],
    discovered: new Set(),
    recipes: new Set(),
    runs: new Set(),
  });
  const graphs = new Map<string, RegionGraph>();
  for (const [id, region] of Object.entries(input.regions))
    graphs.set(id, createGraph(id, region));
  const addItem = (
    graph: RegionGraph,
    id: string,
    discover = true,
  ): boolean => {
    if (!graph.region.data.itemRecord[id])
      throw new Error(`Unknown item ${id} in region ${graph.id}`);
    const wasNew = !graph.items.has(id);
    graph.items.add(id);
    if (discover && !graph.discovered.has(id)) {
      graph.discovered.add(id);
      if (!graph.region.settings.excludedItemIds.has(id))
        graph.pending.push(id);
      return true;
    }
    return wasNew;
  };
  interface Supply {
    graph: RegionGraph;
    resourceId: (typeof resourceIds)[number];
    objective: ObjectiveSettings;
    recipe: AdjustedRecipe;
  }
  const supplies: Supply[] = [];
  for (const graph of graphs.values())
    for (const id of resourceIds) {
      if (
        !graph.region.resourceRates[id].nonzero() ||
        !graph.region.mineIds.has(id)
      )
        continue;
      const objective = graph.region.fixed.find(
        (entry) => entry.id === resourceObjectiveId(id),
      );
      if (
        !objective?.recipe ||
        objective.type !== ObjectiveType.Output ||
        objective.unit !== ObjectiveUnit.Machines
      )
        throw new Error(
          `Missing adjusted resource objective: ${graph.id}/${id}`,
        );
      const recipe = objective.recipe;
      if (!recipe.output[id]?.gt(rational.zero))
        throw new Error(`Invalid resource output: ${graph.id}/${id}`);
      if (!isAvailable(graph.region, recipe.id, objective.machineId)) continue;
      supplies.push({ graph, resourceId: id, objective, recipe });
      for (const itemId of new Set([
        ...Object.keys(recipe.in),
        ...Object.keys(recipe.out),
      ]))
        addItem(graph, itemId, false);
    }

  const source = input.state.transferEnabled
    ? input.transfer?.sources.find(
        (entry) => entry.locationId === input.state.transferSource,
      )
    : undefined;
  const sourceGraph = source ? graphs.get(source.locationId) : undefined;
  const transferItems = (input.transfer?.items ?? []).filter(
    (item) => source != null && item.sourceDomainIds.includes(source.domainId),
  );
  if (source)
    for (const item of transferItems)
      if (
        !Number.isFinite(item.value) ||
        item.value <= 0 ||
        !Number.isFinite(source.capacity) ||
        source.capacity <= 0
      )
        throw new Error(`Invalid transfer capacity: ${item.itemId}`);

  // Build each producer graph from its owner's own goals and their inputs.
  // In particular, a destination's need never starts an unrelated producer
  // in another base or an otherwise idle source region.
  const expand = (graph: RegionGraph): void => {
    const { data, environment } = graph.region;
    while (graph.pending.length) {
      const item = graph.pending.pop();
      if (item == null) break;
      for (const id of data.itemAvailableRecipeIds[item] ?? []) {
        if (graph.recipes.has(id) || id.startsWith(transferPrefix)) continue;
        const recipe = data.adjustedRecipe[id];
        if (
          !recipe ||
          !isAvailable(
            graph.region,
            id,
            graph.region.recipeSettings[id]?.machineId,
          )
        )
          continue;
        const mine = resourceIds.find((key) => resourceRecipes[key] === id);
        if (mine) continue;
        graph.recipes.add(id);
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
      }
    }
  };
  const baseGraphs = new Map<string, RegionGraph>();
  for (const base of activeBases) {
    const region = requiredEntry(graphs, base.regionId);
    const graph = createGraph(region.id, region.region);
    for (const [id, target] of Object.entries(base.targets))
      if (target.nonzero()) addItem(graph, id);
    expand(graph);
    baseGraphs.set(base.id, graph);
    for (const id of graph.items) addItem(region, id, false);
  }
  const supportGraphs = new Map<string, RegionGraph>();
  for (const supply of supplies) {
    if (!Object.keys(supply.recipe.in).length) continue;
    let graph = supportGraphs.get(supply.graph.id);
    if (!graph) {
      graph = createGraph(supply.graph.id, supply.graph.region);
      supportGraphs.set(graph.id, graph);
    }
    for (const id of Object.keys(supply.recipe.in)) addItem(graph, id);
  }
  for (const graph of supportGraphs.values()) {
    expand(graph);
    const region = requiredEntry(graphs, graph.id);
    for (const id of graph.items) addItem(region, id, false);
  }
  if (sourceGraph)
    for (const destination of graphs.values()) {
      if (destination === sourceGraph) continue;
      for (const item of transferItems)
        if (
          destination.items.has(item.itemId) &&
          sourceGraph.region.data.itemRecord[item.itemId]
        )
          addItem(sourceGraph, item.itemId, false);
    }

  const model = new Model({ sense: 'min' });
  try {
    const rows: ModelRow[] = [];
    const bindings: ModelBinding[] = [];
    const environmentIntegers = new Set<Variable>();
    const choices: EnvironmentChoice[] = [];
    const layouts: FormationLayout[] = [];
    const regionModels = new Map<string, RegionModel>();
    for (const graph of graphs.values())
      regionModels.set(graph.id, {
        graph,
        terms: new Map(),
        exactTerms: new Map(),
        supplies: [],
        inventory: {},
        targetInventory: {},
        external: {},
      });
    const addRecipe = (
      owner: RegionModel,
      recipe: AdjustedRecipe,
      variable: Variable,
    ): void => {
      for (const [id, output] of Object.entries(recipe.output)) {
        if (!output.nonzero()) continue;
        const terms = owner.terms.get(id) ?? [];
        terms.push([
          variable,
          finiteNumber(output, `output ${recipe.id}/${id}`),
        ]);
        owner.terms.set(id, terms);
        const exact = owner.exactTerms.get(id) ?? [];
        exact.push([variable, output]);
        owner.exactTerms.set(id, exact);
      }
    };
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
      const regionModel = requiredEntry(regionModels, graph.id);
      const environment = graph.region.environment;
      const owned: BaseModel = {
        base,
        graph,
        recipes: [],
        runs: {},
        environment: environment && {
          ...environment,
          overrides: base.environmentOverrides,
        },
      };
      baseModels.set(base.id, owned);
      for (const id of graph.recipes) {
        const recipe = graph.region.data.adjustedRecipe[id];
        const variable = model.addVar({
          name: `base:${base.id}:${id}`,
          lb: 0,
          obj: finiteNumber(recipe.cost ?? rational.zero, `cost ${id}`),
        });
        owned.recipes.push({ recipe, variable });
        addRecipe(regionModel, recipe, variable);
        bindings.push({
          description: {
            ref: { kind: 'recipe', id: JSON.stringify([base.id, id]) },
            recipeId: id,
            machineId: graph.region.recipeSettings[id]?.machineId,
          },
          variable,
        });
      }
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
          addRecipe(regionModel, recipe, variable);
        }
    }

    // Shared source support is rooted only in forced source inputs.
    const supportModels: BaseModel[] = [];
    for (const graph of supportGraphs.values()) {
      const regionModel = requiredEntry(regionModels, graph.id);
      const environment = graph.region.environment;
      const support: BaseModel = {
        base: {
          id: `support:${graph.id}`,
          regionId: graph.id,
          targets: {},
          environmentOverrides: {},
        },
        graph,
        recipes: [],
        runs: {},
        environment: environment && { ...environment, overrides: {} },
      };
      supportModels.push(support);
      for (const id of graph.recipes) {
        const recipe = graph.region.data.adjustedRecipe[id];
        const variable = model.addVar({
          name: `support:${graph.id}:${id}`,
          lb: 0,
          obj: finiteNumber(recipe.cost ?? rational.zero, `cost ${id}`),
        });
        const entry = { recipe, variable };
        support.recipes.push(entry);
        regionModel.supplies.push(entry);
        addRecipe(regionModel, recipe, variable);
        bindings.push({
          description: {
            ref: {
              kind: 'recipe',
              id: JSON.stringify(['support', graph.id, id]),
            },
            recipeId: id,
            machineId: graph.region.recipeSettings[id]?.machineId,
          },
          variable,
        });
      }
      if (support.environment)
        for (const id of graph.runs) {
          const recipe = support.environment.runs[id];
          const variable = model.addVar({
            name: `support:${graph.id}:${id}`,
            lb: 0,
            type: 'integer',
            obj: finiteNumber(recipe.cost ?? rational.zero, `cost ${id}`),
          });
          environmentIntegers.add(variable);
          support.runs[id] = variable;
          const entry = { recipe, variable };
          support.recipes.push(entry);
          regionModel.supplies.push(entry);
          addRecipe(regionModel, recipe, variable);
        }
    }

    const quotaTerms = new Map<string, Terms>();
    const regionalSources = new Map<string, OwnedRecipe[]>();
    for (const supply of supplies) {
      const regionModel = requiredEntry(regionModels, supply.graph.id);
      const owners: (BaseModel | undefined)[] = [
        undefined,
        ...[...baseModels.values()].filter(
          (entry) =>
            entry.graph.id === supply.graph.id &&
            entry.base.targets[supply.resourceId]?.gt(rational.zero),
        ),
      ];
      for (const owner of owners) {
        const variable = model.addVar({
          name: `supply:${supply.graph.id}:${owner?.base.id ?? 'shared'}:${supply.resourceId}`,
          lb: 0,
        });
        const entry: OwnedRecipe = {
          recipe: supply.recipe,
          variable,
          objective: supply.objective,
        };
        if (owner) owner.recipes.push(entry);
        else regionModel.supplies.push(entry);
        const sourceEntries = regionalSources.get(supply.graph.id) ?? [];
        sourceEntries.push(entry);
        regionalSources.set(supply.graph.id, sourceEntries);
        addRecipe(regionModel, supply.recipe, variable);
        const key = JSON.stringify([supply.graph.id, supply.resourceId]);
        const terms = quotaTerms.get(key) ?? [];
        terms.push([
          variable,
          finiteNumber(
            supply.recipe.output[supply.resourceId],
            `resource output ${supply.resourceId}`,
          ),
        ]);
        quotaTerms.set(key, terms);
        bindings.push({
          description: {
            ref: {
              kind: 'objective',
              id: JSON.stringify([
                supply.graph.id,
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
    for (const graph of graphs.values())
      for (const id of resourceIds) {
        const rate = finiteNumber(
          graph.region.resourceRates[id],
          `resource rate ${graph.id}/${id}`,
        );
        addModelRow(
          model,
          {
            name: `resource:${graph.id}:${id}`,
            coeffs: quotaTerms.get(JSON.stringify([graph.id, id])) ?? [],
            lb: rate,
            ub: rate,
          },
          rows,
        );
      }

    for (const entry of [...baseModels.values(), ...supportModels]) {
      for (const [id, target] of Object.entries(entry.base.targets)) {
        if (target.isZero()) continue;
        const terms: Terms = [];
        for (const { recipe, variable } of entry.recipes) {
          const value = recipe.output[id];
          if (value?.nonzero())
            terms.push([
              variable,
              finiteNumber(value, `base target coefficient ${id}`),
            ]);
        }
        addModelRow(
          model,
          {
            name: `target:${entry.base.id}:${id}`,
            coeffs: terms,
            lb: finiteNumber(target, `base target ${id}`),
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

    const rules: CalculationModelContext = {
      recipeSettings: {},
      compile: (variables) =>
        compileEndfieldRules(input.state, variables, {
          transferRecipeIds: new Set(),
        }),
    };
    const extension = bindModelRules(model, rules, bindings, rows);
    if (extension.infeasible)
      return { ...failed(), simplexStatus: 'no_feasible' };

    // Continuous single-product net output cannot exceed this owner's goal.
    // Co-products and integer-machine output remain available to the region.
    // Shared source support is capped by the actual source input it covers.
    for (const entry of [...baseModels.values(), ...supportModels]) {
      const support = supportModels.includes(entry);
      const outputIds = new Set(
        entry.recipes.flatMap(({ recipe }) => Object.keys(recipe.output)),
      );
      for (const id of outputIds) {
        const coeffs: Terms = [];
        let hasSingleProduct = false;
        for (const { recipe, variable } of entry.recipes) {
          const rate = recipe.output[id];
          if (!rate?.nonzero()) continue;
          const multiProduct =
            Object.values(recipe.output).filter((value) =>
              value.gt(rational.zero),
            ).length > 1;
          if (
            rate.gt(rational.zero) &&
            (multiProduct ||
              extension.integerVariables.has(variable) ||
              environmentIntegers.has(variable))
          )
            continue;
          if (rate.gt(rational.zero)) hasSingleProduct = true;
          coeffs.push([
            variable,
            finiteNumber(rate, `local balance ${entry.base.id}/${id}`),
          ]);
        }
        if (!hasSingleProduct) continue;
        if (support)
          for (const { recipe, variable } of regionalSources.get(
            entry.graph.id,
          ) ?? []) {
            const rate = recipe.output[id];
            if (rate?.lt(rational.zero))
              coeffs.push([variable, finiteNumber(rate, `source input ${id}`)]);
          }
        addModelRow(
          model,
          {
            name: `local-export:${entry.base.id}:${id}`,
            coeffs,
            ub: finiteNumber(
              entry.base.targets[id] ?? rational.zero,
              `base output cap ${id}`,
            ),
          },
          rows,
        );
      }
    }

    const transfers: {
      from: string;
      to: string;
      itemId: string;
      rate: Rational;
      variable: Variable;
    }[] = [];
    if (source && sourceGraph)
      for (const destination of graphs.values()) {
        if (destination === sourceGraph) continue;
        for (const item of transferItems) {
          if (
            !sourceGraph.items.has(item.itemId) ||
            !destination.items.has(item.itemId)
          )
            continue;
          const rate = rational(source.capacity)
            .div(rational(item.value))
            .div(rational(3600));
          const variable = model.addVar({
            name: `transfer:${source.locationId}:${destination.id}:${item.itemId}`,
            type: 'integer',
            lb: 0,
            obj: finiteNumber(
              destination.region.settings.costs.machine,
              'transfer cost',
            ),
          });
          environmentIntegers.add(variable);
          const numericRate = finiteNumber(
            rate,
            `transfer rate ${item.itemId}`,
          );
          const sourceTerms = requiredEntry(regionModels, sourceGraph.id).terms;
          const destinationTerms = requiredEntry(
            regionModels,
            destination.id,
          ).terms;
          sourceTerms.set(item.itemId, [
            ...(sourceTerms.get(item.itemId) ?? []),
            [variable, -numericRate],
          ]);
          destinationTerms.set(item.itemId, [
            ...(destinationTerms.get(item.itemId) ?? []),
            [variable, numericRate],
          ]);
          const sourceExact = requiredEntry(
            regionModels,
            sourceGraph.id,
          ).exactTerms;
          const destinationExact = requiredEntry(
            regionModels,
            destination.id,
          ).exactTerms;
          sourceExact.set(item.itemId, [
            ...(sourceExact.get(item.itemId) ?? []),
            [variable, rate.inverse()],
          ]);
          destinationExact.set(item.itemId, [
            ...(destinationExact.get(item.itemId) ?? []),
            [variable, rate],
          ]);
          transfers.push({
            from: source.locationId,
            to: destination.id,
            itemId: item.itemId,
            rate,
            variable,
          });
        }
      }
    if (transfers.length)
      addModelRow(
        model,
        {
          name: 'transfer:capacity',
          coeffs: transfers.map(({ variable }) => [variable, 1]),
          ub: 1,
        },
        rows,
      );

    for (const regionModel of regionModels.values()) {
      const { graph } = regionModel;
      for (const id of graph.items) {
        const excluded = graph.region.settings.excludedItemIds.has(id);
        // A regional lack of production is not an external source when the
        // material has any real producer in the calculation's catalog.
        const available = [...graphs.values()].some(({ region }) =>
          (
            region.data.itemRecipeIds?.[id] ??
            region.data.itemAvailableRecipeIds[id] ??
            []
          ).some((recipeId) => !recipeId.startsWith(transferPrefix)),
        );
        const isLimitedResource = resourceIds.includes(id as ResourceId);
        if (!isLimitedResource && (excluded || !available)) {
          const cost = excluded
            ? graph.region.settings.costs.excluded
            : graph.region.settings.costs.unproduceable;
          regionModel.external[id] = model.addVar({
            name: `external:${graph.id}:${id}`,
            lb: 0,
            obj: finiteNumber(cost, `external cost ${id}`),
          });
        }
        regionModel.inventory[id] = model.addVar({
          name: `inventory:${graph.id}:${id}`,
          lb: 0,
          obj: finiteNumber(
            graph.region.settings.costs.surplus,
            `inventory cost ${id}`,
          ),
        });
        const terms = [
          ...(regionModel.terms.get(id) ?? []),
          [regionModel.inventory[id], -1] as [Variable, number],
        ];
        const target = activeBases
          .filter((base) => base.regionId === graph.id)
          .reduce(
            (sum, base) => sum.add(base.targets[id] ?? rational.zero),
            rational.zero,
          );
        if (target.gt(rational.zero)) {
          regionModel.targetInventory[id] = model.addVar({
            name: `target-inventory:${graph.id}:${id}`,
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
          { name: `warehouse:${graph.id}:${id}`, coeffs: terms, lb: 0, ub: 0 },
          rows,
        );
      }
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
      [...baseModels.values(), ...supportModels].flatMap((entry) =>
        Object.values(entry.runs),
      ),
    );
    const isLayoutBoundary = (name: string): boolean =>
      name.startsWith('environment-field-count-') ||
      name.startsWith('environment-installed-count-');
    // Auxiliary ceil columns may take either integer at the shared endpoint.
    // The actual device count is checked independently from recipe rates.
    const closedRows = rows.map((row) =>
      isLayoutBoundary(row.name) && row.upper != null
        ? { ...row, upper: row.upper + LAYOUT_BOUNDARY_TOLERANCE }
        : row,
    );
    const checkedRows = (): ModelRow[] => [
      ...(mip ? closedRows : rows),
      ...layouts.flatMap((layout) => layout.dynamicRows),
    ];
    let optimalityUncertain = false;
    const materialMismatch = (
      values: ReadonlyMap<Variable, number>,
    ): string | undefined => {
      for (const region of regionModels.values())
        for (const [id, terms] of region.exactTerms) {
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
            return `${region.graph.id}/${id}`;
        }
      return undefined;
    };
    const simplexOptions: Simplex.Options = {
      msgLevel: 'off',
      ...input.simplexConfig,
      tolPrimal: Math.min(input.simplexConfig?.tolPrimal ?? 1e-10, 1e-10),
    };
    const smallBound = rational(1n, 10000000n);
    const hasSmallTarget =
      activeBases.some((base) =>
        Object.values(base.targets).some(
          (value) => value.gt(rational.zero) && value.lt(smallBound),
        ),
      ) ||
      Object.values(input.regions).some((region) =>
        resourceIds.some(
          (id) =>
            region.resourceRates[id].gt(rational.zero) &&
            region.resourceRates[id].lt(smallBound),
        ),
      );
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
    const solve = (limitTime?: number): [GlpkReturnCode, Status] => {
      const deadline = limitTime == null ? undefined : Date.now() + limitTime;
      let code: GlpkReturnCode = model[input.glpkAlgorithm](
        optionsUntil(deadline),
      );
      let status = model.status;
      if (
        hasSmallTarget &&
        (status === 'no_feasible' || code === 'no_primal_feasible')
      ) {
        if (input.glpkAlgorithm !== 'exact') {
          code = model.exact(optionsUntil(deadline));
          status = model.status;
        }
        if (code !== 'ok' || status !== 'optimal')
          smallInfeasibilityUncertain = true;
      }
      if (code === 'ok' && status === 'optimal' && mip) {
        code = model.intopt({
          ...(deadline == null ? branching : undefined),
          msgLevel: 'off',
          tolInt: layouts.length ? 1e-9 : INTEGER_TOLERANCE,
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
    ): ReturnType<typeof validateModelSolution> => {
      const deadline = limitTime == null ? undefined : Date.now() + limitTime;
      try {
        const initial = validateModelSolution(
          model,
          checkedRows(),
          integers,
          extension.integerRows,
          mip,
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
          const boundaries = model.constrs
            .filter((row) => isLayoutBoundary(row.name) && row.ub != null)
            .map((row) => ({ row, upper: row.ub }));
          try {
            for (const { variable } of bounds) {
              const value = checkedModelValue(initial.values, variable);
              variable.bounds = [value, value];
            }
            for (const { row, upper } of boundaries)
              if (upper != null) row.ub = upper + LAYOUT_BOUNDARY_TOLERANCE;
            const code = model[input.glpkAlgorithm](optionsUntil(deadline));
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
            );
            if (boundaries.length) optimalityUncertain = true;
            if (
              Math.abs(selected.cost - initial.cost) >
              1e-7 * (1 + Math.abs(initial.cost))
            )
              optimalityUncertain = true;
          } finally {
            for (const { row, upper } of boundaries) row.ub = upper;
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
          const boundaries = mip
            ? model.constrs
                .filter((row) => isLayoutBoundary(row.name) && row.ub != null)
                .map((row) => ({ row, upper: row.ub }))
            : [];
          try {
            for (const { variable } of bounds) {
              const value = checkedModelValue(values, variable);
              variable.bounds = [value, value];
            }
            for (const { row, upper } of boundaries)
              if (upper != null) row.ub = upper + LAYOUT_BOUNDARY_TOLERANCE;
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
            for (const { row, upper } of boundaries) row.ub = upper;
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
        for (const entry of [...baseModels.values(), ...supportModels]) {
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
        for (const entry of baseModels.values())
          for (const [id, target] of Object.entries(entry.base.targets)) {
            if (target.isZero()) continue;
            const expected = finiteNumber(target, `base target ${id}`);
            const actual = entry.recipes.reduce(
              (sum, { recipe, variable }) =>
                sum +
                (recipe.output[id]?.toNumber() ?? 0) *
                  checkedModelValue(values, variable),
              0,
            );
            if (actual < expected * (1 - 1e-8))
              throw new NumericalSolutionError(
                `Refined solution misses base target ${entry.base.id}/${id}`,
              );
            const ordinary = entry.recipes.reduce(
              (sum, { recipe, variable }) => {
                const output = recipe.output[id];
                if (!output?.nonzero()) return sum;
                const isCoproduct =
                  Object.values(recipe.output).filter((value) =>
                    value.gt(rational.zero),
                  ).length > 1;
                if (
                  output.gt(rational.zero) &&
                  (isCoproduct ||
                    extension.integerVariables.has(variable) ||
                    environmentIntegers.has(variable))
                )
                  return sum;
                return (
                  sum + output.toNumber() * checkedModelValue(values, variable)
                );
              },
              0,
            );
            if (ordinary > expected * (1 + 1e-8))
              throw new NumericalSolutionError(
                `Refined solution exceeds base target ${entry.base.id}/${id}`,
              );
          }
        for (const graph of graphs.values())
          for (const id of resourceIds) {
            const expected = finiteNumber(
              graph.region.resourceRates[id],
              `resource rate ${graph.id}/${id}`,
            );
            if (!expected) continue;
            const actual = (regionalSources.get(graph.id) ?? []).reduce(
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
                `Refined solution misses resource rate ${graph.id}/${id}`,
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
        return solve(limitTime);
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
    const checkedCapture = (
      limitTime?: number,
    ): ReturnType<typeof capture> | undefined => {
      try {
        return capture(limitTime);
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
      if (result.numericalUnresolved) optimalityUncertain = true;
    } else if (choices.length) {
      const result = solveEnvironmentCases(
        model,
        choices,
        mip,
        solve,
        checkedCapture,
        probe,
      );
      code = result.returnCode;
      status = result.status;
      checked = result.selected;
      if (result.numericalUnresolved) optimalityUncertain = true;
    } else {
      [code, status] = solve();
      if (code === 'ok' && status === 'optimal') checked = checkedCapture();
    }
    const time = Date.now() - started;
    if (!checked) {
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
    const supplyFlows = new Map(
      [...regionModels].map(([id, region]) => [
        id,
        flow(region.supplies, checked.values),
      ]),
    );
    const requestedItems = new Set(
      input.bases.flatMap((base) =>
        Object.entries(base.targets)
          .filter(([, value]) => value.gt(rational.zero))
          .map(([id]) => id),
      ),
    );
    const cleanFlow = (
      entry: CalculatedFlow,
      regionId: string,
      ownerId?: string,
    ): WarehouseFlow => {
      const input = { ...entry.warehouse.input };
      const region = requiredEntry(regionModels, regionId);
      for (const id of entry.roundoffInputs) {
        if (requestedItems.has(id) || resourceIds.includes(id as ResourceId))
          continue;
        const otherBaseSupplies = [...baseModels].some(
          ([id2, owner]) =>
            id2 !== ownerId &&
            owner.graph.id === regionId &&
            baseFlows.get(id2)?.warehouse.output[id]?.nonzero(),
        );
        const sharedSupply =
          ownerId != null &&
          supplyFlows.get(regionId)?.warehouse.output[id]?.nonzero();
        const external =
          region.external[id] &&
          checkedModelValue(checked.values, region.external[id]) > 0;
        const transferred = transfers.some(
          (transfer) =>
            transfer.to === regionId &&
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
      const warehouse = cleanFlow(
        requiredEntry(baseFlows, base.id),
        owner.graph.id,
        base.id,
      );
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
          owner.graph,
          owner.recipes,
          warehouse,
          checked.values,
          input.glpkAlgorithm,
        ),
        warehouse,
        environmentRuns,
      };
    }
    const regions: Record<string, BasePlanRegionResult> = {};
    for (const [id, region] of regionModels) {
      const supplyWarehouse = cleanFlow(requiredEntry(supplyFlows, id), id);
      const inventory: Record<string, Rational> = {};
      const external: Record<string, Rational> = {};
      for (const [item, variable] of Object.entries(region.inventory)) {
        const target = region.targetInventory[item];
        const value = modelQuantity(
          checkedModelValue(checked.values, variable),
        ).add(
          target
            ? modelQuantity(checkedModelValue(checked.values, target))
            : rational.zero,
        );
        if (value.gt(rational.zero)) inventory[item] = value;
      }
      for (const [item, variable] of Object.entries(region.external)) {
        const value = modelQuantity(
          checkedModelValue(checked.values, variable),
        );
        if (value.gt(rational.zero)) external[item] = value;
      }
      regions[id] = {
        supplySteps: buildSteps(
          input.solver,
          region.graph,
          region.supplies,
          supplyWarehouse,
          checked.values,
          input.glpkAlgorithm,
        ),
        supplyWarehouse,
        inventory,
        external,
      };
    }
    return {
      resultType: 'solved',
      ...(formationPreferencesComplete == null
        ? {}
        : { formationPreferencesComplete }),
      bases,
      regions,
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
