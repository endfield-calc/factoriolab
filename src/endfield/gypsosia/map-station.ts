import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
} from '@angular/core';

import type { FlowNode } from './goal-flow';
import type { GoalLabels } from './goal-labels';
import type { MapZone } from './map-layout';
import type { People } from './model';

@Component({
  selector: 'g[lab-map-station]',
  templateUrl: './map-station.html',
  styleUrl: './map-station.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MapStation {
  protected readonly Math = Math;
  readonly zone = input.required<MapZone>();
  readonly ui = input.required<GoalLabels>();
  readonly residents = input.required<People>();
  readonly selected = input('');
  readonly connected = input.required<ReadonlySet<string>>();
  readonly compact = input(false);
  readonly pick = output<string>();

  protected readonly origin = computed(() => {
    const { height, site, chart } = this.zone();
    const orders = 32 * Math.ceil(site.local.length / 2);
    return (height + 56 - orders - chart.height) / 2;
  });
  protected readonly people = computed(() => {
    const l = this.ui(),
      p = this.residents();
    return (
      l.t('echoling') +
      ' ' +
      l.number(p.echoling) +
      '   ' +
      l.t('songseeker') +
      ' ' +
      l.number(p.songseeker)
    );
  });
  protected readonly links = computed(() => {
    const id = this.selected();
    return this.zone().chart.links.filter(
      (w) => w.edge.from === id || w.edge.to === id,
    );
  });
  protected readonly related = computed(() => {
    const ids = new Set([this.selected()]);
    for (const { edge } of this.links()) {
      ids.add(edge.from);
      ids.add(edge.to);
    }
    return ids;
  });
  protected readonly steps = computed(() => {
    const l = this.ui();
    return this.zone().chart.steps.map(({ node, width, x, y }) => {
      const name = l.item(node.item);
      const amount =
        node.kind === 'housing'
          ? '× ' + l.number(node.amount)
          : l.rate(node.item, node.amount);
      const source = node.freight
        ? l.site(node.freight.from) + ' → ' + l.site(node.site)
        : l.site(node.site);
      const machine = node.line
        ? l.machine(node.line.recipe.machine) +
          ' × ' +
          l.number(node.line.count)
        : '';
      let first = name,
        second = '';
      if (!l.zh && name.length * 7 > width) {
        const breaks = Array.from(name.matchAll(/ /g), (m) => m.index);
        const split = breaks.sort(
          (a, b) =>
            Math.abs(a - name.length / 2) - Math.abs(b - name.length / 2),
        )[0];
        if (split) {
          first = name.slice(0, split);
          second = name.slice(split + 1);
        }
      }
      return {
        x,
        y,
        width,
        node,
        first,
        second,
        amount,
        desc: [source, name, amount, machine].filter(Boolean).join(' · '),
      };
    });
  });

  protected fit(text: string, width: number): number | null {
    const estimate = Array.from(text).reduce(
      (sum, c) => sum + (c.charCodeAt(0) > 255 ? 14 : 8),
      0,
    );
    return estimate > width ? width : null;
  }
  protected quantity(node: FlowNode): string {
    return node.line ? '×' + this.ui().number(node.line.count) : '↘';
  }
}
