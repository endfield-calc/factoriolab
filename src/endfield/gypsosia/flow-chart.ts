import {
  afterNextRender,
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  input,
  model,
  resource,
  signal,
  viewChild,
} from '@angular/core';
import { FaIconComponent } from '@fortawesome/angular-fontawesome';
import {
  faArrowsToCircle,
  faCircleCheck,
  faLocationDot,
  faMagnifyingGlassMinus,
  faMagnifyingGlassPlus,
  faPeopleGroup,
  faTruck,
  faXmark,
} from '@fortawesome/free-solid-svg-icons';
import { select, zoomIdentity, type ZoomTransform } from 'd3';

import { Flow } from '~/app/main/flow/flow';
import { Button } from '~/components/button/button';
import { Checkbox } from '~/components/checkbox/checkbox';
import { flowZoom } from '~/d3/flow-zoom';

import { regionDiagram } from './diagram';
import { flowBranches, linearLayout, networkLayout } from './flow-layout';
import type { FlowNode, GoalFlow } from './goal-flow';
import type { GoalLabels } from './goal-labels';
import { baseEcholings, countResidents } from './goals';
import type { Plan } from './model';
import { researchPercent, researchPopulation } from './research';

@Component({
  selector: 'lab-gypsosia-flow',
  imports: [FaIconComponent, Flow, Button, Checkbox],
  templateUrl: './flow-chart.html',
  styleUrls: ['./flow-chart.css', './flow-node.css', './flow-branches.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FlowChart {
  readonly graph = input.required<GoalFlow>();
  readonly ui = input.required<GoalLabels>();
  readonly plan = input.required<Plan>();
  protected readonly icons = {
    faArrowsToCircle,
    faCircleCheck,
    faLocationDot,
    faMagnifyingGlassMinus,
    faMagnifyingGlassPlus,
    faPeopleGroup,
    faTruck,
    faXmark,
  };
  private readonly viewport =
    viewChild.required<ElementRef<HTMLElement>>('viewport');
  protected readonly mode = signal<'wide' | 'narrow' | undefined>(undefined);
  private readonly canvas = viewChild<ElementRef<SVGSVGElement>>('canvas');
  readonly detailed = model(false);
  protected readonly overview = computed(
    () => this.mode() === 'wide' && !this.detailed(),
  );
  protected readonly diagram = computed(() =>
    regionDiagram(this.graph(), this.ui()),
  );
  protected readonly vertical = computed(() => this.mode() === 'narrow');
  protected readonly selected = signal('');
  protected readonly focused = computed(() =>
    this.graph().nodes.find((n) => n.id === this.selected()),
  );
  protected readonly incoming = computed(() =>
    this.graph().edges.filter((e) => e.to === this.selected()),
  );
  protected readonly outgoing = computed(() =>
    this.graph().edges.filter((e) => e.from === this.selected()),
  );
  protected readonly percent = computed(() =>
    researchPercent(
      this.ui().data,
      researchPopulation(this.plan()),
      this.plan().researchLevel,
    ),
  );
  protected readonly zoom = signal(1);
  private readonly simple = computed(() =>
    linearLayout(this.graph(), this.vertical()),
  );
  protected readonly stacked = computed(
    () => this.vertical() && !this.simple(),
  );
  protected readonly branches = computed(() => flowBranches(this.graph()));
  // The detailed layout only depends on the graph and orientation. Zoom
  // and small resizes change the SVG transform, never the layout request.
  protected readonly network = resource({
    params: () =>
      this.mode() === 'wide' && this.detailed() && !this.simple()
        ? this.graph()
        : undefined,
    loader: ({ params }) => networkLayout(params, false),
  });
  protected readonly layout = computed(() =>
    !this.mode() || this.overview()
      ? undefined
      : (this.simple() ??
        (this.network.hasValue() ? this.network.value() : undefined)),
  );
  private readonly navigation = flowZoom()
    .scaleExtent([0.25, 16])
    .on('zoom.scale', ({ transform }: { transform: ZoomTransform }) => {
      this.zoom.set(transform.k);
    });

  constructor() {
    afterRenderEffect((onCleanup) => {
      const canvas = this.canvas()?.nativeElement;
      if (!canvas) return;
      const svg = select(canvas);
      svg.call(this.navigation);
      this.navigation.transform(svg, zoomIdentity);
      onCleanup(() => {
        svg.on('.zoom', null);
      });
    });
    const destroy = inject(DestroyRef);
    afterNextRender(() => {
      const viewport = this.viewport().nativeElement;
      const sync = (): void => {
        const outerWidth = viewport.offsetWidth;
        if (!outerWidth) return;
        this.mode.set(outerWidth < 720 ? 'narrow' : 'wide');
      };
      const observer = new ResizeObserver(sync);
      observer.observe(viewport);
      sync();
      destroy.onDestroy(() => {
        observer.disconnect();
      });
    });
  }

  protected adjust(factor: number): void {
    const canvas = this.canvas()?.nativeElement;
    if (!canvas) return;
    if (factor) this.navigation.scaleBy(select(canvas), factor);
    else this.navigation.transform(select(canvas), zoomIdentity);
  }

  protected select(id: string): void {
    this.selected.update((current) => (current === id ? '' : id));
  }
  protected housed(node: FlowNode): number {
    return countResidents(this.plan(), [node.site]) - baseEcholings;
  }
  protected connected(id: string): boolean {
    return (
      !this.selected() ||
      this.selected() === id ||
      this.incoming().some((e) => e.from === id) ||
      this.outgoing().some((e) => e.to === id)
    );
  }
  protected title(node: FlowNode): string {
    const ui = this.ui();
    if (node.kind === 'housing')
      return ui.site(node.site) + ' · ' + ui.t('housing');
    if (node.kind === 'freight')
      return ui.item(node.item) + ' · ' + ui.t('shipping');
    return ui.item(node.item);
  }
  protected caption(id: string): string {
    const node = this.graph().nodes.find((n) => n.id === id);
    if (!node) return '';
    return (
      this.title(node) +
      (node.kind === 'housing' ? '' : ' · ' + this.ui().site(node.site))
    );
  }
}
