import { Dialog } from '@angular/cdk/dialog';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  input,
  output,
  signal,
  viewChild,
  ViewEncapsulation,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { faFileArrowDown, faGear } from '@fortawesome/free-solid-svg-icons';
import { drag, select, Selection, zoomIdentity } from 'd3';
import ELK from 'elkjs';
import { combineLatest, debounce, switchMap, tap, timer } from 'rxjs';

import { Button } from '~/components/button/button';
import { Checkbox } from '~/components/checkbox/checkbox';
import { FlowSettingsDialog } from '~/components/flow-settings-dialog/flow-settings-dialog';
import { boxEdgeLine, moveBoxEdge } from '~/d3/box-line/box-line-edge';
import { BoxEdge, BoxNode } from '~/d3/box-line/models';
import { boxEdges, boxGraph } from '~/d3/box-line/production-layout';
import {
  drawInlets,
  drawProducts,
  inletPosition,
} from '~/d3/box-line/production-ports';
import { flowZoom } from '~/d3/flow-zoom';
import { num } from '~/d3/helpers';
import {
  sankeyCenter,
  sankeyJustify,
  sankeyLeft,
  sankeyRight,
} from '~/d3/sankey/align';
import {
  SankeyGraph,
  SankeyGraphMinimal,
  SankeyLayout,
  SankeyLinkExtraProperties,
  SankeyNode,
} from '~/d3/sankey/models';
import { sankey } from '~/d3/sankey/sankey';
import {
  sankeyLinkHorizontal,
  sankeyLinkLoop,
} from '~/d3/sankey/sankey-link-horizontal';
import { IconData } from '~/data/schema/icon-data';
import { BaseResults } from '~/endfield/bases/base-results';
import { Exporter } from '~/exporter/exporter';
import { FlowBuilder } from '~/flow/flow-builder';
import { FlowData } from '~/flow/flow-data';
import { Link } from '~/flow/link';
import { Node } from '~/flow/node';
import { FlowDiagram } from '~/state/preferences/flow-diagram';
import { FlowSettings } from '~/state/preferences/flow-settings';
import { PreferencesStore } from '~/state/preferences/preferences-store';
import { SankeyAlign } from '~/state/preferences/sankey-align';
import { Translate } from '~/translate/translate';
import { TranslatePipe } from '~/translate/translate-pipe';
import { coalesce } from '~/utils/nullish';
import { spread } from '~/utils/object';

export const SVG_ID = 'lab-flow-svg';
const NODE_WIDTH = 36;
type Chart = Selection<SVGSVGElement, unknown, null, undefined>;

function isGroup(node: Node): boolean {
  return !!(node.expanded || node.simplifiedRecipeNames?.length);
}

function routing(settings: FlowSettings): boolean {
  return (
    settings.simplify &&
    settings.diagram === FlowDiagram.BoxLine &&
    settings.elkAlgorithm === 'layered'
  );
}

@Component({
  selector: 'lab-flow',
  imports: [FormsModule, Button, Checkbox, BaseResults, TranslatePipe],
  templateUrl: './flow.html',
  styleUrl: './flow.css',
  encapsulation: ViewEncapsulation.None,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex flex-col gap-1 pb-3 sm:gap-2 lg:pb-6' },
})
export class Flow {
  /** A region can supply a complete, unit-labelled diagram without creating
   * factory objectives or reading the factory's table selection. */
  readonly diagram = input<{ data: FlowData; settings: FlowSettings }>();
  readonly nodeSelected = output<string>();
  readonly renderFailed = output();
  private readonly destroyRef = inject(DestroyRef);
  protected readonly dialog = inject(Dialog);
  protected readonly exporter = inject(Exporter);
  protected readonly flowBuilder = inject(FlowBuilder);
  private readonly preferencesStore = inject(PreferencesStore);
  private readonly translate = inject(Translate);

  private readonly svgElement =
    viewChild.required<ElementRef<HTMLElement>>('svg');
  private readonly height = window.innerHeight * 0.75;
  private svg?: Chart;
  private layoutVersion = 0;
  private anchor?: { id: string; screen?: DOMMatrix | null };

  protected readonly selectedId = signal<string | undefined>(undefined);
  protected readonly flowData = computed(
    () => this.diagram()?.data ?? this.flowBuilder.flowData(),
  );
  protected readonly flowSettings = computed(
    () => this.diagram()?.settings ?? this.preferencesStore.flowSettings(),
  );
  protected readonly localInputs = signal(true);
  private readonly hasLocalInputs = signal(false);
  protected readonly showRouting = computed(
    () =>
      routing(this.flowSettings()) &&
      (!this.diagram() || this.hasLocalInputs()),
  );
  protected readonly hasGroups = computed(
    () => !this.diagram() && this.flowBuilder.flowData()?.nodes.some(isGroup),
  );

  private readonly elk = new ELK();
  protected readonly faFileArrowDown = faFileArrowDown;
  protected readonly faGear = faGear;
  protected readonly FlowSettingsDialog = FlowSettingsDialog;

  constructor() {
    combineLatest({
      data: toObservable(this.flowData),
      settings: toObservable(this.flowSettings),
    })
      .pipe(
        // An older ELK request may finish while the next render is debounced.
        tap(() => this.layoutVersion++),
        debounce(() => timer(this.anchor ? 0 : 200)),
        switchMap(({ data, settings }) =>
          this.rebuildChart(data, settings).catch((error: unknown) => {
            if (!this.diagram()) throw error;
            if (!this.destroyRef.destroyed && this.flowData() === data)
              this.renderFailed.emit();
          }),
        ),
        takeUntilDestroyed(),
      )
      .subscribe();
  }

  protected setSimplify(simplify: boolean): void {
    this.preferencesStore.apply({
      flowSettings: { ...this.flowSettings(), simplify },
    });
  }

  async rebuildChart(
    flowData: FlowData | null,
    flowSettings: FlowSettings,
  ): Promise<void> {
    if (!flowData?.nodes.length) {
      this.layoutVersion++;
      this.svg?.remove();
      this.svg = undefined;
      this.anchor = undefined;
      return;
    }

    // A Sankey needs flow to size its nodes. Hidden inputs can leave none.
    if (flowSettings.diagram === FlowDiagram.Sankey && flowData.links.length)
      this.rebuildSankey(flowData, flowSettings);
    else await this.rebuildBoxLine(flowData, flowSettings);
  }

  private nodeTitle(node: Node): string {
    const name =
      node.sourceLabel &&
      node.recipeObjectiveId &&
      /^\d+$/.test(node.recipeObjectiveId)
        ? `${node.name} #${node.recipeObjectiveId}`
        : node.name;
    if (node.expanded)
      return `${name}\n${this.translate.get('flowSettings.collapseGroup')}`;
    if (!node.simplifiedRecipeNames?.length) return name;
    const lines = [name];
    if (node.internalRate)
      lines.push(
        this.translate.get('flowSettings.internalRate', {
          rate: node.internalRate,
        }),
      );
    return [
      ...lines,
      this.translate.get('flowSettings.expandGroup'),
      this.translate.get('flowSettings.simplifiedNode'),
      node.simplifiedRecipeNames.join(', '),
    ].join('\n');
  }

  private createSvg(width: number, height: number): Chart {
    // Keep the interactive chart visible until its replacement is ready.
    this.svg?.remove();
    return select(this.svgElement().nativeElement)
      .append('svg')
      .attr('viewBox', `0 0 ${width} ${height}`)
      .attr(
        'class',
        this.diagram()
          ? 'w-full min-h-[min(45dvh,24rem)] max-h-[75dvh]'
          : 'min-h-[75dvh]',
      );
  }

  rebuildSankey(flowData: FlowData, flowSettings: FlowSettings): void {
    this.layoutVersion++;
    let layout = this.getLayout(flowSettings.sankeyAlign, 1, 1);
    let skGraph = this.getGraph(layout, flowData);
    const columns = Math.max(...skGraph.nodes.map((d) => coalesce(d.depth, 0)));
    const width = (columns + 1) * NODE_WIDTH + columns * NODE_WIDTH * 3;
    // Collapsing chains makes the diagram shallow. Reserve vertical space
    // for each product even if many products now share a single layer.
    const rows = flowSettings.simplify
      ? Math.max(
          ...Array.from(
            Map.groupBy(skGraph.nodes, (d) => d.x0).values(),
            (layer) => layer.length,
          ),
        )
      : 0;
    const height = Math.max(
      Math.min(this.height, width * 0.75),
      rows * 48 + 10,
    );
    layout = this.getLayout(flowSettings.sankeyAlign, width, height);
    if (flowSettings.simplify) layout.nodePadding(16);
    skGraph = this.getGraph(layout, flowData);

    const svg = this.createSvg(width, height);

    // Draw links (draw first so nodes are drawn over them)
    const link = svg
      .append('g')
      .attr('fill', 'none')
      .attr('stroke-opacity', 0.6)
      .style('will-change', 'opacity')
      .selectAll<SVGGElement, unknown>('g')
      .data(skGraph.links)
      .join('g')
      .attr('class', 'mix-blend-multiply');

    const path = link
      .append('path')
      .attr('id', (l) => l.index)
      .attr('d', (l) =>
        (l as SankeyLinkExtraProperties).direction === 'forward'
          ? sankeyLinkHorizontal()(l)
          : sankeyLinkLoop(
              coalesce(l.width, 0),
              NODE_WIDTH,
              (l.source as SankeyNode<Node, Link>).y1,
              (l.target as SankeyNode<Node, Link>).y1,
            )(l),
      )
      .attr('stroke', (l) => l.color)
      .attr('stroke-width', (l) => Math.max(1, coalesce(l.width, 0)));

    const labels = svg
      .append('g')
      .selectAll<SVGTextElement, unknown>('text')
      .data(skGraph.links)
      .join('text')
      .attr(
        'class',
        'fill-white text-xs text-shadow-sm text-shadow-black translate-y-2',
      );
    labels
      .append('textPath')
      .attr('startOffset', '4px')
      .attr('href', (l) => `#${l.index.toString()}`)
      .attr('class', 'pointer-events-none')
      .text((l) => l.text);

    // Main node svg
    const node = svg
      .append('g')
      .selectAll<SVGSVGElement, SankeyNode<Node, Link>>('svg')
      .data(skGraph.nodes)
      .join('svg')
      .attr('class', 'overflow-visible')
      .attr('x', (d) => coalesce(d.x0, 0))
      .attr('y', (d) => coalesce(d.y0, 0))
      .call(
        drag<SVGSVGElement, SankeyNode<Node, Link>>()
          .subject((d) => d as SankeyNode<Node, Link>)
          .on('drag', function (this, event: { dy: number; dx: number }, d) {
            const rectY = parseFloat(select(this).attr('y'));
            const rectX = parseFloat(select(this).attr('x'));
            d.y0 = coalesce(d.y0, 0) + event.dy;
            d.y1 = coalesce(d.y1, 0) + event.dy;
            d.x0 = coalesce(d.x0, 0) + event.dx;
            d.x1 = coalesce(d.x1, 0) + event.dx;
            const trX = coalesce(d.x0, 0) - rectX;
            const trY = coalesce(d.y0, 0) - rectY;
            const transform = `translate(${trX.toString()},${trY.toString()})`;
            select(this).attr('transform', transform);

            layout.update(skGraph);

            // force an update of the path
            path.attr('d', (l) => {
              if ((l as SankeyLinkExtraProperties).direction === 'forward')
                return sankeyLinkHorizontal()(l);

              const source = l.source as SankeyNode<Node, Link>;
              const target = l.target as SankeyNode<Node, Link>;

              return sankeyLinkLoop(
                coalesce(l.width, 0),
                NODE_WIDTH,
                source.y1,
                target.y1,
              )(l);
            });
          }),
      );

    node.append('title').text((d) => this.nodeTitle(d));

    // Node rect
    node
      .append('rect')
      .attr('class', 'cursor-pointer hover:stroke-brand-400 stroke-gray-700')
      .attr('x', 1)
      .attr('y', 1)
      .attr('height', (d) => this.nodeHeight(d))
      .attr('width', (d) => coalesce(d.x1, 0) - coalesce(d.x0, 0))
      .attr('fill', (d) => d.color);

    // Node image (for rect height >= 16px)
    const imageNode = node.filter((d) => this.nodeHeight(d) >= 32);
    imageNode
      .append('svg')
      .attr('viewBox', (d) => d.icon.viewBox)
      .attr('width', 32)
      .attr('height', 32)
      .attr('x', 4)
      .attr('y', (d) => this.imageOffset(d))
      .append('image')
      .attr('href', (d) => d.icon.file)
      .attr('class', 'pointer-events-none');

    imageNode
      .filter((d) => d.qualityIcon != null)
      .append('svg')
      .attr('viewBox', (d) => coalesce(d.qualityIcon?.viewBox, ''))
      .attr('width', 32)
      .attr('height', 32)
      .attr('x', 4)
      .attr('y', (d) => this.imageOffset(d))
      .append('image')
      .attr('href', 'icons/icons.webp')
      .attr('class', 'pointer-events-none');

    const recipeIcon = imageNode.filter(
      (d) => d.recipeIcon != null,
    ) as Selection<
      SVGSVGElement,
      SankeyNode<Node, Link> & { recipeIcon: IconData },
      SVGGElement,
      unknown
    >;

    // Add recipe rect
    recipeIcon
      .append('rect')
      .attr('width', 20)
      .attr('height', 20)
      .attr('ry', 10)
      .attr('rx', 10)
      .attr('x', 10)
      .attr('y', (d) => this.imageOffset(d) + 4)
      .attr('class', 'pointer-events-none fill-black blur-[2.5px]');

    // Add recipe image
    recipeIcon
      .append('svg')
      .attr('viewBox', (d) => d.recipeIcon.viewBox)
      .attr('width', 16)
      .attr('height', 16)
      .attr('x', 12)
      .attr('y', (d) => this.imageOffset(d) + 6)
      .append('image')
      .attr('href', (d) => d.recipeIcon.file)
      .attr('class', 'pointer-events-none');

    // Add recipe quality image
    recipeIcon
      .filter((d) => d.recipeQualityIcon != null)
      .append('svg')
      .attr('viewBox', (d) => coalesce(d.recipeQualityIcon?.viewBox, ''))
      .attr('width', 16)
      .attr('height', 16)
      .attr('x', 12)
      .attr('y', (d) => this.imageOffset(d) + 6)
      .append('image')
      .attr('href', 'icons/icons.webp')
      .attr('class', 'pointer-events-none');

    // Add objective id
    node
      .filter(
        (d) =>
          d.sourceLabel != null ||
          (d.recipeIcon != null && d.recipeObjectiveId != null),
      )
      .append('text')
      .attr(
        'class',
        'fill-white text-[6px] text-shadow-md text-shadow-black pointer-events-none',
      )
      .attr('x', 22)
      .attr('y', (d) => this.imageOffset(d) + 22)
      .text((d) => d.sourceLabel ?? '#' + coalesce(d.recipeObjectiveId, ''));

    // Node text
    node
      .append('text')
      .attr(
        'class',
        'fill-white text-xs text-shadow-md text-shadow-black pointer-events-none',
      )
      .style('text-anchor', 'middle')
      .attr('x', 20)
      .attr('y', (d) => this.imageOffset(d) + 32)
      .text((d) => d.text);

    if (flowSettings.simplify)
      this.highlightRoutes(node, link, labels, (d) => flowData.links[d.index]);
    this.finishChart(svg, node, (d) => this.nodeHeight(d));
  }

  async rebuildBoxLine(
    flow: FlowData,
    flowSettings: FlowSettings,
  ): Promise<void> {
    const version = ++this.layoutVersion;
    const routed = routing(flowSettings);
    const graph = boxGraph(flow, flowSettings.elkAlgorithm, routed);
    const result = await this.elk.layout(graph);

    if (
      this.destroyRef.destroyed ||
      version !== this.layoutVersion ||
      result.children == null ||
      result.edges == null ||
      result.width == null ||
      result.height == null
    )
      return;

    const edges = boxEdges(result.children, result.edges, flow.links, routed);
    this.hasLocalInputs.set(edges.some((edge) => edge.local));
    const svg = this.createSvg(result.width, result.height).classed(
      'flow-layered',
      routed,
    );

    // Draw edges (draw first so nodes are drawn over them)
    const edge = svg
      .append('g')
      .attr('fill', 'none')
      .style('will-change', 'opacity')
      .selectAll<SVGGElement, unknown>('g')
      .data(edges)
      .join('g')
      .attr('class', routed ? 'flow-route' : 'mix-blend-multiply')
      .classed('is-local', (e) => !!e.local)
      .classed('is-return', (e) => !!e.inlet?.reverse)
      .style('color', (e) => (routed ? e.color : null));

    svg
      .append('defs')
      .selectAll('marker')
      .data(edges)
      .join('marker')
      .attr('id', (e) => `arrow-${e.id}`)
      .attr('viewBox', [0, 0, 640, 640])
      .attr('refX', 320)
      .attr('refY', 320)
      .attr('markerWidth', 6)
      .attr('markerHeight', 6)
      .attr('orient', 'auto-start-reverse')
      .append('path')
      .attr(
        'd',
        'M187.2 100.9C174.8 94.1 159.8 94.4 147.6 101.6C135.4 108.8 128 121.9 128 136L128 504C128 518.1 135.5 531.2 147.6 538.4C159.7 545.6 174.8 545.9 187.2 539.1L523.2 355.1C536 348.1 544 334.6 544 320C544 305.4 536 291.9 523.2 284.9L187.2 100.9z',
      )
      .attr('class', (e) => (routed && !e.inlet?.reverse ? 'flow-arrow' : null))
      .style('color', (e) => (routed ? e.color : null))
      .attr('fill', (e) => (e.inlet?.reverse ? '#eb8b36' : e.color));

    const path = edge
      .append('path')
      .attr('class', 'flow-wire')
      .attr('d', boxEdgeLine(5))
      .attr('stroke', (e) => e.color)
      .attr('stroke-width', 2)
      .attr('marker-end', (e) => `url(#arrow-${e.id})`);
    const textPath = edge
      .append('path')
      .attr('id', (e) => e.id)
      .attr('d', (e) => boxEdgeLine(0, true)(e));

    if (routed) drawInlets(edge);
    const labels = svg
      .append('g')
      .selectAll<SVGTextElement, unknown>('text')
      .data(edges)
      .join('text')
      .attr('dy', (e) => (routed ? (e.inlet?.chip ? 3 : -3) : -2))
      .attr(
        'class',
        routed
          ? 'flow-rate pointer-events-none'
          : 'fill-gray-50 text-[6px] text-shadow-md text-shadow-gray-950',
      );
    labels
      .append('textPath')
      .attr('startOffset', '50%')
      .style('text-anchor', 'middle')
      .attr('href', (e) => `#${e.id}`)
      .attr('class', 'pointer-events-none')
      .text((l) => l.text);

    // Main node svg
    const node = svg
      .append('g')
      .selectAll<SVGSVGElement, unknown>('svg')
      .data(result.children)
      .join('svg')
      .attr('class', 'overflow-visible')
      .classed('flow-product', (d) => !!d.product)
      .classed('flow-surplus', (d) => /(^|\|)s\|/.test(d.id))
      .attr('width', (d) => num(d.width))
      .attr('height', (d) => num(d.height))
      .attr('x', (d) => coalesce(d.x, 0))
      .attr('y', (d) => coalesce(d.y, 0))
      .call(
        drag<SVGSVGElement, BoxNode>()
          .subject((d) => d as BoxNode)
          .on('drag', function (this, event: { dy: number; dx: number }, d) {
            d.y = coalesce(d.y, 0) + event.dy;
            d.x = coalesce(d.x, 0) + event.dx;
            select(this).attr('x', d.x).attr('y', d.y);
            // Only routes incident to the dragged node have stale endpoints.
            const moved = (e: BoxEdge): boolean =>
              e.sourceNode === d || e.targetNode === d;
            if (routed) {
              const movedEdges = edge.filter(moved);
              movedEdges.each((e) => {
                moveBoxEdge(e, d, event.dx, event.dy);
              });
              movedEdges.select('.flow-port').attr('transform', inletPosition);
              // Hand positioning invalidates ELK's original fork coordinates.
              const changed = new Set(movedEdges.data().map((e) => e.source));
              edge
                .filter((e) => changed.has(e.source))
                .selectAll('.flow-fork')
                .remove();
            }
            path.filter(moved).attr('d', boxEdgeLine(5));
            textPath.filter(moved).attr('d', boxEdgeLine(0, true));
          }),
      );

    node.append('title').text((d) => this.nodeTitle(d));

    // Node rect
    node
      .append('rect')
      .attr('class', 'cursor-pointer hover:stroke-brand-400 stroke-gray-700')
      .attr('x', 1)
      .attr('y', 1)
      .attr('ry', 2)
      .attr('rx', 2)
      .attr('height', (d) => num(d.height) - 2)
      .attr('width', (d) => num(d.width) - 2)
      .attr('fill', (d) => d.color);

    const content = routed
      ? node
          .append('svg')
          .attr('width', 38)
          .attr('height', 38)
          .attr('x', (d) => (d.product ? 3 : (num(d.width) - 38) / 2))
          .attr('y', (d) => (num(d.height) - 38) / 2 - (d.caption ? 7 : 0))
          .attr('class', 'pointer-events-none flow-content')
      : node;
    // Node image
    content
      .append('svg')
      .attr('viewBox', (d) => d.icon.viewBox)
      .attr('width', 32)
      .attr('height', 32)
      .attr('x', 3)
      .attr('y', 3)
      .append('image')
      .attr('href', (d) => d.icon.file)
      .attr('class', 'pointer-events-none');

    // Node quality image
    content
      .filter((d) => d.qualityIcon != null)
      .append('svg')
      .attr('viewBox', (d) => coalesce(d.qualityIcon?.viewBox, ''))
      .attr('width', 32)
      .attr('height', 32)
      .attr('x', -5)
      .attr('y', 9)
      .append('image')
      .attr('href', (d) => d.icon.file)
      .attr('class', 'pointer-events-none');

    // Filter nodes with recipeIcon
    const recipeIcon = content.filter((d) => d.recipeIcon != null) as Selection<
      SVGSVGElement,
      BoxNode & { recipeIcon: IconData },
      SVGGElement,
      unknown
    >;

    // Add recipe rect
    recipeIcon
      .append('rect')
      .attr('width', 20)
      .attr('height', 20)
      .attr('ry', 10)
      .attr('rx', 10)
      .attr('x', 9)
      .attr('y', 9)
      .attr('class', 'pointer-events-none fill-black blur-[2.5px]');

    // Add recipe image
    recipeIcon
      .append('svg')
      .attr('viewBox', (d) => d.recipeIcon.viewBox)
      .attr('width', 16)
      .attr('height', 16)
      .attr('x', 11)
      .attr('y', 11)
      .append('image')
      .attr('href', (d) => d.recipeIcon.file)
      .attr('class', 'pointer-events-none');

    // Add recipe quality image
    recipeIcon
      .filter((d) => d.recipeQualityIcon != null)
      .append('svg')
      .attr('viewBox', (d) => coalesce(d.recipeQualityIcon?.viewBox, ''))
      .attr('width', 16)
      .attr('height', 16)
      .attr('x', 8)
      .attr('y', 14)
      .append('image')
      .attr('href', (d) => d.icon.file)
      .attr('class', 'pointer-events-none');

    // Add objective id
    content
      .filter(
        (d) =>
          d.sourceLabel != null ||
          (d.recipeIcon != null && d.recipeObjectiveId != null),
      )
      .append('text')
      .attr(
        'class',
        'fill-white text-[6px] text-shadow-md text-shadow-black pointer-events-none',
      )
      .classed('flow-site', !!this.diagram())
      .attr('y', this.diagram() ? 9 : 26)
      .attr('x', this.diagram() ? 1 : routed ? 19 : 21)
      .attr('text-anchor', routed && !this.diagram() ? 'middle' : null)
      .text((d) => d.sourceLabel ?? '#' + coalesce(d.recipeObjectiveId, ''));

    // Node text
    content
      .filter((d) => !d.product)
      .append('text')
      .attr(
        'class',
        'fill-white text-[6px] text-shadow-md text-shadow-black pointer-events-none',
      )
      .style('text-anchor', 'middle')
      .attr('y', 35)
      .attr('x', 19)
      .classed('flow-quantity', routed)
      .text((d) => d.text);

    if (routed) drawProducts(node);
    if (flowSettings.simplify)
      this.highlightRoutes(node, edge, labels, (d) => d);
    this.finishChart(
      svg,
      node,
      (d) => num(d.height),
      routed ? (d): number => num(d.width) : undefined,
    );
  }

  private highlightRoutes<D extends Node, E>(
    nodes: Selection<SVGSVGElement, D, SVGGElement, unknown>,
    edges: Selection<SVGGElement, E, SVGGElement, unknown>,
    labels: Selection<SVGTextElement, E, SVGGElement, unknown>,
    original: (edge: E) => Link,
  ): void {
    const links = edges.data().map(original);
    const incoming = Map.groupBy(links, (l) => l.target);
    const outgoing = Map.groupBy(links, (l) => l.source);
    function clear(): void {
      nodes.attr('opacity', null);
      edges.attr('opacity', null).classed('traced', false);
      labels.attr('opacity', null);
    }
    edges
      .select<SVGGElement>('.flow-port')
      .on('mouseenter focus', (_, selected) => {
        const { source, target } = original(selected);
        nodes.attr('opacity', (d) =>
          d.id === source || d.id === target ? null : 0.15,
        );
        edges
          .attr('opacity', (d) => (d === selected ? null : 0.15))
          .classed('traced', (d) => d === selected);
        labels.attr('opacity', (d) => (d === selected ? null : 0.15));
      })
      .on('mouseleave blur', clear);
    nodes
      .on('mouseenter', (_, node) => {
        // Each Set visits newly added nodes once. Keep the two directions
        // separate so a shared input never leads to a sibling product.
        const upstream = new Set([node.id]);
        const downstream = new Set([node.id]);
        for (const id of upstream)
          for (const l of incoming.get(id) ?? []) upstream.add(l.source);
        for (const id of downstream)
          for (const l of outgoing.get(id) ?? []) downstream.add(l.target);

        const opacity = (edge: E): number | null => {
          const { source, target } = original(edge);
          return upstream.has(target) || downstream.has(source) ? null : 0.15;
        };
        nodes.attr('opacity', (d) =>
          upstream.has(d.id) || downstream.has(d.id) ? null : 0.15,
        );
        edges
          .attr('opacity', opacity)
          .classed('traced', (e) => opacity(e) == null);
        labels.attr('opacity', opacity);
      })
      .on('mouseleave', clear);
  }

  private getLayout(
    align: SankeyAlign,
    width: number,
    height: number,
  ): SankeyLayout<SankeyGraphMinimal<Node, Link>, Node, Link> {
    return sankey<Node, Link>()
      .nodeId((d) => d.id)
      .nodeWidth(NODE_WIDTH)
      .nodeAlign(this._alignMap[align])
      .extent([
        [1, 5],
        [width - 1, height - 5],
      ]);
  }

  private getGraph(
    layout: SankeyLayout<SankeyGraphMinimal<Node, Link>, Node, Link>,
    data: FlowData,
  ): SankeyGraph<Node, Link> {
    return layout({
      nodes: data.nodes
        .filter((n) =>
          data.links.some((l) => l.source === n.id || l.target === n.id),
        )
        .map((d) => spread(d)),
      links: data.links.map((l) => spread(l)),
    });
  }

  private readonly _alignMap: Record<
    SankeyAlign,
    (node: SankeyNode<Node, Link>, n: number) => number
  > = {
    [SankeyAlign.Left]: sankeyLeft,
    [SankeyAlign.Right]: sankeyRight,
    [SankeyAlign.Center]: sankeyCenter,
    [SankeyAlign.Justify]: sankeyJustify,
  };

  private nodeHeight(d: SankeyNode<Node, Link>): number {
    return coalesce(d.y1, 0) - coalesce(d.y0, 0);
  }

  private imageOffset(d: SankeyNode<Node, Link>): number {
    return (num(d.y1) - num(d.y0)) / 2 - 32 / 2;
  }

  private finishChart<D extends Node>(
    svg: Chart,
    nodes: Selection<SVGSVGElement, D, SVGGElement, unknown>,
    height: (d: D) => number,
    nodeWidth?: (d: D) => number,
  ): void {
    this.svg = svg;
    nodes.on('click', this.activateNode);
    if (this.diagram()) {
      nodes
        .attr('role', 'button')
        .attr('tabindex', 0)
        .attr('data-step', (d) => d.stepId)
        .attr('aria-label', (d) => this.nodeTitle(d))
        .on('keydown', this.activateNode);
    }
    const groups = nodes
      .filter(isGroup)
      .attr('width', nodeWidth ?? ((): number => 38))
      .attr('height', (d) => Math.max(1, height(d)))
      .attr('role', 'button')
      .attr('tabindex', 0)
      .attr('aria-label', (d) => this.nodeTitle(d))
      .attr('aria-expanded', (d) => !!d.expanded)
      .classed('cursor-pointer', true)
      .on('keydown', this.activateNode)
      .on('dblclick', (event: MouseEvent) => {
        event.stopPropagation();
      });

    // Draw above the icons, leaving the lower half for objective and rate labels.
    const label = (d: Node): string =>
      d.expanded ? '−' : `+${d.simplifiedRecipeNames?.length ?? 0}`;
    const width = (d: Node): number => 7 * label(d).length + 7;
    const badge = groups
      .append('g')
      .attr('aria-hidden', 'true')
      .attr('transform', (d) =>
        nodeWidth
          ? `translate(${nodeWidth(d) - width(d) + 3},-5)`
          : `translate(1,${Math.max(-4, height(d) / 2 - 16)})`,
      );
    badge
      .append('rect')
      .attr('width', width)
      .attr('height', 14)
      .attr('rx', 5)
      .attr('fill', '#111827')
      .attr('stroke', '#fff');
    badge
      .append('text')
      .attr('text-anchor', 'middle')
      .attr('x', (d) => width(d) / 2)
      .attr('y', 11)
      .attr('class', 'fill-white text-[11px] font-bold select-none')
      .text(label);

    const behavior = flowZoom();
    svg.call(behavior);

    const anchor = this.anchor;
    this.anchor = undefined;
    if (!anchor) return;
    // A shared step can stay visible in a second open group. In that case
    // the first node loses its badge but still anchors the viewport.
    const target = nodes.filter((d) => d.id === anchor.id).node();
    if (!target) return;

    // The new viewBox may scale the entire SVG differently. Match the badge's
    // screen position and size, including any prior zoom or node dragging.
    const base = svg.node()?.getScreenCTM();
    const current =
      target.querySelector('g')?.getScreenCTM() ?? target.getScreenCTM();
    if (base?.a && current && anchor.screen?.a) {
      const before = base.inverse().multiply(anchor.screen);
      const after = base.inverse().multiply(current);
      const transform = zoomIdentity
        .translate(before.e, before.f)
        .scale(before.a)
        .translate(-after.e, -after.f);
      behavior.transform(svg, transform);
    }
    if (target.hasAttribute('tabindex')) target.focus({ preventScroll: true });
  }

  private readonly activateNode = (
    event: MouseEvent | KeyboardEvent,
    node: Node,
  ): void => {
    // D3 suppresses the click after a drag.
    if (event.defaultPrevented) return;
    if (event instanceof KeyboardEvent) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      if (event.repeat) return;
    }
    if (
      isGroup(node) &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      const target = event.currentTarget as SVGSVGElement;
      this.anchor = {
        id: node.id,
        screen: target.querySelector('g')?.getScreenCTM(),
      };
      this.flowBuilder.toggleGroup(node.id);
    } else if (this.diagram()) this.nodeSelected.emit(node.stepId);
    else this.selectedId.set(node.stepId);
  };
}
