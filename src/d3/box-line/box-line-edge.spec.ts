import {
  boxEdgeLine,
  getIntersect,
  getOffset,
  moveBoxEdge,
} from './box-line-edge';
import { BoxEdge } from './models';

describe('boxEdgeLine', () => {
  it('keeps arrows outside the inlet when a dragged card passes the last bend', () => {
    for (const reverse of [false, true]) {
      const sign = reverse ? -1 : 1;
      const edge = {
        sourceNode: { y: 12, height: 58 },
        targetNode: { y: 112, height: 58 },
        inlet: { x: reverse ? -192 : 122, width: 70, y: 41, reverse },
        section: {
          startPoint: { x: 90 * sign, y: 41 },
          endPoint: { x: 192 * sign, y: 41 },
        },
      } as BoxEdge;
      moveBoxEdge(edge, edge.targetNode, -100 * sign, 100);
      const bends = edge.section!.bendPoints!;
      expect(bends[0].x * sign).toBeGreaterThan(90);
      expect(bends[bends.length - 1].x * sign).toBeLessThan(22);
      expect(boxEdgeLine(5)(edge)).toContain(`L${87 * sign},141`);
    }
  });

  it('follows the layout bends and labels the longest straight segment', () => {
    const edge = {
      section: {
        startPoint: { x: 60, y: 5 },
        bendPoints: [{ x: 10, y: 5 }],
        endPoint: { x: 10, y: 25 },
      },
    } as any;
    expect(boxEdgeLine(5)(edge)).toBe('M60,5L10,5L10,20');
    expect(boxEdgeLine(0, true)(edge)).toBe('M10,5L60,5');
  });

  it('extends only the label path on short routed edges', () => {
    const edge = {
      text: '1234/m',
      section: { startPoint: { x: 0, y: 0 }, endPoint: { x: 12, y: 0 } },
    } as any;
    expect(boxEdgeLine(0, true)(edge)).toBe('M-12,0L24,0');
    expect(boxEdgeLine(5)(edge)).toBe('M0,0L7,0');
  });

  it('separates horizontal return flows after a group changes the layout', () => {
    const left = { id: 'a', x: 0, y: 0, width: 38, height: 38 };
    const right = { ...left, id: 'b', x: 90 };
    const draw = boxEdgeLine(5);
    for (const [sourceNode, targetNode] of [
      [left, right],
      [right, left],
    ]) {
      const path = draw({ sourceNode, targetNode, bidi: true } as any);
      expect(path).not.toContain('NaN');
      expect(path).toContain(sourceNode === left ? '-9.5' : '47.5');
    }
  });

  it('should handle forceLtr', () => {
    expect(
      boxEdgeLine(
        0,
        true,
      )({
        width: 10,
        sourceNode: { id: 'source', x: 2 },
        targetNode: { id: 'target', x: 1 },
      } as any),
    ).toEqual('M0,0L3,0');
  });
});

describe('getOffset', () => {
  it('should return the intersect if m === 0', () => {
    expect(getOffset([0, 0], [0, 0], 0)).toEqual([0, 0]);
  });
});

describe('getIntersect', () => {
  it('should handle vx === 0', () => {
    expect(getIntersect([0, 0], [0, 0], {} as any)).toEqual([0, 1]);
  });

  it('should tx > ty', () => {
    expect(getIntersect([0, 0], [5, 1], {} as any)).toEqual([10, 2]);
  });
});
