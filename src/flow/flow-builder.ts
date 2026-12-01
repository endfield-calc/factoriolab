import { computed, inject, Service } from '@angular/core';

import { BaseCalculation } from '~/endfield/bases/base-calculation';
import { buildBaseFlow } from '~/endfield/bases/base-flow';
import { BasePlanStore } from '~/endfield/bases/base-plan';
import { resourceFromObjectiveId } from '~/endfield/domain/model';
import { Rational, rational } from '~/rational/rational';
import { Step } from '~/solver/step';
import { Normalization } from '~/state/normalization';
import { ObjectivesStore } from '~/state/objectives/objectives-store';
import { ColumnsState } from '~/state/preferences/columns-state';
import { LinkValue } from '~/state/preferences/link-value';
import { PreferencesState } from '~/state/preferences/preferences-state';
import { PreferencesStore } from '~/state/preferences/preferences-store';
import { RecipesStore } from '~/state/recipes/recipes-store';
import { AdjustedDataset } from '~/state/settings/dataset';
import { displayRateInfo } from '~/state/settings/display-rate';
import { Settings } from '~/state/settings/settings';
import { SettingsStore } from '~/state/settings/settings-store';
import { Translate } from '~/translate/translate';
import { coalesce } from '~/utils/nullish';

import { FlowData } from './flow-data';
import { Link } from './link';
import { Node } from './node';
import { MaterialFlow, simplifyFlow } from './simplify-flow';

export const MIN_LINK_VALUE = 1e-10;

// Known game encyclopedia groups other than "合成制造". Unknown or absent
// groups are deliberately left visible until their meaning is established.
const SIMPLIFIABLE_WIKI_GROUPS = new Set([
  'wiki_group_building_basic',
  'wiki_group_building_electric',
  'wiki_group_building_source',
  '__virtual',
]);

function isInputItem(id: string, flow: MaterialFlow): boolean {
  const producers = flow.links.filter((link) => link.target === id);
  return producers.every(
    (producer) => !flow.links.some((link) => link.target === producer.source),
  );
}

@Service()
export class FlowBuilder {
  private readonly objectivesStore = inject(ObjectivesStore);
  private readonly preferencesStore = inject(PreferencesStore);
  private readonly recipesStore = inject(RecipesStore);
  private readonly settingsStore = inject(SettingsStore);
  private readonly translate = inject(Translate);
  private readonly plan = inject(BasePlanStore);
  private readonly bases = inject(BaseCalculation);
  private readonly normalization = inject(Normalization);

  readonly flowData = computed(() => {
    if (this.plan.mode() === 'bases') return this.regionalGraph();
    const steps = this.objectivesStore.steps();
    if (!steps.length) return null;
    const settings = this.settingsStore.settings();
    const preferences = this.preferencesStore.state();
    const data = this.recipesStore.adjustedDataset();
    const suffixKey = displayRateInfo[settings.displayRate].suffix;
    const suffix = this.translate.get(suffixKey);
    return this.buildGraph(steps, suffix, settings, preferences, data);
  });

  private regionalGraph(): FlowData | null {
    const prefs = this.preferencesStore.state();
    const display = this.settingsStore.displayRateInfo();
    const suffix = this.translate.get(display.suffix);
    return buildBaseFlow(this.bases.result(), {
      region: this.bases.regions(),
      label: (key) => this.translate.get(key),
      rate: (value) =>
        value.mul(display.value).toLocaleString(prefs.columns.items.precision) +
        suffix,
      build: (steps, region, boundary) =>
        this.buildGraph(
          this.normalization.normalizeSteps(
            steps,
            [...region.fixed],
            region.recipeSettings,
          ),
          suffix,
          region.settings,
          prefs,
          region.data,
          boundary,
        ),
      link: (itemId, rate, total, region) => {
        const [step] = this.normalization.normalizeSteps(
          [{ id: '0', itemId, items: total }],
          [],
        );
        const part = rate.div(total);
        const { linkText, linkSize } = prefs.flowSettings;
        return {
          color: region.data.iconRecord.item[itemId].color,
          text: this.linkText(
            this.stepLinkValue(step, linkText),
            part,
            linkText,
            prefs.columns,
            suffix,
          ),
          value: this.linkSize(
            this.stepLinkValue(step, linkSize),
            part,
            linkSize,
            region.data.itemRecord[itemId].stack,
          ),
        };
      },
    });
  }

  private recipeNodeId(recipeId: string, recipeObjectiveId?: string): string {
    if (!recipeObjectiveId) return `r|${recipeId}`;
    return `m|${resourceFromObjectiveId(recipeObjectiveId) ? recipeObjectiveId : recipeId}`;
  }

  buildGraph(
    steps: Step[],
    suffix: string,
    settings: Settings,
    preferences: PreferencesState,
    data: AdjustedDataset,
    protectedItemIds: ReadonlySet<string> = new Set(),
  ): FlowData {
    const itemPrec = preferences.columns.items.precision;
    const machinePrec = preferences.columns.machines.precision;
    let materialFlow: MaterialFlow = {
      nodes: [],
      links: [],
    };

    const stepItemMap: Record<string, Step> = {};
    const stepValue: Record<string, Rational> = {};
    const stepText: Record<string, Rational> = {};
    const includeItem = (itemId: string): boolean =>
      preferences.flowSettings.simplify ||
      !preferences.flowSettings.hideExcluded ||
      !settings.excludedItemIds.has(itemId) ||
      protectedItemIds.has(itemId);
    const stepMap = steps.reduce<Record<string, Step>>((e, s) => {
      if (s.itemId) stepItemMap[s.itemId] = s;
      e[s.id] = s;
      stepValue[s.id] = this.stepLinkValue(
        s,
        preferences.flowSettings.linkSize,
      );
      stepText[s.id] =
        preferences.flowSettings.linkText === preferences.flowSettings.linkSize
          ? stepValue[s.id]
          : this.stepLinkValue(s, preferences.flowSettings.linkText);
      return e;
    }, {});

    for (const step of steps) {
      if (step.itemId && step.items && includeItem(step.itemId)) {
        const item = data.itemRecord[step.itemId];
        const icon = data.iconRecord.item[item.id];
        const qualityIcon = icon.quality
          ? data.iconRecord.quality[icon.quality.id]
          : undefined;
        const id = `i|${step.itemId}`;
        materialFlow.nodes.push({
          id,
          name: item.name,
          text: `${step.items.toLocaleString(itemPrec)}${suffix}`,
          color: icon.color,
          stepId: step.id,
          icon,
          qualityIcon,
        });

        if (step.parents) {
          for (const stepId of Object.keys(step.parents)) {
            if (stepId === '') continue; // Ignore outputs

            const parent = stepMap[stepId];
            if (parent.recipeId == null) continue;

            materialFlow.links.push({
              source: id,
              target: this.recipeNodeId(
                parent.recipeId,
                parent.recipeObjectiveId,
              ),
              itemId: step.itemId,
              fraction: step.parents[stepId],
            });
          }
        }

        if (step.surplus) {
          const surplusId = `s|${step.itemId}`;
          const percent = step.surplus.div(step.items);
          materialFlow.nodes.push({
            id: surplusId,
            name: item.name,
            text: `${step.surplus.toLocaleString(itemPrec)}${suffix}`,
            color: 'var(--color-complement-500)',
            stepId: step.id,
            icon,
            qualityIcon,
          });
          materialFlow.links.push({
            source: id,
            target: surplusId,
            itemId: step.itemId,
            fraction: percent,
          });
        }

        if (step.output) {
          const outputId = `o|${step.itemId}`;
          const percent = step.output.div(step.items);
          materialFlow.nodes.push({
            id: outputId,
            name: item.name,
            text: `${step.output.toLocaleString(itemPrec)}${suffix}`,
            color: 'var(--color-brand-400)',
            stepId: step.id,
            icon,
            qualityIcon,
          });
          materialFlow.links.push({
            source: id,
            target: outputId,
            itemId: step.itemId,
            fraction: percent,
          });
        }
      }

      if (step.recipeId) {
        const recipe = data.recipeRecord[step.recipeId];
        const machine = step.recipeSettings?.machineId
          ? data.itemRecord[step.recipeSettings.machineId]
          : undefined;
        const icon = machine
          ? data.iconRecord.item[machine.id]
          : data.iconRecord.recipe[step.recipeId];
        const qualityIcon = icon?.quality
          ? data.iconRecord.quality[icon.quality.id]
          : undefined;
        const recipeIcon = machine
          ? data.iconRecord.recipe[recipe.id]
          : undefined;
        const recipeQualityIcon = recipeIcon?.quality
          ? data.iconRecord.quality[recipeIcon.quality.id]
          : undefined;
        const id = this.recipeNodeId(step.recipeId, step.recipeObjectiveId);
        const sourceLabel = resourceFromObjectiveId(step.recipeObjectiveId)
          ? this.translate.get('endfield.resources.source')
          : undefined;
        materialFlow.nodes.push({
          id,
          name: recipe.name,
          text: coalesce(step.machines?.toLocaleString(machinePrec), ''),
          color: recipeIcon?.color ?? icon.color,
          stepId: step.id,
          recipe,
          icon,
          qualityIcon,
          recipeIcon,
          recipeQualityIcon,
          recipeObjectiveId: step.recipeObjectiveId,
          sourceLabel,
        });

        if (step.outputs) {
          for (const itemId of Object.keys(step.outputs).filter(includeItem)) {
            materialFlow.links.push({
              source: id,
              target: `i|${itemId}`,
              itemId,
              fraction: step.outputs[itemId],
            });
          }
        }
      }
    }

    const boundaryNodeIds = new Set(
      Array.from(protectedItemIds).flatMap((id) => [
        `i|${id}`,
        `o|${id}`,
        `s|${id}`,
      ]),
    );

    // Identify true input boundaries before any optional graph contraction.
    const retainedItems = new Set(boundaryNodeIds);
    if (preferences.flowSettings.simplify) {
      for (const node of materialFlow.nodes)
        if (node.id.startsWith('i|') && isInputItem(node.id, materialFlow))
          retainedItems.add(node.id);

      materialFlow = simplifyFlow(materialFlow, {
        boundaryNodeIds,
        canSimplify: (node) => {
          const machineId = stepMap[node.stepId]?.recipeSettings?.machineId;
          const group = machineId
            ? data.machineRecord[machineId]?.endfieldWikiGroup
            : undefined;
          return group != null && SIMPLIFIABLE_WIKI_GROUPS.has(group);
        },
      });
    }

    // Apply the existing hide-excluded setting only after inspecting the full
    // graph, so an unseen input or byproduct cannot make a process look simple.
    if (preferences.flowSettings.hideExcluded) {
      const excludedNodes = new Set<string>();
      for (const step of steps) {
        if (
          step.itemId &&
          settings.excludedItemIds.has(step.itemId) &&
          !protectedItemIds.has(step.itemId)
        ) {
          excludedNodes.add(`i|${step.itemId}`);
          excludedNodes.add(`s|${step.itemId}`);
          excludedNodes.add(`o|${step.itemId}`);
        }
      }
      materialFlow.nodes = materialFlow.nodes.filter(
        (node) => !excludedNodes.has(node.id),
      );
      materialFlow.links = materialFlow.links.filter(
        (link) =>
          !settings.excludedItemIds.has(link.itemId) ||
          protectedItemIds.has(link.itemId),
      );
    }

    const flow: FlowData = {
      nodes: materialFlow.nodes,
      links: materialFlow.links.map((link) => {
        const itemStep = stepItemMap[link.itemId];
        const item = data.itemRecord[link.itemId];
        return {
          source: link.source,
          target: link.target,
          text: this.linkText(
            stepText[itemStep.id],
            link.fraction,
            preferences.flowSettings.linkText,
            preferences.columns,
            suffix,
          ),
          color: data.iconRecord.item[item.id].color,
          value: this.linkSize(
            stepValue[itemStep.id],
            link.fraction,
            preferences.flowSettings.linkSize,
            item.stack,
          ),
        };
      }),
    };

    // Remove unnecessary item nodes
    const reTargetSources = new Map<string, string>();
    const reSourceTargets = new Map<string, string>();
    for (const node of flow.nodes) {
      if (!node.id.startsWith('i') || retainedItems.has(node.id)) continue;

      let link = this.redundantBySource(node, flow);
      if (link) {
        reTargetSources.set(link.target, link.source);
        continue;
      }

      link = this.redundantByTarget(node, flow);
      if (link) reSourceTargets.set(link.source, link.target);
    }

    flow.nodes = flow.nodes.filter(
      (n) => !reTargetSources.has(n.id) && !reSourceTargets.has(n.id),
    );
    flow.links = flow.links.filter(
      (l) => !reTargetSources.has(l.target) && !reSourceTargets.has(l.source),
    );
    flow.links.forEach((l) => {
      l.source = reTargetSources.get(l.source) ?? l.source;
      l.target = reSourceTargets.get(l.target) ?? l.target;
    });

    // Mark bidirectional nodes
    flow.links.forEach((l) => {
      if (
        flow.links.some((m) => l.target === m.source && l.source === m.target)
      )
        l.bidi = true;
    });

    return flow;
  }

  private stepLinkValue(step: Step, prop: LinkValue): Rational {
    if (prop === LinkValue.None || prop === LinkValue.Percent)
      return rational.one;

    switch (prop) {
      case LinkValue.Belts:
        return step.belts ?? rational.zero;
      case LinkValue.Wagons:
        return step.wagons ?? rational.zero;
      case LinkValue.Machines:
        return step.machines ?? rational.zero;
      default:
        return step.items ?? rational.zero;
    }
  }

  private linkSize(
    value: Rational,
    percent: Rational,
    prop: LinkValue,
    stack: Rational | undefined,
  ): number {
    if (prop === LinkValue.None) return 1;

    if (prop === LinkValue.Percent) return percent.toNumber() || MIN_LINK_VALUE;

    // Scale link size for fluids to 1/10
    if (prop === LinkValue.Items && stack == null)
      value = value.div(rational(10n));

    return value.mul(percent).toNumber() || MIN_LINK_VALUE;
  }

  private linkText(
    value: Rational,
    percent: Rational,
    prop: LinkValue,
    columns: ColumnsState,
    rateSuffix: string,
  ): string {
    switch (prop) {
      case LinkValue.None:
        return '';
      case LinkValue.Percent:
        return `${Math.round(percent.mul(rational(100n)).toNumber()).toString()}%`;
      default: {
        const suffix = [LinkValue.Items, LinkValue.Wagons].includes(prop)
          ? rateSuffix
          : '';
        const result = value.mul(percent);
        const precision = this.linkPrecision(prop, columns);
        return `${result.toLocaleString(precision)}${suffix}`;
      }
    }
  }

  private linkPrecision(prop: LinkValue, columns: ColumnsState): number | null {
    switch (prop) {
      case LinkValue.None:
      case LinkValue.Percent:
        return null;
      case LinkValue.Items:
        return columns.items.precision;
      case LinkValue.Belts:
        return columns.belts.precision;
      case LinkValue.Wagons:
        return columns.wagons.precision;
      case LinkValue.Machines:
        return columns.machines.precision;
    }
  }

  /**
   * Determines whether a node has a single source where the source also only
   * targets this node.
   */
  private redundantBySource(node: Node, flow: FlowData): Link | undefined {
    const incomingLinks = flow.links.filter((l) => l.target === node.id);
    if (incomingLinks.length !== 1) return undefined;
    const link = incomingLinks[0];
    const otherSourceOutgoingLinks = flow.links.filter(
      (l) => l !== link && l.source === link.source,
    );
    if (otherSourceOutgoingLinks.length > 0) return undefined;
    return link;
  }

  /**
   * Determines whether a node has a single target where the target also only
   * sources from this node.
   */
  private redundantByTarget(node: Node, flow: FlowData): Link | undefined {
    const outgoingLinks = flow.links.filter((l) => l.source === node.id);
    if (outgoingLinks.length !== 1) return undefined;
    const link = outgoingLinks[0];
    const otherTargetIncomingLinks = flow.links.filter(
      (l) => l !== link && l.target === link.target,
    );
    if (otherTargetIncomingLinks.length > 0) return undefined;
    return link;
  }
}
