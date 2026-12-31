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
  linkedSignal,
  signal,
  viewChild,
} from '@angular/core';
import {
  faArrowsToCircle,
  faCompress,
  faExpand,
  faMagnifyingGlassMinus,
  faMagnifyingGlassPlus,
  faXmark,
} from '@fortawesome/free-solid-svg-icons';
import { select, zoomIdentity, type ZoomTransform } from 'd3';

import { Button } from '~/components/button/button';
import { flowZoom } from '~/d3/flow-zoom';

import type { Budget } from './budget';
import type { GoalFlow } from './goal-flow';
import type { GoalLabels } from './goal-labels';
import type { Goals } from './goals';
import { type MapAmount, mapData, type MapTruck } from './map-data';
import { mapLayout, siteHeight } from './map-layout';
import { siteWidth } from './map-production';
import { MapStation } from './map-station';
import type { Plan } from './model';

@Component({
  selector: 'lab-gypsosia-map',
  imports: [Button, MapStation],
  templateUrl: './region-map.html',
  styleUrls: ['./region-map.css', './map-shipping.css', './truck-colors.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RegionMap {
  readonly ui = input.required<GoalLabels>();
  readonly goals = input.required<Goals>();
  readonly plan = input.required<Plan>();
  readonly ledger = input.required<Budget>();
  readonly graph = input.required<GoalFlow>();
  protected readonly icons = {
    faArrowsToCircle,
    faExpand,
    faCompress,
    faMagnifyingGlassMinus,
    faMagnifyingGlassPlus,
    faXmark,
  };
  protected readonly Math = Math;
  protected readonly contours = [
    0.7, 0.76, 0.8, 0.86, 0.97, 1, 1.12, 1.2, 1.32, 1.4, 1.5,
  ];
  protected readonly slots = [0, 1, 2, 3, 4, 5, 6, 7];
  protected readonly full = signal(false);
  private readonly narrow = signal(false);
  protected readonly compact = computed(() => this.narrow() && !this.full());
  private readonly region = computed(() => this.ui().data);
  protected readonly data = computed(() =>
    mapData(
      this.region(),
      this.goals(),
      this.plan(),
      this.ledger(),
      this.graph(),
    ),
  );
  protected readonly layout = computed(() =>
    mapLayout(this.data(), this.compact(), !this.ui().zh),
  );
  protected readonly hasLocalGoals = computed(() =>
    this.data().sites.some((s) => s.local.length),
  );
  protected readonly selected = signal('');
  protected readonly connected = computed(() => {
    const id = this.selected();
    const routes = this.data().trucks.filter(
      (t) => id === 'vehicle/' + String(t.truck) || t.stops.includes(id),
    );
    return {
      trucks: new Set(routes.map((t) => t.truck)),
      steps: new Set(routes.flatMap((t) => t.stops)),
    };
  });
  protected readonly chosen = linkedSignal(() => {
    const open = this.data().sites.filter((s) => s.open);
    return open.reduce((a, b) => (a.nodes.length >= b.nodes.length ? a : b)).id;
  });
  protected readonly local = computed(() => {
    const zones = this.layout().zones;
    const z = zones.find((zone) => zone.site.id === this.chosen()) ?? zones[0];
    return {
      ...z,
      x: 0,
      y: 0,
      width: siteWidth,
      height: siteHeight(z.site, z.chart),
    };
  });
  protected readonly breakdownItem = signal('dust');
  protected readonly details = computed(() => {
    const id = this.selected(),
      l = this.ui(),
      g = this.graph();
    const { sites, trucks, outputs } = this.data();
    const site = sites.find((s) => s.id === id);
    const options = site?.contribution ?? outputs;
    // A long list of per-site contributions can displace the whole diagram
    // in fullscreen. Keep each output and its corresponding shares together.
    if (
      (site?.open || id === 'region') &&
      (options.length > 4 || (this.full() && this.narrow()))
    ) {
      const item =
        options.find((a) => a.item === this.breakdownItem())?.item ??
        options[0].item;
      const share = (name: string, amounts: MapAmount[]): string =>
        name +
        ' · ' +
        l.rate(item, amounts.find((a) => a.item === item)?.amount ?? 0);
      return {
        title: site
          ? l.site(site.id) + ' · ' + l.t('mapContribution')
          : l.t('regional'),
        options,
        item,
        rows: site
          ? [share(l.t('regional'), outputs)]
          : sites
              .filter((s) => s.open)
              .map((s) => share(l.site(s.id), s.contribution)),
      };
    }
    if (site)
      return {
        title: l.site(site.id),
        rows: [
          l.t('mapContribution') + ' · ' + this.amounts(site.contribution),
        ],
      };
    const t = trucks.find((r) => id === 'vehicle/' + String(r.truck));
    if (t)
      return {
        title: l.t('truckNumber', { n: t.truck }),
        rows: [this.vehicle(t)],
      };
    if (id === 'region')
      return {
        title: l.t('regional'),
        rows: sites
          .filter((s) => s.open)
          .map((s) => l.site(s.id) + ' · ' + this.amounts(s.contribution)),
        outputs,
      };
    const node = g.nodes.find((n) => n.id === id);
    if (!node) return;
    const rows: string[] = [];
    if (node.line)
      rows.push(
        l.machine(node.line.recipe.machine) + ' × ' + l.number(node.line.count),
      );
    if (node.freight)
      rows.push(l.site(node.freight.from) + ' → ' + l.site(node.freight.to));
    for (const e of g.edges) {
      if (e.from !== id && e.to !== id) continue;
      const source = e.from !== id;
      const other = g.nodes.find((n) => n.id === (source ? e.from : e.to));
      if (!other) continue;
      const label = other.freight
        ? l.site(source ? other.freight.from : other.freight.to)
        : other.kind === 'delivery'
          ? l.t('delivered')
          : l.item(other.item);
      const item = l.item(e.item);
      const flow = label === item ? label : label + ' · ' + item;
      rows.push((source ? '← ' : '→ ') + flow + ' ' + l.rate(e.item, e.amount));
    }
    const amount =
      node.kind === 'housing'
        ? '× ' + l.number(node.amount)
        : l.rate(node.item, node.amount);
    return {
      title: l.site(node.site) + ' · ' + l.item(node.item) + ' ' + amount,
      rows,
    };
  });

  private readonly canvas =
    viewChild.required<ElementRef<SVGSVGElement>>('canvas');
  private readonly frame = viewChild.required<ElementRef<HTMLElement>>('frame');
  protected readonly zoom = signal(1);
  protected readonly canExpand = document.fullscreenEnabled;
  private readonly navigation = flowZoom()
    .duration(0)
    .scaleExtent([0.6, 5])
    .on('zoom.scale', ({ transform }: { transform: ZoomTransform }) => {
      this.zoom.set(transform.k);
    });

  constructor() {
    const destroy = inject(DestroyRef);
    afterNextRender(() => {
      const frame = this.frame().nativeElement;
      const sync = (): void => {
        // Keep the exit control and zoomable diagram when rotating in fullscreen.
        this.full.set(document.fullscreenElement === frame);
        if (frame.clientWidth) this.narrow.set(frame.clientWidth < 780);
      };
      const observer = new ResizeObserver(sync);
      observer.observe(frame);
      frame.addEventListener('fullscreenchange', sync);
      sync();
      destroy.onDestroy(() => {
        observer.disconnect();
        frame.removeEventListener('fullscreenchange', sync);
      });
    });
    afterRenderEffect((onCleanup) => {
      if (this.compact()) return;
      const svg = select(this.canvas().nativeElement);
      svg.call(this.navigation);
      this.navigation.transform(svg, zoomIdentity);
      onCleanup(() => {
        svg.on('.zoom', null);
        svg.selectChildren('g').attr('transform', null);
      });
    });
  }

  protected adjust(factor: number): void {
    const svg = select(this.canvas().nativeElement);
    if (factor) this.navigation.scaleBy(svg, factor);
    else this.navigation.transform(svg, zoomIdentity);
  }

  protected expand(): void {
    const el = this.frame().nativeElement;
    const action = this.full()
      ? document.exitFullscreen()
      : el.requestFullscreen();
    void action.catch(() => {
      this.full.set(document.fullscreenElement === el);
    });
  }

  protected clear(): void {
    this.selected.set('');
  }
  protected pick(id: string, site?: string): void {
    if (site) this.chosen.set(site);
    this.selected.update((old) => (old === id ? '' : id));
  }
  protected selectTruck(t: MapTruck): void {
    this.pick('vehicle/' + String(t.truck), t.to);
  }
  protected vehicle(t: MapTruck): string {
    const l = this.ui();
    return [
      l.site(t.from) + ' → ' + l.site(t.to),
      l.item(t.item) + ' ' + l.rate(t.item, t.rate),
      l.t('slotUse', { used: t.slots, total: t.capacity }),
      l.t('mapTrip', {
        n: t.slots * l.data.trade.slotSize,
        seconds: t.seconds,
      }),
    ].join(' · ');
  }
  protected amounts(lines: MapAmount[]): string {
    const l = this.ui();
    return lines
      .map((d) => l.item(d.item) + ' ' + l.rate(d.item, d.amount))
      .join(' · ');
  }
}
