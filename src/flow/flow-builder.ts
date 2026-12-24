import { computed, inject, linkedSignal, Service } from '@angular/core';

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
import { Link, linkMaterial } from './link';
import { Node } from './node';
import { MaterialFlow, simplifyFlow } from './simplify-flow';

export const MIN_LINK_VALUE = 1e-10;

// Assembly lines have stricter rules than basic processing.
const SIMPLIFIABLE_WIKI_GROUPS = new Set([
  'wiki_group_building_basic',
  'wiki_group_building_electric',
  'wiki_group_building_source',
  '__virtual',
]);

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

  private readonly simplify = computed(
    () => this.preferencesStore.flowSettings().simplify,
  );
  private readonly hideExcluded = computed(
    () => this.preferencesStore.flowSettings().hideExcluded,
  );
  // Expansion is local to this production plan, independent of saved settings.
  readonly expanded = linkedSignal({
    source: () => [
      this.simplify(),
      this.hideExcluded(),
      this.plan.mode() === 'bases'
        ? this.bases.result()
        : this.objectivesStore.steps(),
    ],
    computation: () => new Set<string>(),
  });

  toggleGroup(id: string): void {
    this.expanded.update((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  collapseAll(): void {
    this.expanded.set(new Set());
  }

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
      build: (steps, region, boundary, scope) =>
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
          scope,
        ),
      link: (itemId, rate, total, region) => {
        const [step] = this.normalization.normalizeSteps(
          [{ id: '0', itemId, items: total }],
          [],
        );
        const part = rate.div(total);
        const { linkText, linkSize, simplify } = prefs.flowSettings;
        return {
          color: region.data.iconRecord.item[itemId].color,
          ...(simplify && this.materialInfo(itemId, region.data)),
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
    // A base may run several independently specified rows of the same recipe.
    return `m|${this.plan.mode() === 'bases' || resourceFromObjectiveId(recipeObjectiveId) ? recipeObjectiveId : recipeId}`;
  }

  buildGraph(
    steps: Step[],
    suffix: string,
    settings: Settings,
    preferences: PreferencesState,
    data: AdjustedDataset,
    protectedItemIds: ReadonlySet<string> = new Set(),
    scope?: string,
  ): FlowData {
    const itemPrec = preferences.columns.items.precision;
    const machinePrec = preferences.columns.machines.precision;
    let materialFlow: MaterialFlow = {
      nodes: [],
      links: [],
    };

    const stepItemMap: Record<string, Step> = {};
    const recipeNodes: Record<string, string> = {};
    const orders = new Set<string>();
    const stepValue: Record<string, Rational> = {};
    const stepText: Record<string, Rational> = {};
    const excludedNodes = new Set<string>();
    if (preferences.flowSettings.hideExcluded) {
      for (const id of settings.excludedItemIds) {
        if (protectedItemIds.has(id)) continue;
        excludedNodes.add(`i|${id}`);
        excludedNodes.add(`s|${id}`);
        excludedNodes.add(`o|${id}`);
      }
    }
    const stepMap = steps.reduce<Record<string, Step>>((e, s) => {
      if (s.itemId) stepItemMap[s.itemId] = s;
      if (s.recipeId) {
        // Drafts normally use the recipe key. Distinguish extra orders of
        // the same recipe so each row and all its links have a unique owner.
        const id = this.recipeNodeId(s.recipeId, s.recipeObjectiveId);
        recipeNodes[s.id] =
          s.recipeObjectiveId && orders.has(id)
            ? `${id}|${s.recipeObjectiveId}`
            : id;
        if (s.recipeObjectiveId) orders.add(id);
      }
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
      if (step.itemId && step.items) {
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

            const target = recipeNodes[stepId];
            if (target == null) continue;

            materialFlow.links.push({
              source: id,
              target,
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
        const id = recipeNodes[step.id];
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
          for (const itemId of Object.keys(step.outputs)) {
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

    const retainedItems = new Set(
      Array.from(protectedItemIds).flatMap((id) => [
        `i|${id}`,
        `o|${id}`,
        `s|${id}`,
      ]),
    );

    if (preferences.flowSettings.simplify) {
      // Keep the material total if only part of it comes from production.
      // Otherwise a single mine can appear to supply the external share too.
      const produced = new Map<string, Rational>();
      for (const { target, fraction } of materialFlow.links)
        if (target.startsWith('i|'))
          produced.set(
            target,
            (produced.get(target) ?? rational.zero).add(fraction),
          );
      for (const node of materialFlow.nodes)
        if (node.id.startsWith('i|') && !produced.get(node.id)?.isOne())
          retainedItems.add(node.id);

      const expanded = this.expanded();
      const machineGroup = (node: Node): string | undefined => {
        const machineId = stepMap[node.stepId]?.recipeSettings?.machineId;
        return machineId
          ? data.machineRecord[machineId]?.endfieldWikiGroup
          : undefined;
      };
      materialFlow = simplifyFlow(materialFlow, {
        boundaryNodeIds: retainedItems,
        hiddenNodeIds: excludedNodes,
        isExpanded: (id) => expanded.has(scope ? `${scope}|${id}` : id),
        canGroup: (node) => {
          const group = machineGroup(node);
          return (
            group === 'wiki_group_building_assemble' ||
            (group != null && SIMPLIFIABLE_WIKI_GROUPS.has(group))
          );
        },
        canSimplify: (node, consumer) => {
          const group = machineGroup(node);
          // Split assembly inputs proportionally only on dedicated lines.
          if (group === 'wiki_group_building_assemble')
            return consumer?.recipe != null;
          return group != null && SIMPLIFIABLE_WIKI_GROUPS.has(group);
        },
      });
      // A planting loop uses some of its own harvest for seeds. The item
      // still displays gross production, while the edges show deliveries.
      for (const node of materialFlow.nodes) {
        if (!node.id.startsWith('i|') || !node.simplifiedRecipeNames) continue;
        const item = node.id.slice(2);
        const internal = materialFlow.links.reduce(
          (remaining, link) =>
            link.source === node.id && link.itemId === item
              ? remaining.sub(link.fraction)
              : remaining,
          rational.one,
        );
        const total = stepItemMap[item].items;
        if (total && internal.gt(rational.zero))
          node.internalRate =
            total.mul(internal).toLocaleString(itemPrec) + suffix;
      }
      // An input returned by the same process represents two gross rates.
      // Dropping its hub would turn the return into a misleading self-loop.
      for (const { source, target } of materialFlow.links)
        if (
          target.startsWith('i|') &&
          materialFlow.links.some(
            (link) => link.source === target && link.target === source,
          )
        )
          retainedItems.add(target);
    }

    // Apply the existing hide-excluded setting only after inspecting the full
    // graph, so an unseen input or byproduct cannot make a process look simple.
    if (excludedNodes.size) {
      materialFlow.nodes = materialFlow.nodes.filter(
        (node) => !excludedNodes.has(node.id),
      );
      materialFlow.links = materialFlow.links.filter(
        (link) =>
          !excludedNodes.has(link.source) && !excludedNodes.has(link.target),
      );
    }

    // Preserve exact shares through retargeting, even with labels and widths off.
    const fractions = new Map<Link, Rational>();
    const flow: FlowData = {
      nodes: materialFlow.nodes,
      links: materialFlow.links.map((link) => {
        const itemStep = stepItemMap[link.itemId];
        const item = data.itemRecord[link.itemId];
        const edge: Link = {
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
          ...(preferences.flowSettings.simplify &&
            this.materialInfo(link.itemId, data)),
          value: this.linkSize(
            stepValue[itemStep.id],
            link.fraction,
            preferences.flowSettings.linkSize,
            item.stack,
          ),
        };
        if (preferences.flowSettings.simplify)
          fractions.set(edge, link.fraction);
        return edge;
      }),
    };

    // Remove unnecessary item nodes
    const reTargetSources = new Map<string, string>();
    const reSourceTargets = new Map<string, string>();
    for (const node of flow.nodes) {
      if (
        !node.id.startsWith('i') ||
        retainedItems.has(node.id) ||
        node.expanded ||
        node.simplifiedRecipeNames?.length
      )
        continue;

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

    // Only the smaller of two opposite flows of the same item is a return.
    for (const edge of flow.links) {
      const material = edge[linkMaterial];
      for (const reverse of flow.links) {
        if (edge.target !== reverse.source || edge.source !== reverse.target)
          continue;
        edge.bidi = true;
        if (!material) break;
        if (edge === reverse || reverse[linkMaterial]?.id !== material.id)
          continue;
        const share = fractions.get(edge);
        const opposite = fractions.get(reverse);
        if (
          share &&
          opposite &&
          (share.lt(opposite) ||
            (share.eq(opposite) && edge.target === `i|${material.id}`))
        )
          material.returning = true;
        break;
      }
    }

    return flow;
  }

  private materialInfo(
    id: string,
    data: AdjustedDataset,
  ): Pick<Link, typeof linkMaterial> {
    return {
      [linkMaterial]: {
        id,
        name: data.itemRecord[id].name,
        icon: data.iconRecord.item[id],
      },
    };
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
