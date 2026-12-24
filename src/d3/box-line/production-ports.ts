import { Selection } from 'd3';

import { linkMaterial } from '~/flow/link';

import { num } from '../helpers';
import { BoxEdge, BoxNode } from './models';

export function inletPosition(e: BoxEdge): string {
  return `translate(${num(e.inlet?.x)},${num(e.inlet?.y)})`;
}

export function drawInlets(
  routes: Selection<SVGGElement, BoxEdge, SVGGElement, unknown>,
): void {
  routes
    .selectAll('circle')
    .data((e) => e.junctions ?? [])
    .join('circle')
    .attr('class', 'flow-fork')
    .classed('trunk-only', (p) => !!p.trunkOnly)
    .attr('cx', (p) => p.x)
    .attr('cy', (p) => p.y)
    .attr('r', 2.8);

  const ports = routes
    .filter((e) => !!e.inlet?.chip)
    .append('g')
    .attr('class', 'flow-port')
    .attr('transform', inletPosition)
    .attr('tabindex', 0)
    .attr('role', 'img');
  ports
    .append('title')
    .text(
      (e) =>
        `${e.sourceNode.name} → ${e.targetNode.name} · ${e[linkMaterial]?.name ?? ''} ${e.text}`,
    );
  ports
    .append('rect')
    .attr('width', (e) => num(e.inlet?.width) - 12)
    .attr('height', 19)
    .attr('y', -9.5)
    .attr('rx', 4);
  ports
    .append('svg')
    .attr('width', 16)
    .attr('height', 16)
    .attr('x', 3)
    .attr('y', -8)
    .attr('viewBox', (e) => e[linkMaterial]?.icon.viewBox ?? '')
    .append('image')
    .attr('href', (e) => e[linkMaterial]?.icon.file ?? '');
  // Keep the short arrow and the break mark visible when the feed is folded.
  const cut = ports
    .filter((e) => !!e.local)
    .append('g')
    .attr('class', 'flow-cut');
  cut
    .append('path')
    .attr('d', (e) => `M-12,4l3,-8 M-7,4l3,-8 M${num(e.inlet?.width) - 12},0h7`)
    .attr('stroke-width', 1.6);
  cut
    .append('path')
    .attr('d', (e) => `M${num(e.inlet?.width) - 8},-3.5l6,3.5 -6,3.5Z`)
    .attr('fill', 'currentColor');
}

export function drawProducts(
  nodes: Selection<SVGSVGElement, BoxNode, SVGGElement, unknown>,
): void {
  nodes
    .filter((d) => !!d.caption)
    .append('text')
    .attr('text-anchor', 'middle')
    .attr('class', 'flow-caption pointer-events-none')
    .attr('x', (d) => num(d.width) / 2)
    .attr('y', (d) => num(d.height) / 2 + 23)
    .text((d) => d.caption ?? '')
    .each(fit);
  const products = nodes.filter((d) => !!d.product);
  products
    .append('rect')
    .attr('class', 'flow-accent')
    .attr('x', 1)
    .attr('y', 2)
    .attr('width', 3)
    .attr('height', (d) => num(d.height) - 4);
  products
    .append('text')
    .attr('x', 46)
    .attr('y', (d) => num(d.height) / 2 - 3)
    .attr('class', 'flow-product-title pointer-events-none')
    .text((d) => d.name)
    .each(fit);
  products
    .append('text')
    .attr('x', 46)
    .attr('y', (d) => num(d.height) / 2 + 15)
    .attr('class', 'flow-product-rate pointer-events-none')
    .text((d) => d.text)
    .each(fit);
  nodes.select<SVGTextElement>('.flow-quantity').each(fit);
}

function fit(this: SVGTextElement, d: BoxNode): void {
  const width = num(d.width) - (d.product ? 54 : 6);
  if (this.getComputedTextLength() > width) {
    this.setAttribute('lengthAdjust', 'spacingAndGlyphs');
    this.setAttribute('textLength', String(width));
  }
}
