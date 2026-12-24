import { curveBasis, curveNatural, line } from 'd3';

import { coalesce } from '~/utils/nullish';

import { num } from '../helpers';
import { BoxEdge, BoxNode } from './models';

export function boxEdgeLine(
  offset: number,
  forceLtr = false,
): (e: BoxEdge) => string | null {
  return (e: BoxEdge): string | null => {
    const generator = line();
    if (e.section) {
      if (forceLtr && e.inlet) {
        // Rates belong beside the consumer, never on a shared trunk.
        const { x, y, width, reverse } = e.inlet;
        const icon = e.inlet.chip ? 20 : 0;
        return generator([
          [x + (reverse ? 10 : icon), y],
          [x + width - (reverse ? 0 : 10), y],
        ]);
      }
      const { startPoint, bendPoints = [], endPoint } = e.section;
      const points = [startPoint, ...bendPoints, endPoint].map(
        ({ x, y }): [number, number] => [x, y],
      );
      // Keep the rate on one straight segment, clear of bends and arrowheads.
      if (forceLtr) {
        let longest = 0;
        let end = 1;
        for (let i = 1; i < points.length; i++) {
          const [x, y] = points[i];
          const length = Math.hypot(x - points[i - 1][0], y - points[i - 1][1]);
          if (length > longest) {
            longest = length;
            end = i;
          }
        }
        const a = points[end - 1];
        const b = points[end];
        // Extend only the invisible text path around its midpoint. A short
        // return loop can otherwise clip digits at either end of the rate.
        const width = (e.text?.length ?? 0) * 6;
        if (longest > 0 && longest < width) {
          const extra = (width - longest) / (2 * longest);
          for (const axis of [0, 1]) {
            const delta = (b[axis] - a[axis]) * extra;
            a[axis] -= delta;
            b[axis] += delta;
          }
        }
        return generator(
          a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]) ? [b, a] : [a, b],
        );
      }
      const last = points.length - 1;
      points[last] = getOffset(points[last], points[last - 1], offset);
      return generator(points);
    }

    if (e.sourceNode === e.targetNode)
      return generator.curve(curveBasis)(getLoop(e, offset, forceLtr));

    const source = getNodePoint(e.sourceNode);
    const target = getNodePoint(e.targetNode);
    const arc = e.bidi ? getArcPoint(source, target, e.sourceNode) : undefined;
    const start = getIntersect(arc ?? target, source, e.sourceNode);
    const end = getEndPoint(arc ?? source, target, e, offset);
    const points = arc ? [start, arc, end] : [start, end];
    if (forceLtr && end[0] < start[0]) points.reverse();

    const fn = e.bidi ? generator.curve(curveNatural) : generator;
    return fn(points);
  };
}

function getArcPoint(
  source: [number, number],
  target: [number, number],
  node: BoxNode,
): [number, number] {
  const [x0, y0] = source;
  const [x2, y2] = target;
  const x1 = (x0 + x2) / 2;
  const y1 = (y0 + y2) / 2;
  const dx = x2 - x0;
  const dy = y2 - y0;
  // Opposite flows bend to opposite sides, including on horizontal rows.
  const scale = (num(node.width) * 0.75) / (Math.hypot(dx, dy) || 1);
  return [x1 + dy * scale, y1 - dx * scale];
}

function getLoop(
  e: BoxEdge,
  offset: number,
  forceLtr: boolean,
): [number, number][] {
  const width = num(e.sourceNode.width);
  const height = num(e.sourceNode.height);
  const source: [number, number] = [
    num(e.sourceNode.x) + width - 1,
    num(e.sourceNode.y) + 1,
  ];
  const target: [number, number] = [
    num(e.sourceNode.x) + 1,
    num(e.sourceNode.y) + 1,
  ];
  const step1: [number, number] = [
    source[0] + width / 2,
    source[1] - height / 2,
  ];
  const step2: [number, number] = [
    target[0] - width / 2,
    target[1] - height / 2,
  ];
  const end = getOffset(target, step2, offset);
  const result = [source, step1, step2, end];
  if (forceLtr) result.reverse();
  return result;
}

function getEndPoint(
  source: [number, number],
  target: [number, number],
  e: BoxEdge,
  offset: number,
): [number, number] {
  const intersect = getIntersect(source, target, e.targetNode);
  return getOffset(intersect, source, offset);
}

export function getOffset(
  intersect: [number, number],
  source: [number, number],
  offset: number,
): [number, number] {
  const [ox, oy] = intersect;
  const [x0, y0] = source;
  const vx = x0 - ox;
  const vy = y0 - oy;
  const m = Math.sqrt(vx * vx + vy * vy);
  if (m === 0) return intersect;
  const ux = vx / m;
  const uy = vy / m;
  const nx = ox + ux * offset;
  const ny = oy + uy * offset;
  return [nx, ny];
}

export function getIntersect(
  source: [number, number],
  target: [number, number],
  node: BoxNode,
): [number, number] {
  const [ox, oy] = source;
  const [x0, y0] = target;
  const vx = ox - x0;
  const vy = oy - y0;

  const dx = vx > 0 ? 1 : -1;
  const ex = x0 + (dx * (coalesce(node.width, 0) - 2)) / 2;
  const dy = vy > 0 ? 1 : -1;
  const ey = y0 + (dy * (coalesce(node.height, 0) - 2)) / 2;
  if (vx === 0) return [x0, ey];
  if (vy === 0) return [ex, y0];
  const tx = (ex - x0) / vx;
  const ty = (ey - y0) / vy;

  if (tx <= ty) return [ex, y0 + tx * vy];
  return [x0 + ty * vx, ey];
}

function getNodePoint(node: BoxNode): [number, number] {
  return [getNodeValue(node, 'x'), getNodeValue(node, 'y')];
}

function getNodeValue(node: BoxNode, type: 'x' | 'y'): number {
  const value = coalesce(node[type], 0);
  const diam = type === 'x' ? node.width : node.height;
  const offset = coalesce(diam, 0) / 2;
  return value + offset;
}

/** Move the connection with the node while keeping each inlet horizontal. */
export function moveBoxEdge(
  e: BoxEdge,
  node: BoxNode,
  dx: number,
  dy: number,
): void {
  const { section, inlet } = e;
  if (!section || !inlet) return;
  const { startPoint: start, endPoint: end } = section;
  if (e.sourceNode === node) {
    start.x += dx;
    start.y += dy;
  }
  if (e.targetNode === node) {
    end.x += dx;
    end.y += dy;
    inlet.x += dx;
    inlet.y += dy;
  }

  const direction = inlet.reverse ? -1 : 1;
  const from = start.x + direction * 10;
  const to = end.x - direction * (inlet.width + 10);
  const bends = section.bendPoints;
  if (
    bends?.length &&
    (to - from) * direction >= 0 &&
    (bends[0].x - from) * direction >= 0 &&
    (to - bends[bends.length - 1].x) * direction >= 0
  ) {
    bends[0].y = start.y;
    bends[bends.length - 1].y = end.y;
  } else if ((to - from) * direction >= 0) {
    const x = (from + to) / 2;
    section.bendPoints = [
      { x, y: start.y },
      { x, y: end.y },
    ];
  } else {
    // A dragged card can pass its feeder. Turn between the rows, or
    // above both nodes when their vertical spans overlap.
    const [upper, lower] =
      num(e.sourceNode.y) < num(e.targetNode.y)
        ? [e.sourceNode, e.targetNode]
        : [e.targetNode, e.sourceNode];
    const bottom = num(upper.y) + num(upper.height);
    const y =
      bottom < num(lower.y) ? (bottom + num(lower.y)) / 2 : num(upper.y) - 10;
    section.bendPoints = [
      { x: from, y: start.y },
      { x: from, y },
      { x: to, y },
      { x: to, y: end.y },
    ];
  }
}
