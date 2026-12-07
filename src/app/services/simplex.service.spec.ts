import { TestBed } from '@angular/core/testing';
import { MIP, Model, Variable } from 'glpk-ts';
import { of } from 'rxjs';

import { environmentSplitFurnace } from '~/helpers/environment-runs';
import { formationLayout } from '~/helpers/formation-layout';
import { optimizeFormation } from '~/helpers/formation-objectives';
import { ModData } from '~/models/data/mod-data';
import { ModHash } from '~/models/data/mod-hash';
import {
  AdjustedRecipe,
  finalizeRecipe,
  parseRecipe,
  RecipeJson,
} from '~/models/data/recipe';
import { MaximizeType } from '~/models/enum/maximize-type';
import { ObjectiveType } from '~/models/enum/objective-type';
import { ObjectiveUnit } from '~/models/enum/objective-unit';
import { SimplexResultType } from '~/models/enum/simplex-result-type';
import { ObjectiveState, RecipeObjective } from '~/models/objective';
import { rational } from '~/models/rational';
import { Entities } from '~/models/utils';
import { DatasetsService } from '~/store/datasets.service';
import { ItemId, Mocks, RecipeId, TestModule } from '~/tests';

import aefData from '../../data/aef/data.json';
import aefHash from '../../data/aef/hash.json';
import { RouterService } from './router.service';
import {
  ItemValues,
  MatrixSolution,
  MatrixState,
  SimplexService,
} from './simplex.service';

describe('SimplexService', () => {
  let service: SimplexService;
  const getState = (): MatrixState => ({
    objectives: [],
    recipeObjectives: [],
    steps: [],
    recipes: {},
    itemValues: {},
    recipeLimits: {},
    unproduceableIds: new Set(),
    excludedIds: new Set(),
    itemIds: Mocks.adjustedDataset.itemIds,
    data: Mocks.adjustedDataset,
    maximizeType: MaximizeType.Weight,
    requireMachinesOutput: true,
    costs: {
      factor: rational.one,
      machine: rational.one,
      recycling: rational(1000n),
      footprint: rational.one,
      unproduceable: rational(1000000n),
      excluded: rational.zero,
      surplus: rational.zero,
      maximize: rational(-1000000n),
      electric: rational.one,
    },
    hasSurplusCost: false,
  });
  const getResult = (
    resultType: SimplexResultType = SimplexResultType.Solved,
  ): MatrixSolution => ({
    resultType,
    time: 2,
    cost: rational.one,
    itemIds: [],
    recipeIds: [],
    unproduceableIds: new Set(),
    excludedIds: new Set(),
    surplus: {},
    unproduceable: {},
    excluded: {},
    recipes: {},
  });

  beforeEach(() => {
    TestBed.configureTestingModule({ imports: [TestModule] });
    service = TestBed.inject(SimplexService);
  });

  describe('addItemValue', () => {
    it('should add a value to an entity of Rationals', () => {
      const result: Entities<ItemValues> = {};
      service.addItemValue(result, 'id');
      expect(result['id'].out).toEqual(rational.zero);
      service.addItemValue(result, 'id', rational.one);
      expect(result['id'].out).toEqual(rational.one);
      service.addItemValue(result, 'id', rational(2n), 'lim');
      expect(result['id'].lim).toEqual(rational(2n));
    });
  });

  describe('solve', () => {
    it('should handle calculations paused', () => {
      expect(
        service.solve(
          [],
          Mocks.settingsStateInitial,
          Mocks.adjustedDataset,
          true,
        ),
      ).toEqual({ steps: [], resultType: SimplexResultType.Paused });
    });

    it('should handle empty list of objectives', () => {
      expect(
        service.solve(
          [],
          Mocks.settingsStateInitial,
          Mocks.adjustedDataset,
          false,
        ),
      ).toEqual({
        steps: [],
        resultType: SimplexResultType.Skipped,
      });
    });

    it('should update steps with solution from simplex method', () => {
      spyOn(service, 'getState').and.returnValue({
        steps: Mocks.steps,
      } as any);
      const result = getResult(SimplexResultType.Solved);
      spyOn(service, 'getSolution').and.returnValue(result);
      spyOn(service, 'updateSteps');
      expect(
        service.solve(
          Mocks.objectives,
          Mocks.settingsStateInitial,
          Mocks.adjustedDataset,
          false,
        ),
      ).toEqual({
        steps: Mocks.steps,
        resultType: SimplexResultType.Solved,
        returnCode: undefined,
        simplexStatus: undefined,
        unboundedRecipeId: undefined,
        time: 2,
        cost: rational.one,
      });
      expect(service.updateSteps).toHaveBeenCalled();
    });

    it('should determine the unbounded ray result', () => {
      const result = service.solve(
        [
          {
            id: '0',
            targetId: ItemId.Coal,
            value: rational.one,
            unit: ObjectiveUnit.Items,
            type: ObjectiveType.Maximize,
          },
        ],
        Mocks.settingsStateInitial,
        Mocks.adjustedDataset,
        false,
      );
      expect(result.unboundedRecipeId).toBeDefined();
    });

    it('enables only valid transfer keys and disables every other source', () => {
      const data = {
        ...Mocks.adjustedDataset,
        locationIds: ['tundra', 'jinlong', 'missing'],
        itemEntities: {
          ...Mocks.adjustedDataset.itemEntities,
          domain_key_tundra: {
            id: 'domain_key_tundra',
            name: '',
            category: '__domain_transfer',
            row: 0,
          },
          domain_key_jinlong: {
            id: 'domain_key_jinlong',
            name: '',
            category: '__domain_transfer',
            row: 0,
          },
        },
      };
      const settings = {
        ...Mocks.settingsStateInitial,
        modId: 'aef',
        locationIds: new Set(['tundra', 'jinlong']),
      };
      const getMatrix = spyOn(service, 'getState').and.returnValue(getState());
      spyOn(service, 'getSolution').and.returnValue(getResult());
      spyOn(service, 'updateSteps');
      const transfer = (targetId: string): ObjectiveState => ({
        id: targetId,
        targetId,
        type: ObjectiveType.DomainTransfer,
        unit: ObjectiveUnit.Items,
        value: rational.one,
      });
      const output = Mocks.objectives[0];
      const generated = (): ObjectiveState[] =>
        getMatrix.calls.mostRecent().args[0].slice(1);

      service.solve([output], settings, data, false);
      expect(generated().map((o) => [o.targetId, o.type, o.value])).toEqual([
        ['domain_key_tundra', ObjectiveType.Limit, rational.zero],
        ['domain_key_jinlong', ObjectiveType.Limit, rational.zero],
      ]);

      service.solve(
        [
          output,
          transfer('domain_key_unknown'),
          transfer('domain_key_jinlong'),
          transfer('domain_key_jinlong'),
        ],
        settings,
        data,
        false,
      );
      expect(generated().map((o) => [o.targetId, o.type, o.value])).toEqual([
        ['domain_key_jinlong', ObjectiveType.Limit, rational(1, 3600)],
        ['domain_key_jinlong', ObjectiveType.Input, rational(1, 3600)],
        ['domain_key_tundra', ObjectiveType.Limit, rational.zero],
      ]);

      service.solve(
        [output, transfer('domain_key_tundra'), transfer('domain_key_jinlong')],
        settings,
        data,
        false,
      );
      expect(generated().map((o) => [o.targetId, o.type])).toEqual([
        ['domain_key_tundra', ObjectiveType.Limit],
        ['domain_key_tundra', ObjectiveType.Input],
        ['domain_key_jinlong', ObjectiveType.Limit],
        ['domain_key_jinlong', ObjectiveType.Input],
      ]);

      for (const locationIds of [
        new Set<string>(),
        new Set(['tundra']),
        new Set(['unknown']),
      ]) {
        service.solve(
          [output, transfer('domain_key_tundra')],
          { ...settings, locationIds },
          data,
          false,
        );
        expect(generated().map((o) => [o.targetId, o.type, o.value])).toEqual([
          ['domain_key_tundra', ObjectiveType.Limit, rational.zero],
          ['domain_key_jinlong', ObjectiveType.Limit, rational.zero],
        ]);
      }

      const { domain_key_jinlong: _removed, ...oldItems } = data.itemEntities;
      service.solve(
        [output, transfer('domain_key_tundra')],
        settings,
        {
          ...data,
          itemEntities: oldItems,
        },
        false,
      );
      expect(generated().map((o) => [o.targetId, o.type, o.value])).toEqual([
        ['domain_key_tundra', ObjectiveType.Limit, rational(1, 3600)],
        ['domain_key_tundra', ObjectiveType.Input, rational(1, 3600)],
      ]);
    });
  });

  describe('transfer integer constraints', () => {
    function transferState(): MatrixState {
      const state = getState();
      const keys = ['domain_key_tundra', 'domain_key_jinlong'];
      const products = ['product_a', 'product_b'];
      const recipes: Entities<AdjustedRecipe> = {};
      for (const source of ['tundra', 'jinlong']) {
        for (const product of products) {
          const id = `transfer_${source}_${product}`;
          const key = `domain_key_${source}`;
          recipes[id] = {
            ...Mocks.adjustedDataset.adjustedRecipe[RecipeId.CopperOre],
            id,
            time: rational(3600),
            producers: ['__domain_transfer'],
            in: { [key]: rational.one },
            out: { [product]: rational(150) },
            output: {
              [key]: rational(-1, 3600),
              [product]: rational(150, 3600),
            },
            produces: new Set([product]),
            cost: rational.one,
          };
        }
      }
      state.recipes = recipes;
      state.data = {
        ...Mocks.adjustedDataset,
        modId: 'aef',
        itemAvailableIoRecipeIds: Object.fromEntries(
          [...keys, ...products].map((item) => [
            item,
            Object.values(recipes)
              .filter((recipe) => recipe.output[item])
              .map((r) => r.id),
          ]),
        ),
      };
      state.itemValues = {
        product_a: { out: rational(75, 3600) },
        product_b: { out: rational(75, 3600) },
        domain_key_tundra: {
          out: rational.zero,
          in: rational(1, 3600),
          lim: rational(1, 3600),
        },
        domain_key_jinlong: {
          out: rational.zero,
          in: rational(1, 3600),
          lim: rational(1, 3600),
        },
      };
      return state;
    }

    it('uses separate per-source capacities and integer shipments in GLPK', () => {
      const state = transferState();
      const result = service.glpk(state);
      expect(result.error).toBeFalse();
      expect(result.status).toBe('optimal');
      expect(result.cost).toEqual(rational(2));
      const transfers = Object.entries(result.recipes);
      expect(transfers.length).toBe(2);
      expect(transfers.every(([, value]) => value.isInteger())).toBeTrue();
      for (const source of ['tundra', 'jinlong']) {
        expect(
          transfers
            .filter(([id]) => id.startsWith(`transfer_${source}_`))
            .reduce((sum, [, value]) => sum.add(value), rational.zero),
        ).toEqual(rational.one);
      }

      const tundraOnly = transferState();
      tundraOnly.itemValues['domain_key_jinlong'] = {
        out: rational.zero,
        lim: rational.zero,
      };
      expect(service.glpk(tundraOnly).error).toBeTrue();
      const disabled = transferState();
      for (const key of ['domain_key_tundra', 'domain_key_jinlong'])
        disabled.itemValues[key] = { out: rational.zero, lim: rational.zero };
      expect(service.glpk(disabled).error).toBeTrue();
    });

    it('also enforces integer shipments for direct recipe objectives', () => {
      const state = transferState();
      const recipe = state.recipes['transfer_tundra_product_a'];
      state.recipes = {};
      state.recipeObjectives = [
        {
          id: 'direct-transfer',
          targetId: recipe.id,
          recipe,
          unit: ObjectiveUnit.Machines,
          type: ObjectiveType.Output,
          value: rational(1, 2),
        },
      ];
      state.itemValues['product_a'].out = rational.zero;
      state.itemValues['product_b'].out = rational.zero;
      expect(service.glpk(state).error).toBeTrue();
    });

    it('solves shipments using actual recipes from both game-data sources', () => {
      const state = getState();
      const recipeIds = [
        'transfer_tundra_equip_script_1',
        'transfer_tundra_equip_script_2',
        'transfer_jinlong_copper_ore',
      ];
      const recipes: Entities<AdjustedRecipe> = {};
      for (const id of recipeIds) {
        const raw = aefData.recipes.find((recipe) => recipe.id === id);
        expect(raw).toBeDefined();
        const recipe: AdjustedRecipe = {
          ...Mocks.adjustedDataset.adjustedRecipe[RecipeId.CopperOre],
          ...parseRecipe(raw as unknown as RecipeJson),
          produces: new Set(),
          output: {},
          cost: rational.one,
        };
        finalizeRecipe(recipe);
        recipes[id] = recipe;
      }
      const itemIds = [
        'domain_key_tundra',
        'domain_key_jinlong',
        'equip_script_1',
        'equip_script_2',
        'copper_ore',
      ];
      state.recipes = recipes;
      state.data = {
        ...Mocks.adjustedDataset,
        modId: 'aef',
        itemAvailableIoRecipeIds: Object.fromEntries(
          itemIds.map((id) => [
            id,
            Object.values(recipes)
              .filter((recipe) => recipe.output[id])
              .map((recipe) => recipe.id),
          ]),
        ),
      };
      state.itemValues = {
        domain_key_tundra: {
          out: rational.zero,
          in: rational(1, 3600),
          lim: rational(1, 3600),
        },
        domain_key_jinlong: {
          out: rational.zero,
          in: rational(1, 3600),
          lim: rational(1, 3600),
        },
        equip_script_1: { out: rational(75, 3600) },
        equip_script_2: { out: rational.zero },
        copper_ore: { out: rational(750, 3600) },
      };
      expect(recipes['transfer_jinlong_copper_ore'].time).toEqual(
        rational(3600),
      );
      expect(
        recipes['transfer_jinlong_copper_ore'].in['domain_key_jinlong'],
      ).toEqual(rational.one);
      expect(recipes['transfer_jinlong_copper_ore'].out['copper_ore']).toEqual(
        rational(1500),
      );
      const result = service.glpk(state);
      expect(result.status).toBe('optimal');
      expect(result.error).toBeFalse();
      expect(result.recipes).toEqual({
        transfer_tundra_equip_script_1: rational.one,
        transfer_jinlong_copper_ore: rational.one,
      });
      expect(result.cost).toEqual(rational(2));

      // A second half-stack from Tundra needs another whole shipment, but the
      // two Tundra recipes share the same one-shipment capacity.
      state.itemValues['equip_script_2'].out = rational(75, 7200);
      expect(service.glpk(state).error).toBeTrue();
      state.itemValues['equip_script_2'].out = rational.zero;
      state.itemValues['domain_key_jinlong'] = {
        out: rational.zero,
        lim: rational.zero,
      };
      expect(service.glpk(state).error).toBeTrue();
    });
  });

  describe('environment support devices', () => {
    const inertRun = 'environment_run_vaporizer_1_gas_inert';

    for (const [fixedCost, delta] of [[0, 1e-8], [1e6, 1e-4]] as const) {
      it(`preserves the cheaper formation at cost ${fixedCost} with difference ${delta}`, () => {
        const model = new Model({ sense: 'min' });
        const fixed = model.addVar({ lb: 1, ub: 1, obj: fixedCost });
        const cheap = model.addVar({ lb: 0, type: 'integer', obj: 1 });
        const costly = model.addVar({ lb: 0, type: 'integer', obj: 1 + delta });
        const forge = model.addVar({ lb: 1, ub: 1, type: 'integer' });
        const field = model.addVar({ lb: 1, ub: 1, type: 'integer' });
        model.addConstr({ coeffs: [[cheap, 2], [costly, 1]], lb: 1 });

        const result = optimizeFormation({
          model,
          layout: {
            forges: forge,
            fields: [field],
            choices: [],
            conflict() { return undefined; },
            preferences() { return []; },
          },
          choices: [],
          outputs: { product: [[cheap, rational(2)], [costly, rational.one]] },
          routes: [],
          solve() {
            const code = model.simplex({ msgLevel: 'off' });
            if (code !== 'ok' || model.status !== 'optimal')
              return [code, model.status];
            const mip = model.intopt({ msgLevel: 'off', tolInt: 1e-9, tolObj: 1e-15 });
            return [mip, model.statusMIP];
          },
        });

        expect(result.returnCode).toBe('ok');
        expect(result.status).toBe('optimal');
        const values = result.values ?? [];
        expect(values[cheap.id - 1]).toBe(1);
        expect(values[costly.id - 1]).toBe(0);
        expect(values[forge.id - 1]).toBe(1);
        expect(2 * values[cheap.id - 1] + values[costly.id - 1]).toBe(2);
        expect(fixedCost * values[fixed.id - 1] +
          values[cheap.id - 1] + (1 + delta) * values[costly.id - 1])
          .toBe(fixedCost + 1);
      });
    }

    for (const [fixedCost, unitCost, delta] of [
      [1e12, 1, 0.001],
      [0, 1e9, 0.000001],
      [0, 1e12, 0.001],
    ]) it(`preserves a ${String(delta)} cost difference at ${String(fixedCost)}/${String(unitCost)}`, () => {
      const model = new Model({ sense: 'min' });
      model.addVar({ lb: 1, ub: 1, obj: fixedCost });
      const cheap = model.addVar({ lb: 0, type: 'integer', obj: unitCost });
      const costly = model.addVar({ lb: 0, type: 'integer', obj: unitCost + delta });
      const forge = model.addVar({ lb: 1, ub: 1, type: 'integer' });
      const field = model.addVar({ lb: 1, ub: 1, type: 'integer' });
      model.addConstr({ coeffs: [[cheap, 2], [costly, 1]], lb: 1 });
      let first = true;
      const result = optimizeFormation({
        model,
        layout: {
          forges: forge,
          fields: [field],
          choices: [],
          conflict() { return undefined; },
          preferences() { return []; },
        },
        choices: [],
        outputs: { product: [[cheap, rational(2)], [costly, rational.one]] },
        routes: [],
        solve(limitTime) {
          // Ensure the first, economic solve supplies the known cheaper route.
          if (first) costly.ub = 0;
          const answer = service.glpkSimplex(model, true, true, true, limitTime);
          if (first) { costly.ub = undefined; first = false; }
          return answer;
        },
      });
      expect(result.status).toBe('optimal');
      expect(result.formationPreferencesComplete).toBeFalse();
      expect(result.values![cheap.id - 1]).toBe(1);
      expect(result.values![costly.id - 1]).toBe(0);
    });

    for (const active of [false, true]) it('handles an out-of-bounds economic result', () => {
      const model = new Model({ sense: 'min' });
      const invalid = model.addVar({ lb: 0 });
      const forge = model.addVar({ lb: 1, ub: 1, type: 'integer' });
      const field = model.addVar({
        lb: active ? 1 : 0,
        ub: active ? 1 : 0,
        type: 'integer',
      });
      spyOnProperty(invalid, 'valueMIP', 'get').and.returnValue(-1e-18);
      const result = optimizeFormation({
        model,
        layout: {
          forges: forge,
          fields: [field],
          choices: [],
          conflict() { return undefined; },
          preferences() { return []; },
        },
        choices: [],
        outputs: {},
        routes: [],
        solve: (limitTime, presolve) =>
          service.glpkSimplex(model, true, true, true, limitTime, presolve),
      });
      if (active) {
        expect(result.returnCode).toBe('failure');
        expect(result.status).toBe('undefined');
        expect(result.values).toBeUndefined();
      } else {
        expect(result.returnCode).toBe('ok');
        expect(result.status).toBe('optimal');
      }
    });

    it('recovers a zero flow and keeps the economic solution when layout search times out', () => {
      const model = new Model({ sense: 'min' });
      const active = model.addVar({ type: 'binary', obj: 1 });
      const flow = model.addVar({ lb: 0, obj: 2 });
      model.addConstr({ coeffs: [[active, 1]], lb: 1 });
      model.addConstr({ coeffs: [[flow, 1]], ub: 0 });
      spyOnProperty(flow, 'valueMIP', 'get').and.returnValue(-3.55e-15);
      let solves = 0;
      const result = optimizeFormation({
        model,
        layout: {
          forges: active,
          fields: [active],
          choices: [],
          conflict() { return undefined; },
          preferences() { return []; },
        },
        choices: [],
        outputs: {},
        routes: [],
        solve(limitTime) {
          if (++solves === 1) return service.glpkSimplex(model, true, true, true);
          expect(limitTime).toBeGreaterThan(0);
          expect(limitTime).toBeLessThanOrEqual(200);
          return ['time_limit', 'undefined'];
        },
      });
      expect(solves).toBe(2);
      expect(result.status).toBe('optimal');
      expect(result.cost).toBe(1);
      expect(result.values).toEqual([1, 0]);
      expect(active.type).toBe('binary');
      expect(result.formationPreferencesComplete).toBeFalse();
    });

    it('does not waive the cost of a positive micro-flow', () => {
      const model = new Model({ sense: 'min' });
      const cheap = model.addVar({ lb: 0, type: 'integer', obj: 1 });
      const costly = model.addVar({ lb: 0, type: 'integer', obj: 1 });
      const flow = model.addVar({ lb: 0, obj: 1000 });
      const forge = model.addVar({ lb: 1, ub: 1, type: 'integer' });
      const field = model.addVar({ lb: 1, ub: 1, type: 'integer' });
      model.addConstr({ coeffs: [[cheap, 2], [costly, 1]], lb: 1 });
      model.addConstr({ coeffs: [[flow, 1], [costly, -0.000001]], lb: 0 });
      const result = optimizeFormation({
        model,
        layout: {
          forges: forge,
          fields: [field],
          choices: [],
          conflict() { return undefined; },
          preferences() { return []; },
        },
        choices: [],
        outputs: { product: [[cheap, rational(2)], [costly, rational.one]] },
        routes: [],
        solve: (limitTime) => service.glpkSimplex(model, true, true, true, limitTime),
      });
      expect(result.status).toBe('optimal');
      expect(result.values![cheap.id - 1]).toBe(1);
      expect(result.values![costly.id - 1]).toBe(0);
      expect(result.values![flow.id - 1]).toBe(0);
    });

    it('preserves a small difference between large continuous supply costs', () => {
      const model = new Model({ sense: 'min' });
      const cheap = model.addVar({ lb: 0, type: 'integer' });
      const costly = model.addVar({ lb: 0, type: 'integer' });
      const cheapSupply = model.addVar({ lb: 0, obj: 1e9 });
      const costlySupply = model.addVar({ lb: 0, obj: 1e9 + 0.000001 });
      const forge = model.addVar({ lb: 1, ub: 1, type: 'integer' });
      const field = model.addVar({ lb: 1, ub: 1, type: 'integer' });
      model.addConstr({ coeffs: [[cheap, 2], [costly, 1]], lb: 1 });
      model.addConstr({ coeffs: [[cheapSupply, 1], [cheap, -1]], lb: 0, ub: 0 });
      model.addConstr({ coeffs: [[costlySupply, 1], [costly, -1]], lb: 0, ub: 0 });
      let first = true;
      const result = optimizeFormation({
        model,
        layout: {
          forges: forge,
          fields: [field],
          choices: [],
          conflict() { return undefined; },
          preferences() { return []; },
        },
        choices: [],
        outputs: { product: [[cheap, rational(2)], [costly, rational.one]] },
        routes: [],
        solve(limitTime) {
          if (first) costly.ub = 0;
          const answer = service.glpkSimplex(model, true, true, true, limitTime);
          if (first) { costly.ub = undefined; first = false; }
          return answer;
        },
      });
      expect(result.status).toBe('optimal');
      expect(result.formationPreferencesComplete).toBeFalse();
      expect(result.values![cheap.id - 1]).toBe(1);
      expect(result.values![costly.id - 1]).toBe(0);
    });

    it('allows continuous supply changes whose exact decimal costs cancel', () => {
      const model = new Model({ sense: 'min' });
      const first = model.addVar({ lb: 0, type: 'integer' });
      const second = model.addVar({ lb: 0, type: 'integer' });
      const firstSupply = model.addVar({ lb: 0, obj: 10 });
      const secondSupply = model.addVar({ lb: 0, obj: 10 });
      const forge = model.addVar({ lb: 1, ub: 1, type: 'integer' });
      const field = model.addVar({ lb: 1, ub: 1, type: 'integer' });
      model.addConstr({ coeffs: [[first, 2], [second, 1]], lb: 1 });
      model.addConstr({ coeffs: [[firstSupply, 1], [first, -1]], lb: 0, ub: 0 });
      model.addConstr({ coeffs: [[secondSupply, 1], [second, -1]], lb: 0, ub: 0 });
      let initial = true;
      const result = optimizeFormation({
        model,
        layout: {
          forges: forge,
          fields: [field],
          choices: [],
          conflict() { return undefined; },
          preferences() { return []; },
        },
        choices: [],
        outputs: { product: [[first, rational(2)], [second, rational.one]] },
        routes: [],
        solve(limitTime) {
          if (initial) second.ub = 0;
          const answer = service.glpkSimplex(model, true, true, true, limitTime);
          if (initial) { second.ub = undefined; initial = false; }
          return answer;
        },
      });
      expect(result.formationPreferencesComplete).toBeTrue();
      expect(result.values![first.id - 1]).toBe(0);
      expect(result.values![second.id - 1]).toBe(1);
    });

    for (const [copper, xiranite, expected] of [
      [12, 132, [5, 5, 0, 25]],
      [132, 12, [5, 5, 25, 0]],
    ] as const) it('finishes the real two-product layout with 5-aligned counts', async () => {
      const router = TestBed.inject(RouterService);
      const mod = aefData as unknown as ModData;
      const hash = aefHash as unknown as ModHash;
      TestBed.inject(DatasetsService).loadData('aef', mod, hash);
      spyOn(router.dataSvc, 'requestData').and.returnValue(of([mod, hash]));
      await router.updateState('aef', {
        o: [`copper_enr_heng*${String(copper)}`, `xiranite_enr_heng*${String(xiranite)}`],
        r: [
          'formation_magic_heng_item_copper_enr_heng_1*****100',
          'formation_magic_heng_item_copper_enr_heng_2*****200',
          'formation_magic_heng_item_xiranite_enr_heng_1*****100',
          'formation_magic_heng_item_xiranite_enr_heng_2*****200',
        ],
        iex: 'Bi*1*CQ',
        rex: 'EK*EX*FK*GK',
      }, true);
      const result = router.objectivesSvc.matrixResult();
      expect(result.resultType).toBe(SimplexResultType.Solved);
      expect(result.cost?.toNumber()).toBeCloseTo(7000, 6);
      const count = (id: string): number => result.steps
        .filter((step) => step.recipeId === id)
        .reduce((total, step) => total + (step.machines?.toNumber() ?? 0), 0);
      expect([
        count('formation_magic_heng_item_copper_enr_heng_1'),
        count('formation_magic_heng_item_xiranite_enr_heng_1'),
        count('formation_magic_heng_item_copper_enr_heng_2'),
        count('formation_magic_heng_item_xiranite_enr_heng_2'),
      ]).toEqual([...expected]);
    });

    for (const transfer of [true, false]) {
      it(`solves the v11 bright copper plan with transfer ${String(transfer)}`, async () => {
        const router = TestBed.inject(RouterService);
        const mod = aefData as unknown as ModData;
        const hash = aefHash as unknown as ModHash;
        TestBed.inject(DatasetsService).loadData('aef', mod, hash);
        spyOn(router.dataSvc, 'requestData').and.returnValue(of([mod, hash]));
        // Both plans used to discard a feasible MIP after a zero flow came
        // back as -3.55e-15, even with integer presolve enabled.
        await router.updateState('aef', {
          o: [
            'C0*60', 'Cy*30', 'Cz*30', 'Cx*3', 'CM*18', 'B4*24',
            'Z*0*3*11', 'Z*30*3*12', 't*0*3*11',
            'W*0*3*11', 'W*6*3*12', 'CM*0*3*11', 'CM*30*3*12',
            'DK*0*3*11', 'DK*17*3*12', 'DJ*0*3*11', 'DJ*27*3*12',
            'Bg*16**13', ...(transfer ? ['CI***14'] : []),
          ],
          loc: 'A',
        }, false);
        const result = router.objectivesSvc.matrixResult();
        expect(result.resultType).toBe(SimplexResultType.Solved);
        expect(result.cost?.toNumber()).toBeCloseTo(transfer ? 260200.807888889 : 266484.419, 5);
        expect(result.environmentRuns).toEqual({
          [environmentSplitFurnace]: rational(14),
          environment_run_vaporizer_1_gas_acid: rational.one,
          [inertRun]: rational(2),
        });
      });
    }

    for (const [rate, cost] of [
      [28, 264974.624833333],
      [29, 266094.098666667],
    ]) {
      it(`solves the ${rate}/min plan without retrying incompatible layouts`, async () => {
        const router = TestBed.inject(RouterService);
        const mod = aefData as unknown as ModData;
        const hash = aefHash as unknown as ModHash;
        TestBed.inject(DatasetsService).loadData('aef', mod, hash);
        spyOn(router.dataSvc, 'requestData').and.returnValue(of([mod, hash]));
        await router.updateState('aef', {
          o: [
            `Cy*${rate}`, 'Cz*30', 'Cx*3', 'CM*18', 'C0*60', 'B4*24',
            'Z*0*3*11', 'Z*30*3*12', 't*0*3*11',
            'W*0*3*11', 'W*6*3*12', 'CM*0*3*11', 'CM*30*3*12',
            'DK*0*3*11', 'DK*17*3*12', 'DJ*0*3*11', 'DJ*27*3*12',
            'Bg*16**13',
          ],
        }, false);
        const check = spyOn(service, 'glpkSimplex').and.callThrough();
        const result = router.objectivesSvc.matrixResult();
        expect(result.resultType).toBe(SimplexResultType.Solved);
        expect(result.cost?.toNumber()).toBeCloseTo(cost, 5);
        expect(result.environmentRuns?.[environmentSplitFurnace]).toEqual(rational(14));
        // Count economic searches separately from the timed layout preferences.
        expect(check.calls.all().filter((call) => call.args[4] == null).length).toBe(1);
      });
    }

    it('solves the shared copper component plan within a bounded integer search', async () => {
      const router = TestBed.inject(RouterService);
      const mod = aefData as unknown as ModData;
      const hash = aefHash as unknown as ModHash;
      TestBed.inject(DatasetsService).loadData('aef', mod, hash);
      spyOn(router.dataSvc, 'requestData').and.returnValue(of([mod, hash]));
      // v11 share with two trading targets, five balancing furnaces and regional limits.
      await router.updateState(
        'aef',
        {
          o: [
            'Ca*5*3', 'DM*2*3', 'EW*5*3',
            'Z*0*3*11', 'Z*30*3*12', 't*0*3*11',
            'W*0*3*11', 'W*6*3*12', 'CM*0*3*11', 'CM*30*3*12',
            'DK*0*3*11', 'DK*17*3*12', 'DJ*0*3*11', 'DJ*27*3*12',
            'Bg*16**13', 'CI***14',
          ],
          rex: 'DF',
          loc: 'A',
        },
        false,
      );
      router.objectivesSvc.add({
        targetId: 'copper_xiranite_ming',
        unit: ObjectiveUnit.Items,
      });

      // A node budget catches the original branching explosion independently of CPU speed.
      const intopt = Model.prototype.intopt;
      spyOn(Model.prototype, 'intopt').and.callFake(
        function (this: Model, options?: MIP.Options) {
          return intopt.call(this, {
            ...options,
            callback: (tree) => {
              if (tree.size.total > 5000) tree.terminate();
              else options?.callback?.(tree);
            },
          });
        },
      );
      const result = router.objectivesSvc.matrixResult();
      expect(result.resultType).toBe(SimplexResultType.Solved);
      expect(result.cost?.toNumber()).toBeCloseTo(130454.47166666666, 4);
      expect(result.environmentRuns?.[environmentSplitFurnace]).toEqual(rational(8));
    });

    function recipe(id: string): AdjustedRecipe {
      const json = aefData.recipes.find((value) => value.id === id);
      if (!json) throw new Error(`Missing fixture recipe ${id}`);
      const adjusted: AdjustedRecipe = {
        ...Mocks.adjustedDataset.adjustedRecipe[RecipeId.CopperOre],
        ...parseRecipe(json as unknown as RecipeJson),
        produces: new Set(),
        output: {},
        cost: rational.one,
      };
      finalizeRecipe(adjusted);
      return adjusted;
    }

    function run(id: string, gas: string): AdjustedRecipe {
      const adjusted: AdjustedRecipe = {
        ...Mocks.adjustedDataset.adjustedRecipe[RecipeId.CopperOre],
        ...parseRecipe({
          id,
          name: id,
          category: 'machine',
          row: 0,
          producers: [],
          time: 60,
          in: { [gas]: 6 },
          out: {},
        }),
        produces: new Set(),
        output: {},
        cost: rational.one,
      };
      finalizeRecipe(adjusted);
      return adjusted;
    }

    function fixture(
      objectives: RecipeObjective[],
      runs: AdjustedRecipe[],
      regular: AdjustedRecipe[] = [],
    ): MatrixState {
      const state = getState();
      const recipes = [...regular, ...runs];
      const used = [
        ...recipes,
        ...objectives.map((objective) => objective.recipe),
      ];
      const itemIds = [
        ...new Set(
          used.flatMap((value) => [
            ...Object.keys(value.in),
            ...Object.keys(value.out),
          ]),
        ),
      ];
      const inputs = new Set(used.flatMap((value) => Object.keys(value.in)));
      state.data = {
        ...Mocks.adjustedDataset,
        modId: 'aef',
        itemAvailableIoRecipeIds: Object.fromEntries(
          itemIds.map((id) => [
            id,
            regular
              .filter((value) => value.output[id])
              .map((value) => value.id),
          ]),
        ),
      };
      state.itemIds = itemIds;
      state.itemValues = Object.fromEntries(
        itemIds.map((id) => [id, { out: rational.zero }]),
      );
      state.unproduceableIds = inputs;
      state.excludedIds = new Set();
      state.recipes = Object.fromEntries(
        recipes.map((value) => [value.id, value]),
      );
      state.recipeObjectives = objectives;
      state.environmentRunIds = runs.map((value) => value.id);
      return state;
    }

    function objective(
      adjusted: AdjustedRecipe,
      value: number,
      id = adjusted.id,
    ): RecipeObjective {
      return {
        id,
        targetId: adjusted.id,
        type: ObjectiveType.Output,
        unit: ObjectiveUnit.Machines,
        value: rational(value),
        recipe: adjusted,
      };
    }

    function solve(state: MatrixState): Record<string, number> {
      const result = service.glpk(state);
      expect(result.status).toBe('optimal');
      expect(result.error).toBeFalse();
      return Object.fromEntries(
        Object.entries(result.recipes).map(([id, value]) => [
          id,
          value.toNumber(),
        ]),
      );
    }

    it('rounds same-gas support from both recipe and objective variables', () => {
      const source = recipe('gas_copper_enr-gas_inert');
      const support = run(inertRun, 'gas_inert');
      const state = fixture(
        [objective(source, 2, 'explicit')],
        [support],
        [source],
      );
      state.itemValues['gas_copper_enr'].out = source.output[
        'gas_copper_enr'
      ].mul(rational(3));
      const result = solve(state);
      expect(result[source.id]).toBeCloseTo(3);
      expect(result[inertRun]).toBeCloseTo(2);
      // Six units of gas per minute for each operating support device.
      expect(state.recipes[inertRun].output['gas_inert']).toEqual(
        rational(-1, 10),
      );
    });

    it('rounds gas support around the four-machine boundary and allows manual zero', () => {
      const source = recipe('gas_copper_enr-gas_inert');
      const support = run(inertRun, 'gas_inert');
      const count = (value: number, manual?: number): number => {
        const state = fixture([objective(source, value)], [support]);
        if (manual != null)
          state.environmentOverrides = { [inertRun]: rational(manual) };
        return solve(state)[inertRun] ?? 0;
      };
      expect(count(4)).toBe(1);
      expect(count(0.0005)).toBe(1);
      expect(count(4.0005)).toBe(2);
      expect(count(4.002)).toBe(2);
      expect(count(4.002, 0)).toBe(0);
      expect(count(4.002, 3)).toBe(3);
    });

    it('rounds installed machines per recipe and combines ordinary and objective columns', () => {
      const first = recipe('gas_copper_enr-gas_inert');
      const second = recipe('gas_xiranite_enr-gas_inert');
      const support = run(inertRun, 'gas_inert');
      const distinct = fixture(
        [objective(first, 3.2), objective(second, 0.8)],
        [support],
      );
      expect(solve(distinct)[inertRun]).toBe(2);

      const combined = fixture(
        [objective(first, 0.8), objective(second, 0.8)],
        [support],
        [first],
      );
      combined.itemValues['gas_copper_enr'].out = first.output[
        'gas_copper_enr'
      ].mul(rational(2.2));
      expect(solve(combined)[inertRun]).toBe(1);
    });

    it('keeps a fixed gas device dormant when an alternate production route is used', () => {
      const gasRecipe = recipe('gas_copper_enr-gas_inert');
      const alternate: AdjustedRecipe = {
        ...gasRecipe,
        id: 'alternate',
        in: {},
        produces: new Set(),
        output: {},
      };
      finalizeRecipe(alternate);
      const support = run(inertRun, 'gas_inert');
      const state = fixture([], [support], [gasRecipe, alternate]);
      state.itemValues['gas_copper_enr'].out = rational.one;
      state.environmentOverrides = { [inertRun]: rational(7) };
      const result = solve(state);
      expect(result[alternate.id]).toBe(1);
      expect(result[gasRecipe.id] ?? 0).toBe(0);
      expect(result[inertRun] ?? 0).toBe(0);
    });

    it('applies a manual gas device as soon as demand exceeds the numeric tolerance', () => {
      const source = recipe('gas_copper_enr-gas_inert');
      const support = run(inertRun, 'gas_inert');
      const count = (value: number): number => {
        const state = fixture([objective(source, value)], [support]);
        state.environmentOverrides = { [inertRun]: rational(2) };
        return solve(state)[inertRun] ?? 0;
      };
      expect(count(0)).toBe(0);
      expect(count(0.0000005)).toBe(0);
      expect(count(0.000002)).toBe(2);
      expect(count(0.0005)).toBe(2);
    });

    it('keeps the bounded idle branch when an unbounded relaxation has no integer solution', () => {
      const source = recipe('gas_copper_enr-gas_inert');
      const inertPump = recipe('gas_inert');
      const xiranitePump = recipe('gas_xiranite');
      const state = fixture([], [run(inertRun, 'gas_inert')], [source, inertPump, xiranitePump]);
      state.objectives = [{
        id: 'gas-pump-limit',
        targetId: 'gas_pump_1',
        unit: ObjectiveUnit.Machines,
        type: ObjectiveType.MachineLimit,
        value: rational.one,
      }];
      state.environmentOverrides = { [inertRun]: rational.one };
      state.unproduceableIds.delete('gas_inert');
      state.unproduceableIds.delete('gas_xiranite');
      state.itemValues['gas_copper_enr'].max = rational.one;
      state.itemValues['gas_xiranite'].out = rational(1, 1000);
      state.costs = { ...state.costs, unproduceable: rational.zero };
      const check = spyOn(service, 'glpkSimplex').and.callThrough();
      const result = solve(state);
      expect(result[inertRun] ?? 0).toBe(0);
      expect(result[source.id] ?? 0).toBeLessThanOrEqual(0.000001);
      expect(result[xiranitePump.id]).toBe(1);
      expect(check.calls.all().some((call) => call.returnValue[1] === 'no_feasible')).toBeTrue();
    });

    it('groups tiny recipe demands when deciding which device targets are visible', () => {
      const first = recipe('gas_copper_enr-gas_inert');
      const second = recipe('gas_xiranite_enr-gas_inert');
      const state = fixture(
        [objective(first, 0.0000006), objective(second, 0.0000006)],
        [run(inertRun, 'gas_inert')],
      );
      state.environmentOverrides = { [inertRun]: rational.zero };
      spyOn(service, 'getState').and.returnValue(state);
      const result = getResult();
      spyOn(service, 'getSolution').and.returnValue(result);
      spyOn(service, 'updateSteps');
      const calculate = () => service.solve(
        [Mocks.objectives[0]],
        { ...Mocks.settingsStateInitial, modId: 'test' },
        Mocks.adjustedDataset,
        false,
      );
      expect(calculate().environmentRuns?.[inertRun]).toEqual(rational.zero);
      state.recipeObjectives = [objective(first, 0.000001)];
      result.recipes[inertRun] = rational(2);
      expect(calculate().environmentRuns?.[inertRun]).toEqual(rational(2));
    });


    it('selects whole formation positions for item demands without environment runs', () => {
      const source = recipe('formation_magic_ming_item_copper_ming_1');
      expect(source.flags.has('formation')).toBeTrue();

      for (const [demand, positions] of [
        [0, 0],
        [0.5, 1],
        [1, 1],
        [1.5, 2],
        [25.5, 26],
      ]) {
        const state = fixture([], [], [source]);
        const rate = source.output['copper_ming'];
        state.itemValues['copper_ming'].out = rate.mul(rational(demand));
        const result = service.glpk(state);

        expect(result.status).withContext(`demand ${demand}`).toBe('optimal');
        expect(result.error).withContext(`demand ${demand}`).toBeFalse();
        expect(result.recipes[source.id] ?? rational.zero)
          .withContext(`demand ${demand}`)
          .toEqual(rational(positions));
        expect(result.surplus['copper_ming'] ?? rational.zero)
          .withContext(`demand ${demand}`)
          .toEqual(rate.mul(rational(positions - demand)));
      }
    });

    it('rounds each formation recipe separately but leaves other recipes continuous', () => {
      const first = recipe('formation_magic_ming_item_copper_ming_1');
      const second = recipe('formation_magic_ming_item_xiranite_ming_1');
      const state = fixture([], [], [first, second]);
      state.itemValues['copper_ming'].out = first.output['copper_ming'].div(
        rational(2),
      );
      state.itemValues['xiranite_ming'].out = second.output[
        'xiranite_ming'
      ].div(rational(2));
      const result = service.glpk(state);
      expect(result.status).toBe('optimal');
      expect(result.error).toBeFalse();
      expect(result.recipes[first.id]).toEqual(rational.one);
      expect(result.recipes[second.id]).toEqual(rational.one);

      const ordinary = recipe('gas_copper_enr-gas_inert');
      const continuous = fixture([], [], [ordinary]);
      continuous.itemValues['gas_copper_enr'].out = ordinary.output[
        'gas_copper_enr'
      ].div(rational(2));
      const continuousResult = service.glpk(continuous);
      expect(continuousResult.status).toBe('optimal');
      expect(continuousResult.error).toBeFalse();
      expect(continuousResult.recipes[ordinary.id]).toEqual(rational(1, 2));
    });

    it('keeps exact formation machine outputs and rejects a fractional target', () => {
      const source = recipe('formation_magic_ming_item_copper_ming_1');
      for (const count of [0, 1, 2]) {
        const state = fixture([objective(source, count)], []);
        const result = service.glpk(state);
        expect(result.status).withContext(`count ${count}`).toBe('optimal');
        expect(result.error).withContext(`count ${count}`).toBeFalse();
        expect(state.recipeObjectives[0].value).toEqual(rational(count));
      }
      const fractional = fixture([objective(source, 0.5)], []);
      const fractionalResult = service.glpk(fractional);
      expect(fractionalResult.error).toBeTrue();
      expect(fractionalResult.status).toBe('no_feasible');
    });

    it('floors a formation recipe input capacity but allows partial item use', () => {
      const source = recipe('formation_magic_ming_item_copper_ming_1');
      const ordinary = recipe('gas_copper_enr-gas_inert');
      const itemIds = ['copper_ming', 'gas_copper_enr'];
      const data = {
        ...Mocks.adjustedDataset,
        modId: 'aef',
        itemIds,
        itemAvailableRecipeIds: Object.fromEntries(
          itemIds.map((id) => [id, []]),
        ),
        itemAvailableIoRecipeIds: Object.fromEntries(
          itemIds.map((id) => [id, []]),
        ),
      };
      const settings = {
        ...Mocks.settingsStateInitial,
        modId: 'aef',
        excludedItemIds: new Set<string>(),
      };
      const inputState = (
        input: ObjectiveState,
        product: string,
        demand: number,
      ) =>
        service.getState(
          [
            input,
            {
              id: 'demand',
              targetId: product,
              unit: ObjectiveUnit.Items,
              type: ObjectiveType.Output,
              value: rational(demand),
            },
          ],
          settings,
          data,
        );
      const formationInput = {
        ...objective(source, 1.5),
        type: ObjectiveType.Input,
      };
      const rate = source.output['copper_ming'];
      const partial = inputState(
        formationInput,
        'copper_ming',
        rate.div(rational(2)).toNumber(),
      );
      expect(partial.itemValues['copper_ming'].in).toEqual(rate);
      const partialResult = service.glpk(partial);
      expect(partialResult.status).toBe('optimal');
      expect(partialResult.error).toBeFalse();
      expect(partialResult.unproduceable['copper_ming']).toBeUndefined();
      expect(partialResult.surplus['copper_ming']).toBeUndefined();
      expect(partialResult.cost).toEqual(rational.zero);

      const excess = inputState(
        formationInput,
        'copper_ming',
        rate.mul(rational(5, 4)).toNumber(),
      );
      const excessResult = service.glpk(excess);
      expect(excessResult.status).toBe('optimal');
      expect(excessResult.unproduceable['copper_ming']).toEqual(
        rate.div(rational(4)),
      );

      const itemInput = inputState(
        {
          id: 'item-input',
          targetId: 'copper_ming',
          unit: ObjectiveUnit.Items,
          type: ObjectiveType.Input,
          value: rate.mul(rational(3, 2)),
        },
        'copper_ming',
        rate.toNumber(),
      );
      expect(itemInput.itemValues['copper_ming'].in).toEqual(
        rate.mul(rational(3, 2)),
      );
      const ordinaryInput = inputState(
        { ...objective(ordinary, 1.5), type: ObjectiveType.Input },
        'gas_copper_enr',
        1,
      );
      expect(ordinaryInput.itemValues['gas_copper_enr'].in).toEqual(
        ordinary.output['gas_copper_enr'].mul(rational(3, 2)),
      );
    });

    it('honors a fractional formation recipe limit as whole-position capacity', () => {
      const source = recipe('formation_magic_ming_item_copper_ming_1');
      const rate = source.output['copper_ming'];
      const limited = fixture([], [], [source]);
      limited.recipeLimits[source.id] = rational(3, 2);
      limited.itemValues['copper_ming'].out = rate;
      const result = service.glpk(limited);
      expect(result.status).toBe('optimal');
      expect(result.error).toBeFalse();
      expect(result.recipes[source.id]).toEqual(rational.one);

      const overLimit = fixture([], [], [source]);
      overLimit.recipeLimits[source.id] = rational(3, 2);
      overLimit.itemValues['copper_ming'].out = rate.mul(rational(3, 2));
      expect(service.glpk(overLimit).error).toBeTrue();

      const ordinary = recipe('gas_copper_enr-gas_inert');
      const continuous = fixture([], [], [ordinary]);
      continuous.recipeLimits[ordinary.id] = rational(3, 2);
      continuous.itemValues['gas_copper_enr'].out = ordinary.output[
        'gas_copper_enr'
      ].mul(rational(3, 2));
      const continuousResult = service.glpk(continuous);
      expect(continuousResult.status).toBe('optimal');
      expect(continuousResult.error).toBeFalse();
      expect(continuousResult.recipes[ordinary.id]).toEqual(rational(3, 2));
    });

    it('maximizes a formation machine target subject to its integer input limit', () => {
      const source = recipe('formation_magic_ming_item_copper_ming_1');
      const target: RecipeObjective = {
        ...objective(source, 1),
        type: ObjectiveType.Maximize,
      };
      const state = fixture([target], []);
      // A position processes 1/10 nugget per second; the input limit permits 2.5.
      state.itemValues['copper_nugget'].lim = rational(1, 4);
      const result = service.glpk(state);
      expect(result.status).toBe('optimal');
      expect(result.error).toBeFalse();
      expect(state.recipeObjectives[0].value).toEqual(rational(2));
    });

    it('distinguishes an infeasible formation from an unbounded production goal', () => {
      const formation = recipe('formation_magic_ming_item_copper_ming_2');
      const growing: AdjustedRecipe = {
        ...recipe('gas_xiranite'),
        id: 'unbounded-product',
        in: {},
        out: { product: rational.one },
        output: {},
        produces: new Set(),
        flags: new Set(),
        time: rational.one,
        cost: rational.zero,
      };
      finalizeRecipe(growing);
      const stateFor = (furnaces: number): MatrixState => {
        const state = fixture(
          [objective(formation, 1)],
          [run(environmentSplitFurnace, 'gas_xiranite')],
          [growing],
        );
        state.itemValues['product'].max = rational.one;
        state.environmentOverrides = {
          [environmentSplitFurnace]: rational(furnaces),
        };
        return state;
      };

      const tooFew = service.glpk(stateFor(1));
      expect(tooFew.error).toBeTrue();
      expect(tooFew.status).toBe('no_feasible');

      const enough = service.glpk(stateFor(2));
      expect(enough.error).toBeTrue();
      expect(enough.status).toBe('unbounded');
    });

    it('uses whole formation positions with automatic and manually set furnaces', () => {
      const source = recipe('formation_magic_ming_item_copper_ming_1');
      const support = run(environmentSplitFurnace, 'gas_xiranite');
      for (const [manual, furnaces] of [
        [undefined, 1],
        [2, 2],
      ] as const) {
        const state = fixture([], [support], [source]);
        state.itemValues['copper_ming'].out = source.output['copper_ming'].div(
          rational(2),
        );
        if (manual != null)
          state.environmentOverrides = {
            [environmentSplitFurnace]: rational(manual),
          };
        const result = service.glpk(state);
        expect(result.status).withContext(`manual ${manual}`).toBe('optimal');
        expect(result.error).withContext(`manual ${manual}`).toBeFalse();
        expect(result.recipes[source.id])
          .withContext(`manual ${manual}`)
          .toEqual(rational.one);
        expect(result.recipes[environmentSplitFurnace] ?? rational.zero)
          .withContext(`manual ${manual}`)
          .toEqual(rational(furnaces));
        expect(result.surplus['copper_ming']).toEqual(
          source.output['copper_ming'].div(rational(2)),
        );
      }
    });

    it('keeps ordinary and fixed formation columns whole with a manual furnace', () => {
      const source = recipe('formation_magic_ming_item_copper_ming_1');
      const state = fixture(
        [objective(source, 1)],
        [run(environmentSplitFurnace, 'gas_xiranite')],
        [source],
      );
      state.environmentOverrides = { [environmentSplitFurnace]: rational(2) };
      state.itemValues['copper_ming'].out = source.output['copper_ming'].div(
        rational(2),
      );
      const result = service.glpk(state);
      expect(result.status).toBe('optimal');
      expect(result.error).toBeFalse();
      expect(result.recipes[source.id]).toEqual(rational.one);
      expect(result.recipes[environmentSplitFurnace]).toEqual(rational(2));
      expect(state.recipeObjectives[0].value).toEqual(rational.one);
    });

    it('uses compact formations around the 25-position boundary', () => {
      const source = recipe('formation_magic_ming_item_copper_ming_1');
      const other = recipe('formation_magic_ming_item_xiranite_ming_1');
      const runs = [run(environmentSplitFurnace, 'gas_xiranite')];
      const count = (
        first: number,
        second = 0,
        manual?: number,
      ): number => {
        const state = fixture(
          [objective(source, first), objective(other, second)],
          runs,
        );
        if (manual != null)
          state.environmentOverrides = { [environmentSplitFurnace]: rational(manual) };
        return solve(state)[environmentSplitFurnace] ?? 0;
      };
      expect(count(25)).toBe(1);
      expect(count(1)).toBe(1);
      expect(count(26)).toBe(1);
      expect(count(50)).toBe(1);
      expect(count(51)).toBe(2);
      expect(count(15, 10)).toBe(1);
      for (const positions of [25, 26]) {
        const state = fixture([objective(source, positions)], runs);
        state.environmentOverrides = {
          [environmentSplitFurnace]: rational.zero,
        };
        expect(service.glpk(state).error)
          .withContext(`positions ${positions}`)
          .toBeTrue();
      }
      expect(count(25, 0, 5)).toBe(5);
      expect(count(25, 0, 1.5)).toBe(1.5);
      expect(count(0, 0, 5)).toBe(0);
    });

    it('uses four projections for a second-level balance formation', () => {
      const source = recipe('formation_magic_heng_item_copper_enr_heng_2');
      const runs = [run(environmentSplitFurnace, 'gas_xiranite')];
      const single = solve(fixture([objective(source, 25)], runs));
      expect(single[environmentSplitFurnace]).toBe(4);
      const paired = solve(fixture([objective(source, 26)], runs));
      expect(paired[environmentSplitFurnace]).toBe(6);
    });

    it('shares split furnaces across compact rows and formations of different levels', () => {
      const fourth = recipe('formation_magic_ming_item_copper_ming_4');
      const first = recipe('formation_magic_ming_item_copper_ming_1');
      const second = recipe('formation_magic_ming_item_copper_ming_2');
      const runs = [run(environmentSplitFurnace, 'gas_xiranite')];
      const large = solve(fixture([objective(fourth, 51)], runs));
      expect(large[environmentSplitFurnace]).toBe(8);
      const mixed = solve(fixture([objective(first, 1), objective(second, 1)], runs));
      expect(mixed[environmentSplitFurnace]).toBe(2);
    });

    it('bounds paired projections without rounding every forge count to even', () => {
      const first = recipe('formation_magic_ming_item_copper_ming_1');
      const second = recipe('formation_magic_ming_item_copper_ming_2');
      const fourth = recipe('formation_magic_ming_item_copper_ming_4');
      const runs = [run(environmentSplitFurnace, 'gas_xiranite')];
      const even = solve(fixture([objective(second, 75), objective(fourth, 125)], runs));
      expect(even[environmentSplitFurnace]).toBe(14);
      const odd = solve(fixture([
        objective(first, 25), objective(second, 50), objective(fourth, 125),
      ], runs));
      expect(odd[environmentSplitFurnace]).toBe(13);
    });

    it('accounts for gas used by each split forge and restores automatic calculation', () => {
      const source = recipe('formation_magic_ming_item_copper_ming_4');
      const support = run(environmentSplitFurnace, 'gas_xiranite');
      const calculate = (manual?: number) => {
        const state = fixture([objective(source, 1)], [support]);
        if (manual != null)
          state.environmentOverrides = { [environmentSplitFurnace]: rational(manual) };
        const result = service.glpk(state);
        expect(result.status).toBe('optimal');
        expect(result.error).toBeFalse();
        return result;
      };

      const automatic = calculate();
      expect(automatic.recipes[environmentSplitFurnace]).toEqual(rational(4));
      expect(automatic.unproduceable['gas_xiranite'].mul(rational(60)))
        .toEqual(rational(24));
      const manual = calculate(5);
      expect(manual.recipes[environmentSplitFurnace]).toEqual(rational(5));
      expect(manual.unproduceable['gas_xiranite'].mul(rational(60)))
        .toEqual(rational(30));
      const restored = calculate();
      expect(restored.recipes[environmentSplitFurnace]).toEqual(rational(4));
      expect(restored.unproduceable['gas_xiranite'].mul(rational(60)))
        .toEqual(rational(24));
    });

    it('uses the manually set furnace count and only produces required formation positions', () => {
      const source = recipe('formation_magic_ming_item_copper_ming_4');
      const support = run(environmentSplitFurnace, 'gas_xiranite');
      const rate = source.output['copper_ming'];
      const stateFor = (demand: number, furnaceCount: number): MatrixState => {
        const state = fixture([], [support], [source]);
        state.itemValues['copper_ming'].out = rate.mul(rational(demand));
        state.environmentOverrides = {
          [environmentSplitFurnace]: rational(furnaceCount),
        };
        return state;
      };
      const exact = service.glpk(stateFor(24, 5));
      expect(exact.status).toBe('optimal');
      expect(exact.recipes[source.id]).toEqual(rational(24));
      expect(exact.recipes[environmentSplitFurnace]).toEqual(rational(5));
      expect(exact.unproduceable['gas_xiranite'].mul(rational(60)))
        .toEqual(rational(30));
      expect(exact.surplus['copper_ming'] ?? rational.zero)
        .toEqual(rational.zero);

      const fractional = service.glpk(stateFor(24.25, 4));
      expect(fractional.status).toBe('optimal');
      expect(fractional.recipes[source.id]).toEqual(rational(25));
      expect(fractional.surplus['copper_ming'])
        .toEqual(rate.mul(rational(3, 4)));

      const insufficient = service.glpk(stateFor(24, 3));
      expect(insufficient.error).toBeTrue();
      expect(insufficient.status).toBe('no_feasible');
    });

    it('balances partial areas of different formation tiers when other costs are equal', () => {
      const light = recipe('formation_magic_ming_item_copper_ming_1');
      const dark: AdjustedRecipe = {
        ...recipe('formation_magic_hui_item_copper_hui_2'),
        in: light.in,
        out: light.out,
        output: light.output,
        produces: light.produces,
      };
      const state = fixture(
        [objective(light, 1, 'fixed-light'), objective(dark, 1, 'fixed-dark')],
        [run(environmentSplitFurnace, 'gas_xiranite')],
        [light, dark],
      );
      state.itemValues['copper_ming'].out = light.output['copper_ming'].mul(
        rational(16),
      );

      const result = service.glpk(state);
      expect(result.status).toBe('optimal');
      expect(result.recipes[environmentSplitFurnace]).toEqual(rational(2));
      expect(result.recipes[light.id]).toEqual(rational(8));
      expect(result.recipes[dark.id]).toEqual(rational(8));
      expect(result.surplus['copper_ming'] ?? rational.zero).toEqual(rational.zero);
    });

    it('keeps near-equal tier costs distinct with a fixed forge count', () => {
      const costs = [10000001, 20000002, 30000002, 10000002, 20000001, 30000003];
      const sources = ['ming', 'hui'].flatMap((kind) =>
        [1, 2, 3].map((tier) => recipe(`formation_magic_${kind}_item_copper_${kind}_${tier}`)),
      );
      sources.forEach((source, i) => {
        source.cost = rational(costs[i], 10000000);
      });
      const state = fixture([], [run(environmentSplitFurnace, 'gas_xiranite')], sources);
      state.costs = { ...state.costs, unproduceable: rational.zero };
      state.itemValues['copper_ming'].out = rational(3, 50);
      state.itemValues['copper_hui'].out = rational(3, 50);
      state.environmentOverrides = { [environmentSplitFurnace]: rational(5) };
      const result = service.glpk(state);
      expect(result.status).toBe('optimal');
      expect(result.cost.toNumber()).toBeCloseTo(11.0000005, 8);
    });

    it('preserves small tier price differences under a shared array limit', () => {
      const costs = [10000001, 19999999, 30000001, 10000000, 20000001, 30000001];
      const sources = ['copper', 'xiranite'].flatMap((item) =>
        [1, 2, 3].map((tier) => recipe(`formation_magic_ming_item_${item}_ming_${tier}`)),
      );
      sources.forEach((source, i) => {
        source.cost = rational(costs[i], 10000000);
      });
      const state = fixture([], [run(environmentSplitFurnace, 'gas_xiranite')], sources);
      state.costs = { ...state.costs, unproduceable: rational.zero };
      state.itemValues['copper_ming'].out = rational(12, 50);
      state.itemValues['xiranite_ming'].out = rational(10, 50);
      state.objectives = [{
        id: 'shared',
        targetId: 'formation_magic_ming_1',
        unit: ObjectiveUnit.Machines,
        type: ObjectiveType.MachineLimit,
        value: rational(16),
      }];
      const result = service.glpk(state);
      expect(result.status).toBe('optimal');
      expect(result.cost.toNumber()).toBeCloseTo(23.9999994, 8);
    });

    it('keeps a zero-forge alternative and enforces corner gaps on mandatory arrays', () => {
      for (const [positions, expected] of [[0, 0], [26, 4], [200, 12]]) {
        const model = new Model({ sense: 'min' });
        const slots = model.addVar({ type: 'integer', lb: positions });
        const forge = model.addVar({ type: 'integer', lb: 0, ub: 12, obj: 1 });
        const layout = formationLayout(model, new Map([
          ['formation_magic_ming_3', { projections: 3, variables: [slots] }],
        ]), forge);
        layout.tightenPacking?.();
        expect(forge.ub).toBe(12);
        // Two third-tier areas need four forges. Eight can share a closed loop.
        expect(service.glpkSimplex(model, true, true)).toEqual(['ok', 'optimal']);
        expect(forge.valueMIP).toBe(expected);
      }
    });

    it('chooses the more balanced layout across equally priced integer routes', () => {
      const model = new Model({ sense: 'min' });
      const light = model.addVar({ lb: 0, type: 'integer' });
      const dark = model.addVar({ lb: 0, type: 'integer' });
      const route = model.addVar({ lb: 0, ub: 1, type: 'integer' });
      const initialLight = model.addVar({ lb: 1, ub: 1, type: 'integer' });
      const initialDark = model.addVar({ lb: 1, ub: 1, type: 'integer' });
      const forge = model.addVar({ lb: 2, ub: 2, type: 'integer' });
      // Route 0 gives partial areas of 1/17; route 1 gives 9/9.
      model.addConstr({ coeffs: [[light, 1], [route, -8]], lb: 0, ub: 0 });
      model.addConstr({ coeffs: [[dark, 1], [route, 8]], lb: 16, ub: 16 });
      const layout = formationLayout(model, new Map([
        ['formation_magic_ming_1', { projections: 1, variables: [initialLight, light] }],
        ['formation_magic_hui_2', { projections: 2, variables: [initialDark, dark] }],
      ]), forge);
      const result = optimizeFormation({
        model,
        layout,
        choices: layout.choices,
        outputs: { product: [[light, rational.one], [dark, rational.one]] },
        routes: [route],
        solve(limitTime) {
          const code = model.simplex({ msgLevel: 'off' });
          if (code !== 'ok' || model.status !== 'optimal')
            return [code, model.status];
          const mip = model.intopt({ msgLevel: 'off', tolInt: 1e-9, limitTime });
          return [mip, model.statusMIP];
        },
      });

      expect(result.returnCode).toBe('ok');
      expect(result.status).toBe('optimal');
      expect(result.formationPreferencesComplete).toBeTrue();
      const values = result.values ?? [];
      expect(values[route.id - 1]).toBe(1);
      expect(values[light.id - 1]).toBe(8);
      expect(values[dark.id - 1]).toBe(8);
      expect(values[forge.id - 1]).toBe(2);
    });

    it('rearranges mixed products across equally priced routes after geometry', () => {
      const model = new Model({ sense: 'min' });
      const route = model.addVar({ type: 'binary' });
      const positions = Array.from({ length: 4 }, () =>
        model.addVar({ type: 'integer', lb: 0 }),
      );
      const [a1, b1, a2, b2] = positions;
      const forge = model.addVar({ type: 'integer', lb: 2, ub: 2 });
      // Route 0 is 3/7 and 6/4; route 1 is 5/5 and 5/5.
      for (const [variable, base, change] of [
        [a1, 3, 2], [b1, 7, -2], [a2, 6, -1], [b2, 4, 1],
      ] as const)
        model.addConstr({ coeffs: [[variable, 1], [route, -change]], lb: base, ub: base });
      const layout = formationLayout(model, new Map([
        ['formation_magic_ming_1', {
          projections: 1, variables: [a1, b1],
          products: new Map([['a', [a1]], ['b', [b1]]]),
        }],
        ['formation_magic_ming_2', {
          projections: 2, variables: [a2, b2],
          products: new Map([['a', [a2]], ['b', [b2]]]),
        }],
      ]), forge);
      const five = layout.fivePreference!;
      let scoring = false;
      let initialPositions: number[] = [];
      layout.fivePreference = (values): [Variable, number][] => {
        initialPositions = positions.map((variable) => values[variable.id - 1]);
        scoring = true;
        return five(values);
      };
      const result = optimizeFormation({
        model,
        layout,
        choices: layout.choices,
        outputs: {
          a: [[a1, rational.one], [a2, rational(2)]],
          b: [[b1, rational.one], [b2, rational(2)]],
        },
        routes: [route],
        solve(limitTime) {
          // Both routes have identical geometry; seed route 0 before this stage.
          const oldBounds = [route.lb, route.ub] as const;
          if (!scoring) route.bounds = [0, 0];
          const answer = service.glpkSimplex(model, true, true, true, limitTime);
          if (!scoring) route.bounds = [...oldBounds];
          return answer;
        },
      });
      expect(initialPositions).toEqual([3, 7, 6, 4]);
      expect(result.status).toBe('optimal');
      expect(result.formationPreferencesComplete).toBeTrue();
      expect(positions.map((variable) => result.values![variable.id - 1]))
        .toEqual([5, 5, 5, 5]);
    });

    it('prioritizes the number of nonmultiples before their distance from five', () => {
      for (const [first, second] of [
        [[1, 1, 1], [2, 3, 5]],
        [[2, 3, 5], [1, 4, 5]],
        [[3, 7, 0], [10, 0, 0]],
      ]) {
        const model = new Model({ sense: 'min' });
        const route = model.addVar({ type: 'binary' });
        const positions = first.map(() => model.addVar({ type: 'integer', lb: 0 }));
        const forge = model.addVar({ type: 'integer', lb: 1, ub: 1 });
        positions.forEach((variable, i) => model.addConstr({
          coeffs: [[variable, 1], [route, first[i] - second[i]]],
          lb: first[i], ub: first[i],
        }));
        const layout = formationLayout(model, new Map([[
          'formation_magic_ming_1', {
            projections: 1,
            variables: positions,
            products: new Map(positions.map((variable, i) => [String(i), [variable]])),
          },
        ]]), forge);
        const values = model.vars.map(() => 0);
        values[forge.id - 1] = 1;
        positions.forEach((variable, i) => values[variable.id - 1] = first[i]);
        const preference = layout.fivePreference!(values);
        for (const [variable, weight] of preference) variable.obj = weight;
        expect(service.glpkSimplex(model, true, true, true)).toEqual(['ok', 'optimal']);
        expect(route.valueMIP).withContext(`${first.join('/')} vs ${second.join('/')}`)
          .toBe(1);
      }
    });

    it('skips scoring columns for single products in separate formation groups', () => {
      const model = new Model({ sense: 'min' });
      const [a1, b1, a2, b2] = Array.from({ length: 4 }, () =>
        model.addVar({ type: 'integer', lb: 0 }),
      );
      const forge = model.addVar({ type: 'integer', lb: 2, ub: 2 });
      const layout = formationLayout(model, new Map([
        ['formation_magic_ming_1', {
          projections: 1, variables: [a1, b1],
          products: new Map([['a', [a1]], ['b', [b1]]]),
        }],
        ['formation_magic_ming_2', {
          projections: 2, variables: [a2, b2],
          products: new Map([['a', [a2]], ['b', [b2]]]),
        }],
      ]), forge);
      const values = model.vars.map(() => 0);
      values[a1.id - 1] = 3;
      values[b2.id - 1] = 4;
      values[forge.id - 1] = 2;
      const columns = model.vars.length;
      expect(layout.fivePreference!(values)).toEqual([]);
      expect(model.vars.length).toBe(columns);
    });

    it('counts real tier and recipe objective positions by net product', () => {
      const copper1 = recipe('formation_magic_ming_item_copper_ming_1');
      const copper2 = recipe('formation_magic_ming_item_copper_ming_2');
      const xiranite1 = recipe('formation_magic_ming_item_xiranite_ming_1');
      const xiranite2 = recipe('formation_magic_ming_item_xiranite_ming_2');
      for (const [copperAmount, xiraniteAmount, expected] of [
        [15, 15, [5, 5, 5, 5]],
        [14, 16, [4, 6, 5, 5]],
      ] as const) {
        const state = fixture(
          [objective(copper1, 1, 'fixed-copper')],
          [run(environmentSplitFurnace, 'gas_xiranite')],
          [copper1, copper2, xiranite1, xiranite2],
        );
        state.requireMachinesOutput = false;
        state.objectives = ['formation_magic_ming_1', 'formation_magic_ming_2']
          .map((targetId) => ({
            id: `limit-${targetId}`,
            targetId,
            unit: ObjectiveUnit.Machines,
            type: ObjectiveType.MachineLimit,
            value: rational(10),
          }));
        state.itemValues['copper_ming'].out = copper1.output['copper_ming']
          .mul(rational(copperAmount));
        state.itemValues['xiranite_ming'].out = xiranite1.output['xiranite_ming']
          .mul(rational(xiraniteAmount));
        const result = service.glpk(state);
        expect(result.status).withContext(`amounts ${String(copperAmount)}/${String(xiraniteAmount)}`)
          .toBe('optimal');
        expect([
          (result.recipes[copper1.id] ?? rational.zero).add(state.recipeObjectives[0].value).toNumber(),
          (result.recipes[xiranite1.id] ?? rational.zero).toNumber(),
          (result.recipes[copper2.id] ?? rational.zero).toNumber(),
          (result.recipes[xiranite2.id] ?? rational.zero).toNumber(),
        ]).toEqual(expected);
      }
    });

    it('does not open extra automatic forges merely to consume surplus gas', () => {
      const source = recipe('formation_magic_ming_item_copper_ming_1');
      const gas: AdjustedRecipe = {
        ...source,
        ...parseRecipe({
          id: 'gas-byproduct',
          name: 'gas-byproduct',
          category: 'machine',
          row: 0,
          producers: [],
          time: 60,
          in: {},
          out: { gas_xiranite: 60 },
        }),
        produces: new Set(),
        output: {},
        cost: rational.one,
      };
      finalizeRecipe(gas);
      const runs = [run(environmentSplitFurnace, 'gas_xiranite')];
      const state = fixture([objective(source, 1), objective(gas, 1)], runs);
      state.requireMachinesOutput = false;
      state.costs = { ...state.costs, surplus: rational(1000) };
      expect(solve(state)[environmentSplitFurnace]).toBe(1);
    });

    it('includes environment devices needed by a device fuel supply chain', () => {
      const formation = recipe('formation_magic_ming_item_xiranite_ming_1');
      const furnaceProduct = recipe('xiranite_powder-carbon_mtl');
      const inertGas = recipe('gas_inert');
      const xiraniteGas = recipe('gas_xiranite');
      const support = [
        run(inertRun, 'gas_inert'),
        run(environmentSplitFurnace, 'gas_xiranite'),
      ];
      const available = [furnaceProduct, inertGas, xiraniteGas];
      const all = [...available, ...support, formation];
      const itemIds = [
        ...new Set(
          all.flatMap((entry) => [
            ...Object.keys(entry.in),
            ...Object.keys(entry.out),
          ]),
        ),
      ];
      const adjustedRecipe = Object.fromEntries(
        all.map((entry) => [entry.id, entry]),
      );
      const data = {
        ...Mocks.adjustedDataset,
        modId: 'aef',
        itemIds,
        adjustedRecipe,
        itemAvailableRecipeIds: Object.fromEntries(
          itemIds.map((id) => [
            id,
            available
              .filter((entry) => entry.produces.has(id))
              .map((entry) => entry.id),
          ]),
        ),
        itemAvailableIoRecipeIds: Object.fromEntries(
          itemIds.map((id) => [
            id,
            available
              .filter((entry) => entry.output[id])
              .map((entry) => entry.id),
          ]),
        ),
      };
      const settings = {
        ...Mocks.settingsStateInitial,
        modId: 'aef',
        excludedItemIds: new Set<string>(),
      };
      const state = service.getState(
        [objective(formation, 10)],
        settings,
        data,
      );
      expect(new Set(state.environmentRunIds)).toEqual(
        new Set([inertRun, environmentSplitFurnace]),
      );
      expect(state.recipes[furnaceProduct.id]).toBeDefined();
      expect(state.recipes[inertGas.id]).toBeDefined();
      expect(state.recipes[xiraniteGas.id]).toBeDefined();
      const result = solve(state);
      expect(result[environmentSplitFurnace]).toBe(1);
      expect(result[inertRun]).toBe(1);
      expect(result[inertGas.id]).toBeGreaterThan(0);
      expect(result[xiraniteGas.id]).toBeGreaterThan(0);
    });
  });

  describe('getState', () => {
    it('should build full state object', () => {
      spyOn(service, 'parseItemRecursively');
      const objectives = [
        ...Mocks.objectives,
        Mocks.objectives[3],
        Mocks.objectives[7],
      ];
      const result = service.getState(
        objectives,
        Mocks.settingsStateInitial,
        Mocks.adjustedDataset,
      );
      expect(result).toEqual({
        objectives,
        recipeObjectives: [Mocks.objectives[4], Mocks.objectives[6]] as any[],
        steps: [],
        recipes: {},
        itemValues: {
          [ItemId.AdvancedCircuit]: { out: rational.one },
          [ItemId.IronPlate]: { out: rational.zero, in: rational.one },
          [ItemId.PlasticBar]: { out: rational.zero, max: rational.one },
          [ItemId.PiercingRoundsMagazine]: { out: rational.zero },
          [ItemId.FirearmMagazine]: { out: rational.zero },
          [ItemId.SteelPlate]: { out: rational.zero },
          [ItemId.CopperPlate]: {
            out: rational.zero,
            in: rational(141n, 40n),
          },
          [ItemId.PetroleumGas]: { out: rational.zero, lim: rational(100n) },
        },
        recipeLimits: { [RecipeId.IronPlate]: rational(10n) },
        unproduceableIds: new Set([
          ItemId.AdvancedCircuit,
          ItemId.IronPlate,
          ItemId.PlasticBar,
          ItemId.PetroleumGas,
          ItemId.PiercingRoundsMagazine,
          ItemId.FirearmMagazine,
          ItemId.SteelPlate,
          ItemId.CopperPlate,
        ]),
        excludedIds: new Set(),
        itemIds: Mocks.adjustedDataset.itemIds,
        data: Mocks.adjustedDataset,
        maximizeType: MaximizeType.Ratio,
        requireMachinesOutput: false,
        costs: Mocks.costs,
        hasSurplusCost: true,
      });
    });
  });

  describe('recipeMatches', () => {
    it('should find matching recipes for an item', () => {
      const state = getState();
      const recipe = Mocks.adjustedDataset.adjustedRecipe[RecipeId.CopperOre];
      const result = service.recipeMatches(ItemId.CopperOre, state);
      expect(state.recipes).toEqual({
        [RecipeId.CopperOre]: recipe,
      });
      expect(result).toEqual([recipe]);
    });

    it('should include all input/output recipes if surplus cost > 0', () => {
      const state = getState();
      state.hasSurplusCost = true;
      const recipe = Mocks.adjustedDataset.adjustedRecipe[RecipeId.CopperOre];
      const recipe2 =
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.CopperPlate];
      const result = service.recipeMatches(ItemId.CopperOre, state);
      expect(state.recipes).toEqual({
        [RecipeId.CopperOre]: recipe,
        [RecipeId.CopperPlate]: recipe2,
      });
      expect(result).toEqual([recipe2, recipe]);
    });
  });

  describe('itemMatches', () => {
    it('should find matching items for a recipe', () => {
      const state = getState();
      const recipe = Mocks.adjustedDataset.adjustedRecipe[RecipeId.CopperCable];
      const result = service.itemMatches(recipe, state);
      expect(state.itemValues[ItemId.CopperPlate].out).toEqual(rational.zero);
      expect(state.recipes).toEqual({});
      expect(result).toEqual([ItemId.CopperPlate]);
    });

    it('should include recipe output items if surplus cost > 0', () => {
      const state = getState();
      state.hasSurplusCost = true;
      const recipe = Mocks.adjustedDataset.adjustedRecipe[RecipeId.CopperCable];
      const result = service.itemMatches(recipe, state);
      expect(state.itemValues[ItemId.CopperPlate].out).toEqual(rational.zero);
      expect(state.recipes).toEqual({});
      expect(result).toEqual([ItemId.CopperPlate, ItemId.CopperCable]);
    });
  });

  describe('parseRecipeRecursively', () => {
    it('should parse recipe inputs recursively', () => {
      spyOn(service, 'itemMatches').and.returnValue([ItemId.CopperPlate]);
      spyOn(service, 'parseItemRecursively');
      const recipe = Mocks.adjustedDataset.adjustedRecipe[RecipeId.CopperCable];
      const state = getState();
      service.parseRecipeRecursively(recipe, state);
      expect(service.itemMatches).toHaveBeenCalledWith(recipe, state);
      expect(service.parseItemRecursively).toHaveBeenCalledWith(
        ItemId.CopperPlate,
        state,
      );
    });
  });

  describe('parseItemRecursively', () => {
    it('should parse a simple recipe', () => {
      spyOn(service, 'parseRecipeRecursively');
      const state = getState();
      service.parseItemRecursively(ItemId.CopperCable, state);
      expect(service.parseRecipeRecursively).toHaveBeenCalledWith(
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.CopperCable],
        state,
      );
    });

    it('should get complex recipe matches and parse them', () => {
      const recipe =
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.AdvancedOilProcessing];
      spyOn(service, 'recipeMatches').and.returnValue([recipe]);
      spyOn(service, 'parseRecipeRecursively');
      const state = getState();
      service.parseItemRecursively(ItemId.PetroleumGas, state);
      expect(service.recipeMatches).toHaveBeenCalledWith(
        ItemId.PetroleumGas,
        state,
      );
      expect(service.parseRecipeRecursively).toHaveBeenCalledWith(
        recipe,
        state,
      );
    });
  });

  describe('addSurplusVariables', () => {
    it('should add other items that only appear as recipe outputs', () => {
      const state = getState();
      state.recipes[RecipeId.Coal] =
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.Coal];
      service.addSurplusVariables(state);
      expect(state.itemValues[ItemId.Coal].out).toEqual(rational.zero);
    });
  });

  describe('parseUnproduceable', () => {
    it('should parse unproduceable items', () => {
      const state = getState();
      state.itemValues[ItemId.Wood] = { out: rational.one };
      state.itemValues[ItemId.Coal] = { out: rational.one };
      state.recipes = {
        [RecipeId.Coal]: Mocks.adjustedDataset.adjustedRecipe[RecipeId.Coal],
      };
      service.parseUnproduceable(state);
      expect(state.unproduceableIds).toEqual(new Set([ItemId.Wood]));
    });
  });

  describe('getSolution', () => {
    it('should parse the solution found by simplex', () => {
      spyOn(service, 'glpk').and.returnValue({} as any);
      const state = getState();
      const result = service.getSolution(state);
      expect(result.resultType).toEqual(SimplexResultType.Solved);
    });

    it('should handle glpk failure', () => {
      spyOn(service, 'glpk').and.returnValue({ error: true } as any);
      const state = getState();
      const result = service.getSolution(state);
      expect(result.resultType).toEqual(SimplexResultType.Failed);
    });
  });

  describe('itemCost', () => {
    it('should adjust cost of fluids', () => {
      const state = getState();
      const result = service.itemCost(
        ItemId.PetroleumGas,
        'unproduceable',
        state,
      );
      expect(result).toEqual(
        state.costs.unproduceable.div(rational(10n)).toNumber(),
      );
    });
  });

  describe('glpk', () => {
    it('should find a solution using glpk', () => {
      const state = getState();
      // Coal = excluded input, Wood = normal input
      state.itemIds = state.itemIds.filter((i) => i !== ItemId.Coal);
      state.unproduceableIds = new Set([
        ItemId.Wood,
        ItemId.Coal,
        ItemId.IronOre,
      ]);
      state.excludedIds = new Set([ItemId.CopperOre]);
      state.recipes[RecipeId.CopperPlate] =
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.CopperPlate];
      state.recipes[RecipeId.CopperPlate].cost = undefined;
      state.recipes[RecipeId.IronPlate] =
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.IronPlate];
      state.itemValues[ItemId.Wood] = {
        out: rational.one,
      };
      state.itemValues[ItemId.Coal] = { out: rational.one };
      state.itemValues[ItemId.IronPlate] = {
        out: rational.zero,
        max: rational.one,
      };
      state.itemValues[ItemId.IronOre] = {
        out: rational.zero,
        in: rational.one,
        lim: rational(10n),
      };
      state.itemValues[ItemId.CopperCable] = { out: rational.zero };
      state.itemValues[ItemId.CopperPlate] = { out: rational.zero };
      state.itemValues[ItemId.CopperOre] = { out: rational.zero };
      state.recipeLimits[RecipeId.CopperPlate] = rational(10n);
      state.recipeObjectives = [
        {
          id: '0',
          targetId: RecipeId.IronPlate,
          value: rational.one,
          unit: ObjectiveUnit.Machines,
          type: ObjectiveType.Output,
          recipe: Mocks.adjustedDataset.adjustedRecipe[RecipeId.IronPlate],
        },
        {
          id: '1',
          targetId: RecipeId.CopperCable,
          value: rational.one,
          unit: ObjectiveUnit.Machines,
          type: ObjectiveType.Maximize,
          recipe: Mocks.adjustedDataset.adjustedRecipe[RecipeId.CopperCable],
        },
      ];
      const result = service.glpk(state);
      expect(result.returnCode).toEqual('ok');
      expect(result.status).toEqual('optimal');
    });

    it('should find a solution using glpk maximizing by ratio', () => {
      const state = getState();
      state.maximizeType = MaximizeType.Ratio;
      state.requireMachinesOutput = false;
      // Coal = excluded input, Wood = normal input
      state.itemIds = state.itemIds.filter((i) => i !== ItemId.Coal);
      state.unproduceableIds = new Set([
        ItemId.Wood,
        ItemId.Coal,
        ItemId.IronOre,
      ]);
      state.excludedIds = new Set([ItemId.CopperOre]);
      state.recipes[RecipeId.CopperPlate] =
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.CopperPlate];
      state.recipes[RecipeId.IronPlate] =
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.IronPlate];
      state.itemValues[ItemId.Wood] = {
        out: rational.one,
      };
      state.itemValues[ItemId.Coal] = { out: rational.one };
      state.itemValues[ItemId.IronPlate] = {
        out: rational.zero,
        max: rational.one,
      };
      state.itemValues[ItemId.IronOre] = {
        out: rational.zero,
        in: rational.one,
        lim: rational(10n),
      };
      state.itemValues[ItemId.CopperCable] = { out: rational.zero };
      state.itemValues[ItemId.CopperPlate] = { out: rational.zero };
      state.itemValues[ItemId.CopperOre] = { out: rational.zero };
      state.recipeLimits[RecipeId.CopperPlate] = rational(10n);
      state.recipeObjectives = [
        {
          id: '0',
          targetId: RecipeId.IronPlate,
          value: rational.one,
          unit: ObjectiveUnit.Machines,
          type: ObjectiveType.Output,
          recipe: Mocks.adjustedDataset.adjustedRecipe[RecipeId.IronPlate],
        },
        {
          id: '1',
          targetId: RecipeId.CopperCable,
          value: rational.one,
          unit: ObjectiveUnit.Machines,
          type: ObjectiveType.Maximize,
          recipe: Mocks.adjustedDataset.adjustedRecipe[RecipeId.CopperCable],
        },
      ];
      const result = service.glpk(state);
      expect(result.returnCode).toEqual('ok');
      expect(result.status).toEqual('optimal');
    });

    it('should handle glpk failure', () => {
      spyOn(service, 'glpkSimplex').and.returnValue(['failure', 'infeasible']);
      const state = getState();
      const result = service.glpk(state);
      expect(result.returnCode).toEqual('failure');
    });
  });

  describe('updateSteps', () => {
    it('should walk through and update steps based on simplex result', () => {
      spyOn(service, 'addItemStep');
      spyOn(service, 'assignRecipes');
      spyOn(service, 'addRecipeStep');
      const state = getState();
      state.itemValues[ItemId.Coal] = { out: rational.zero };
      state.itemValues[ItemId.IronOre] = { out: rational.zero };
      state.recipes[RecipeId.Coal] =
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.Coal];
      state.recipes[ItemId.Wood] = { id: null } as any;
      state.recipes[RecipeId.IronOre] =
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.IronOre];
      state.recipeObjectives = [Mocks.objectives[4] as any];
      const solution: any = {
        surplus: { [ItemId.IronOre]: rational.one },
        inputs: { [ItemId.Wood]: rational.one },
        recipes: { [RecipeId.IronOre]: rational(2n) },
      };
      state.steps = [
        { id: '0' },
        { id: '1', output: rational.one },
        { id: '2' },
        { id: '3', output: rational.one },
      ];
      service.updateSteps(solution, state);
      expect(service.addItemStep).toHaveBeenCalledTimes(2);
      expect(service.assignRecipes).toHaveBeenCalledTimes(1);
      expect(service.addRecipeStep).toHaveBeenCalledTimes(2);
    });
  });

  describe('addItemStep', () => {
    it('should add a new step', () => {
      const solution: any = {
        surplus: {},
        unproduceable: {},
        excluded: {},
        recipes: {
          [RecipeId.Coal]: rational(2n),
          [RecipeId.PlasticBar]: rational.one,
        },
      };
      const state = getState();
      state.itemValues[ItemId.Coal] = { out: rational(3n) };
      state.recipes[RecipeId.Coal] =
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.Coal];
      state.recipes[RecipeId.PlasticBar] =
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.PlasticBar];
      state.recipeObjectives = [Mocks.objectives[4] as any];
      service.addItemStep(ItemId.Coal, solution, state);
      expect(state.steps).toEqual([
        {
          id: '0',
          itemId: ItemId.Coal,
          items: rational(1183n, 200n),
          output: rational(3n),
          parents: { '': rational(3n) },
        },
      ]);
    });

    it('should include recipe objective output a new step', () => {
      const solution: any = {
        surplus: {},
        unproduceable: { [ItemId.PiercingRoundsMagazine]: rational.one },
        excluded: { [ItemId.PiercingRoundsMagazine]: rational.one },
        recipes: {},
      };
      const state = getState();
      state.itemValues[ItemId.PiercingRoundsMagazine] = { out: rational.zero };
      state.recipeObjectives = [Mocks.objectives[4] as any];
      service.addItemStep(ItemId.PiercingRoundsMagazine, solution, state);
      expect(state.steps).toEqual([
        {
          id: '0',
          itemId: ItemId.PiercingRoundsMagazine,
          items: rational(59n, 12n),
        },
      ]);
    });

    it('should assign a surplus value', () => {
      const solution: any = {
        surplus: { [ItemId.Coal]: rational(3n) },
        unproduceable: {},
        excluded: {},
        recipes: { [RecipeId.Coal]: rational(4n) },
      };
      const state = getState();
      state.itemValues[ItemId.Coal] = { out: rational.zero };
      state.recipes[RecipeId.Coal] =
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.Coal];
      service.addItemStep(ItemId.Coal, solution, state);
      expect(state.steps).toEqual([
        {
          id: '0',
          itemId: ItemId.Coal,
          items: rational(1183n, 100n),
          surplus: rational(3n),
        },
      ]);
    });

    it('should avoid floating point errors in surpluses', () => {
      const solution: any = {
        surplus: {
          [ItemId.Coal]: rational(1183000000001n, 100000000000n),
        },
        unproduceable: {},
        excluded: {},
        recipes: { [RecipeId.Coal]: rational(4n) },
      };
      const state = getState();
      state.itemValues[ItemId.Coal] = { out: rational.zero };
      state.recipes[RecipeId.Coal] =
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.Coal];
      service.addItemStep(ItemId.Coal, solution, state);
      expect(state.steps).toEqual([
        {
          id: '0',
          itemId: ItemId.Coal,
          items: rational(1183n, 100n),
          surplus: rational(1183n, 100n),
        },
      ]);
    });

    it('should include input values', () => {
      const solution: any = {
        surplus: {},
        unproduceable: {},
        excluded: {},
        recipes: {},
      };
      const state = getState();
      state.itemValues[ItemId.Coal] = { out: rational.zero, in: rational.one };
      service.addItemStep(ItemId.Coal, solution, state);
      expect(state.steps).toEqual([
        {
          id: '0',
          itemId: ItemId.Coal,
          items: rational.one,
        },
      ]);
    });
  });

  describe('assignRecipes', () => {
    it('should assign recipes to appropriate steps', () => {
      const solution: any = {
        surplus: {},
        unproduceable: {},
        excluded: {},
        recipes: {
          [RecipeId.CopperCable]: rational.one,
          [RecipeId.AdvancedOilProcessing]: rational.one,
          [RecipeId.BasicOilProcessing]: rational.one,
        },
      };
      const state = getState();
      state.steps = [
        {
          id: '0',
          itemId: ItemId.CopperCable,
          items: rational.zero,
        },
        {
          id: '1',
          itemId: ItemId.HeavyOil,
          items: rational.zero,
        },
        {
          id: '2',
          itemId: ItemId.PetroleumGas,
          items: rational.zero,
        },
        {
          id: '3',
          itemId: ItemId.LightOil,
          items: rational.zero,
        },
      ];
      state.recipes[RecipeId.CopperCable] =
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.CopperCable];
      state.recipes[RecipeId.AdvancedOilProcessing] =
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.AdvancedOilProcessing];
      state.recipes[RecipeId.BasicOilProcessing] =
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.BasicOilProcessing];
      state.recipeObjectives = [Mocks.objectives[4] as any];
      service.assignRecipes(solution, state);
      expect(state.steps).toEqual([
        {
          id: '0',
          itemId: ItemId.CopperCable,
          recipeId: RecipeId.CopperCable,
          items: rational.zero,
        },
        {
          id: '1',
          itemId: ItemId.HeavyOil,
          recipeId: RecipeId.AdvancedOilProcessing,
          items: rational.zero,
        },
        {
          id: '2',
          itemId: ItemId.PetroleumGas,
          recipeId: RecipeId.BasicOilProcessing,
          items: rational.zero,
        },
        {
          id: '3',
          itemId: ItemId.LightOil,
          items: rational.zero,
        },
      ]);
    });
  });

  describe('addRecipeStep', () => {
    it('should update an existing step', () => {
      spyOn(service.rateSvc, 'adjustPowerPollution');
      const state = getState();
      state.steps = [
        {
          id: 'id',
          itemId: ItemId.Coal,
          items: rational.one,
        },
      ];
      const solution: any = {
        surplus: {},
        inputs: {},
        recipes: { [RecipeId.Coal]: rational.one },
      };
      service.addRecipeStep(
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.Coal],
        solution,
        state,
      );
      expect(service.rateSvc.adjustPowerPollution).toHaveBeenCalled();
      expect(state.steps).toEqual([
        {
          id: 'id',
          itemId: ItemId.Coal,
          recipeId: RecipeId.Coal,
          items: rational.one,
          machines: rational.one,
          recipe: Mocks.adjustedDataset.adjustedRecipe[RecipeId.Coal],
        },
      ]);
    });

    it('should add a new step', () => {
      spyOn(service.rateSvc, 'adjustPowerPollution');
      const state = getState();
      const solution: any = {
        surplus: {},
        inputs: {},
        recipes: { [RecipeId.Coal]: rational.one },
      };
      service.addRecipeStep(
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.Coal],
        solution,
        state,
      );
      expect(service.rateSvc.adjustPowerPollution).toHaveBeenCalled();
      expect(state.steps).toEqual([
        {
          id: '0',
          recipeId: RecipeId.Coal,
          machines: rational.one,
          recipe: Mocks.adjustedDataset.adjustedRecipe[RecipeId.Coal],
        },
      ]);
    });

    it('should add a recipe objective step', () => {
      spyOn(service.rateSvc, 'adjustPowerPollution');
      const state = getState();
      const solution: any = {
        surplus: {},
        inputs: {},
        recipes: { [RecipeId.Coal]: rational.one },
      };
      service.addRecipeStep(
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.Coal],
        solution,
        state,
        Mocks.objectives[4] as any,
      );
      expect(service.rateSvc.adjustPowerPollution).toHaveBeenCalled();
      expect(state.steps).toEqual([
        {
          id: '0',
          recipeId: RecipeId.Coal,
          machines: rational.one,
          recipe: Mocks.adjustedDataset.adjustedRecipe[RecipeId.Coal],
          recipeObjectiveId: Mocks.objectives[4].id,
        },
      ]);
    });

    it('should place a new step next to related steps', () => {
      spyOn(service.rateSvc, 'adjustPowerPollution');
      const state = getState();
      state.steps = [
        {
          id: '0',
          itemId: ItemId.PetroleumGas,
          recipeId: RecipeId.BasicOilProcessing,
          items: rational.zero,
        },
        {
          id: '1',
          itemId: ItemId.Wood,
          items: rational.zero,
        },
      ];
      const solution: any = {
        surplus: {},
        inputs: {},
        recipes: { [RecipeId.AdvancedOilProcessing]: rational.one },
      };
      service.addRecipeStep(
        Mocks.adjustedDataset.adjustedRecipe[RecipeId.AdvancedOilProcessing],
        solution,
        state,
      );
      expect(service.rateSvc.adjustPowerPollution).toHaveBeenCalled();
      expect(state.steps).toEqual([
        {
          id: '0',
          itemId: ItemId.PetroleumGas,
          recipeId: RecipeId.BasicOilProcessing,
          items: rational.zero,
        },
        {
          id: '2',
          recipeId: RecipeId.AdvancedOilProcessing,
          machines: rational.one,
          recipe:
            Mocks.adjustedDataset.adjustedRecipe[
              RecipeId.AdvancedOilProcessing
            ],
        },
        { id: '1', itemId: ItemId.Wood, items: rational.zero },
      ]);
    });
  });
});
