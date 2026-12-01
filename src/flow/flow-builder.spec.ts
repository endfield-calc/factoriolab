import { TestBed } from '@angular/core/testing';

import { rational } from '~/rational/rational';
import { Step } from '~/solver/step';
import { initialColumnsState } from '~/state/preferences/columns-state';
import { initialFlowSettings } from '~/state/preferences/flow-settings';
import { LinkValue } from '~/state/preferences/link-value';
import {
  initialPreferencesState,
  PreferencesState,
} from '~/state/preferences/preferences-state';
import { AdjustedDataset } from '~/state/settings/dataset';
import { ItemId } from '~/tests/item-id';
import { Mocks } from '~/tests/mocks/mocks';
import { mockUncommonQualityJson } from '~/tests/mocks/quality';
import { RecipeId } from '~/tests/recipe-id';
import { TestModule } from '~/tests/test-module';
import { spread } from '~/utils/object';

import { FlowBuilder, MIN_LINK_VALUE } from './flow-builder';

describe('FlowService', () => {
  let service: FlowBuilder;
  let mocks: Mocks;
  const fullStep: Step = {
    id: '0',
    items: rational(2n),
    belts: rational(3n),
    wagons: rational(4n),
    machines: rational(5n),
  };
  const emptyStep: Step = { id: '0' };

  beforeEach(() => {
    TestBed.configureTestingModule({ imports: [TestModule] });
    service = TestBed.inject(FlowBuilder);
    mocks = TestBed.inject(Mocks);
  });

  it('should be created', () => {
    expect(service).toBeTruthy();
  });

  describe('flowData', () => {
    it('should return null if no steps', () => {
      expect(service.flowData()).toBeNull();
    });

    it('should call to build the graph', () => {
      spyOn<any>(service, 'buildGraph');
      spyOn(service['objectivesStore'], 'steps').and.returnValue(mocks.steps());
      expect(service.flowData()).toBeUndefined();
      expect(service.buildGraph).toHaveBeenCalled();
    });
  });

  describe('recipeNodeId', () => {
    it('uses native recipe keys for ordinary steps and a separate key for a resource source', () => {
      expect(service['recipeNodeId']('recipe')).toEqual('r|recipe');
      expect(service['recipeNodeId']('recipe', 'obj')).toEqual('m|recipe');
      expect(service['recipeNodeId']('recipe', 'ef:resource:iron_ore')).toBe(
        'm|ef:resource:iron_ore',
      );
    });
  });

  describe('buildGraph', () => {
    function sharedIntermediate(): {
      data: AdjustedDataset;
      steps: Step[];
      preferences: PreferencesState;
    } {
      const data = mocks.getAdjustedDataset();
      const icon = {
        id: 'test',
        color: '#123456',
        file: 'test.webp',
        image: '',
        position: '',
        viewBox: '0 0 64 64',
        x: 0,
        y: 0,
      };
      for (const id of [
        'raw',
        'water-input',
        'mid',
        'final-a',
        'final-b',
        'bonus',
        'basic-machine',
        'manufacturing-machine',
      ]) {
        data.itemRecord[id] = { id, name: id, row: 0, stack: rational.one };
        data.iconRecord.item[id] = { ...icon, id };
      }
      for (const id of ['basic', 'a', 'b']) {
        data.recipeRecord[id] = {
          id,
          name: id,
          row: 0,
          time: rational.one,
          in: {},
          out: {},
          flags: new Set(),
        };
        data.iconRecord.recipe[id] = { ...icon, id };
      }
      data.machineRecord['basic-machine'] = {
        endfieldWikiGroup: 'wiki_group_building_basic',
      };
      data.machineRecord['manufacturing-machine'] = {
        endfieldWikiGroup: 'wiki_group_building_assemble',
      };
      const steps: Step[] = [
        {
          id: 'raw',
          itemId: 'raw',
          items: rational(100n),
          parents: { basic: rational(3n, 4n), a: rational(1n, 4n) },
        },
        {
          id: 'basic',
          recipeId: 'basic',
          machines: rational.one,
          recipeSettings: { machineId: 'basic-machine' },
          outputs: { mid: rational.one },
        },
        {
          id: 'mid',
          itemId: 'mid',
          items: rational(20n),
          parents: { a: rational(2n, 5n), b: rational(3n, 5n) },
        },
        {
          id: 'a',
          recipeId: 'a',
          machines: rational.one,
          recipeSettings: { machineId: 'manufacturing-machine' },
          outputs: { 'final-a': rational.one },
        },
        {
          id: 'b',
          recipeId: 'b',
          machines: rational.one,
          recipeSettings: { machineId: 'manufacturing-machine' },
          outputs: { 'final-b': rational.one },
        },
        {
          id: 'final-a',
          itemId: 'final-a',
          items: rational.one,
          output: rational.one,
        },
        {
          id: 'final-b',
          itemId: 'final-b',
          items: rational.one,
          output: rational.one,
        },
      ];
      const preferences = {
        ...mocks.preferencesStore.state(),
        flowSettings: { ...initialFlowSettings, simplify: true },
      };
      return { data, steps, preferences };
    }

    it('folds a shared intermediate with the correct rendered quantities', () => {
      const { data, steps, preferences } = sharedIntermediate();
      const graph = service.buildGraph(
        steps,
        '/m',
        mocks.settingsStore.settings(),
        preferences,
        data,
      );
      expect(graph.nodes.map((node) => node.id)).toContain('i|raw');
      expect(graph.nodes.map((node) => node.id)).toContain('r|a');
      expect(graph.nodes.map((node) => node.id)).toContain('r|b');
      expect(graph.nodes.map((node) => node.id)).toContain('o|final-a');
      expect(graph.nodes.map((node) => node.id)).toContain('o|final-b');
      expect(graph.nodes.map((node) => node.id)).not.toContain('r|basic');
      expect(
        graph.links.find(
          (edge) => edge.source === 'i|raw' && edge.target === 'r|a',
        ),
      ).toEqual(jasmine.objectContaining({ text: '55/m', value: 55 }));
      expect(
        graph.links.find(
          (edge) => edge.source === 'i|raw' && edge.target === 'r|b',
        ),
      ).toEqual(jasmine.objectContaining({ text: '45/m', value: 45 }));
    });

    it('uses the same exact split for percent labels and link widths', () => {
      const { data, steps, preferences } = sharedIntermediate();
      const graph = service.buildGraph(
        steps,
        '/m',
        mocks.settingsStore.settings(),
        {
          ...preferences,
          flowSettings: {
            ...preferences.flowSettings,
            linkText: LinkValue.Percent,
            linkSize: LinkValue.Percent,
          },
        },
        data,
      );
      expect(
        graph.links.find(
          (edge) => edge.source === 'i|raw' && edge.target === 'r|a',
        ),
      ).toEqual(jasmine.objectContaining({ text: '55%', value: 0.55 }));
      expect(
        graph.links.find(
          (edge) => edge.source === 'i|raw' && edge.target === 'r|b',
        ),
      ).toEqual(jasmine.objectContaining({ text: '45%', value: 0.45 }));
    });

    it('folds the final non-manufacturing process while keeping inputs and final rate', () => {
      const { data, steps, preferences } = sharedIntermediate();
      steps.find((step) => step.id === 'a')!.recipeSettings = {
        machineId: 'basic-machine',
      };
      steps.unshift({
        id: 'water-input',
        itemId: 'water-input',
        items: rational(10n),
        parents: { a: rational.one },
      });
      const graph = service.buildGraph(
        steps,
        '/m',
        mocks.settingsStore.settings(),
        preferences,
        data,
      );
      expect(graph.nodes.map((node) => node.id)).not.toContain('r|a');
      expect(graph.nodes.find((node) => node.id === 'o|final-a')).toEqual(
        jasmine.objectContaining({
          text: '1/m',
          simplifiedRecipeNames: ['basic', 'a'],
        }),
      );
      expect(
        graph.links.find(
          (edge) => edge.source === 'i|raw' && edge.target === 'o|final-a',
        ),
      ).toEqual(jasmine.objectContaining({ text: '55/m', value: 55 }));
      expect(
        graph.links.find(
          (edge) =>
            edge.source === 'i|water-input' && edge.target === 'o|final-a',
        ),
      ).toEqual(jasmine.objectContaining({ text: '10/m', value: 10 }));
    });

    it('leaves the original graph unchanged when disabled and protects base boundaries', () => {
      const { data, steps, preferences } = sharedIntermediate();
      const disabled = service.buildGraph(
        steps,
        '/m',
        mocks.settingsStore.settings(),
        {
          ...preferences,
          flowSettings: { ...preferences.flowSettings, simplify: false },
        },
        data,
      );
      expect(disabled.nodes.map((node) => node.id)).toContain('r|basic');
      const protectedGraph = service.buildGraph(
        steps,
        '/m',
        mocks.settingsStore.settings(),
        preferences,
        data,
        new Set(['mid']),
      );
      expect(protectedGraph.nodes.map((node) => node.id)).toContain('r|basic');
      expect(protectedGraph.nodes.map((node) => node.id)).toContain('i|mid');
      const protectedExcluded = service.buildGraph(
        steps,
        '/m',
        {
          ...mocks.settingsStore.settings(),
          excludedItemIds: new Set(['mid']),
        },
        {
          ...preferences,
          flowSettings: { ...preferences.flowSettings, hideExcluded: true },
        },
        data,
        new Set(['mid']),
      );
      expect(protectedExcluded.nodes.map((node) => node.id)).toContain('i|mid');
    });

    it('keeps missing and unknown machine classifications', () => {
      const { data, steps, preferences } = sharedIntermediate();
      for (const group of [
        undefined,
        'future-game-group',
        'wiki_group_building_assemble',
      ]) {
        data.machineRecord['basic-machine'].endfieldWikiGroup = group;
        const graph = service.buildGraph(
          steps,
          '/m',
          mocks.settingsStore.settings(),
          preferences,
          data,
        );
        expect(graph.nodes.map((node) => node.id)).toContain('r|basic');
      }
    });

    it('checks hidden byproducts before excluding them from the graph', () => {
      const { data, steps, preferences } = sharedIntermediate();
      steps.find((step) => step.id === 'basic')!.outputs!['bonus'] =
        rational.one;
      steps.push({
        id: 'bonus',
        itemId: 'bonus',
        items: rational.one,
        surplus: rational.one,
      });
      const graph = service.buildGraph(
        steps,
        '/m',
        {
          ...mocks.settingsStore.settings(),
          excludedItemIds: new Set(['bonus']),
        },
        {
          ...preferences,
          flowSettings: { ...preferences.flowSettings, hideExcluded: true },
        },
        data,
      );
      expect(graph.nodes.map((node) => node.id)).toContain('r|basic');
      expect(graph.nodes.map((node) => node.id)).not.toContain('i|bonus');
    });

    it('should handle various link and node types', () => {
      const result = service.buildGraph(
        mocks.lightOilSteps(),
        '/m',
        mocks.settingsStore.settings(),
        mocks.preferencesStore.state(),
        mocks.recipesStore.adjustedDataset(),
      );

      expect(result.nodes.length).toEqual(7);
      expect(result.links.length).toEqual(8);
    });

    it('should handle different link text selection', () => {
      const result = service.buildGraph(
        mocks.lightOilSteps(),
        '/m',
        mocks.settingsStore.settings(),
        spread(initialPreferencesState, {
          flowSettings: spread(initialFlowSettings, {
            linkText: LinkValue.None,
          }),
        }),
        mocks.recipesStore.adjustedDataset(),
      );

      expect(result.nodes.length).toEqual(7);
      expect(result.links.length).toEqual(8);
    });

    it('should handle missing recipeId on parent', () => {
      const steps = [...mocks.lightOilSteps()];
      const broken = spread(steps[1], { parents: { '4': rational.one } });
      steps[1] = broken;
      const result = service.buildGraph(
        steps,
        '/m',
        mocks.settingsStore.settings(),
        mocks.preferencesStore.state(),
        mocks.recipesStore.adjustedDataset(),
      );

      expect(result.nodes.length).toEqual(7);
      expect(result.links.length).toEqual(7);
    });

    it('should hide excluded items if specified', () => {
      const result = service.buildGraph(
        mocks.lightOilSteps(),
        '/m',
        {
          ...mocks.settingsStore.settings(),
          excludedItemIds: new Set([ItemId.Water]),
        },
        {
          ...mocks.preferencesStore.state(),
          flowSettings: { ...initialFlowSettings, hideExcluded: true },
        },
        mocks.recipesStore.adjustedDataset(),
      );

      expect(result.nodes.length).toEqual(6);
      expect(result.links.length).toEqual(5);
    });

    it('should include quality icons', () => {
      const data = mocks.getAdjustedDataset();
      data.iconRecord.item[ItemId.Water].quality = mockUncommonQualityJson;
      data.iconRecord.item[ItemId.OffshorePump].quality =
        mockUncommonQualityJson;
      data.iconRecord.recipe[RecipeId.Water].quality = mockUncommonQualityJson;

      data.iconRecord.quality[mockUncommonQualityJson.id] = 'test' as any;
      const result = service.buildGraph(
        mocks.lightOilSteps(),
        '/m',
        mocks.settingsStore.settings(),
        mocks.preferencesStore.state(),
        data,
      );

      expect(result.nodes[6].qualityIcon).toEqual('test' as any);
      expect(result.nodes[6].recipeQualityIcon).toEqual('test' as any);
    });

    it('should handle a missing machine', () => {
      const steps = mocks
        .lightOilSteps()
        .map((s) => (s.id === '1' ? { ...s, recipeSettings: undefined } : s));

      const result = service.buildGraph(
        steps,
        '/m',
        mocks.settingsStore.settings(),
        mocks.preferencesStore.state(),
        mocks.recipesStore.adjustedDataset(),
      );

      expect(result.nodes.length).toEqual(7);
      expect(result.links.length).toEqual(8);
    });
  });

  describe('stepLinkValue', () => {
    it('should handle all possible options', () => {
      expect(service['stepLinkValue'](fullStep, LinkValue.None)).toEqual(
        rational.one,
      );
      expect(service['stepLinkValue'](fullStep, LinkValue.Percent)).toEqual(
        rational.one,
      );
      expect(service['stepLinkValue'](fullStep, LinkValue.Items)).toEqual(
        rational(2n),
      );
      expect(service['stepLinkValue'](fullStep, LinkValue.Belts)).toEqual(
        rational(3n),
      );
      expect(service['stepLinkValue'](fullStep, LinkValue.Wagons)).toEqual(
        rational(4n),
      );
      expect(service['stepLinkValue'](fullStep, LinkValue.Machines)).toEqual(
        rational(5n),
      );
    });

    it('should handle undefined values', () => {
      expect(service['stepLinkValue'](emptyStep, LinkValue.Items)).toEqual(
        rational.zero,
      );
      expect(service['stepLinkValue'](emptyStep, LinkValue.Belts)).toEqual(
        rational.zero,
      );
      expect(service['stepLinkValue'](emptyStep, LinkValue.Wagons)).toEqual(
        rational.zero,
      );
      expect(service['stepLinkValue'](emptyStep, LinkValue.Machines)).toEqual(
        rational.zero,
      );
    });
  });

  describe('linkSize', () => {
    it('should handle all possible options', () => {
      expect(
        service['linkSize'](
          rational.one,
          rational.one,
          LinkValue.None,
          rational.one,
        ),
      ).toEqual(1);
      expect(
        service['linkSize'](
          rational.one,
          rational.one,
          LinkValue.Percent,
          rational.one,
        ),
      ).toEqual(1);
      expect(
        service['linkSize'](
          rational.one,
          rational.one,
          LinkValue.Items,
          rational.one,
        ),
      ).toEqual(1);
    });

    it('should fall back to minimum values', () => {
      expect(
        service['linkSize'](
          rational.one,
          rational.zero,
          LinkValue.Percent,
          rational.one,
        ),
      ).toEqual(MIN_LINK_VALUE);
      expect(
        service['linkSize'](
          rational.one,
          rational.zero,
          LinkValue.Items,
          rational.one,
        ),
      ).toEqual(MIN_LINK_VALUE);
    });
  });

  describe('linkText', () => {
    it('should handle all possible options', () => {
      expect(
        service['linkText'](
          rational.one,
          rational.one,
          LinkValue.None,
          initialColumnsState,
          '/m',
        ),
      ).toEqual('');
      expect(
        service['linkText'](
          rational.one,
          rational.one,
          LinkValue.Percent,
          initialColumnsState,
          '/m',
        ),
      ).toEqual('100%');
      expect(
        service['linkText'](
          rational.one,
          rational.one,
          LinkValue.Items,
          initialColumnsState,
          '/m',
        ),
      ).toEqual('1/m');
    });

    it('should handle null precision / remove suffix', () => {
      spyOn<any>(service, 'linkPrecision').and.returnValue(null);
      expect(
        service['linkText'](
          rational.one,
          rational.one,
          LinkValue.Machines,
          initialColumnsState,
          '/m',
        ),
      ).toEqual('1');
    });
  });

  describe('linkPrecision', () => {
    it('should handle all possible options', () => {
      expect(
        service['linkPrecision'](LinkValue.None, initialColumnsState),
      ).toEqual(null);
      expect(
        service['linkPrecision'](LinkValue.Percent, initialColumnsState),
      ).toEqual(null);
      expect(
        service['linkPrecision'](LinkValue.Items, initialColumnsState),
      ).toEqual(1);
      expect(
        service['linkPrecision'](LinkValue.Belts, initialColumnsState),
      ).toEqual(1);
      expect(
        service['linkPrecision'](LinkValue.Wagons, initialColumnsState),
      ).toEqual(1);
      expect(
        service['linkPrecision'](LinkValue.Machines, initialColumnsState),
      ).toEqual(1);
    });
  });
});
