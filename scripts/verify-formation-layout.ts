import { strict as assert } from 'node:assert';

import { minimumFormationForges } from '../src/solver/formation-packing.ts';

type FieldCounts = readonly number[];
const projections = (counts: FieldCounts): number =>
  counts.reduce((total, count, index) => total + count * (index + 1), 0);

interface Boundary {
  counts: number[];
  empty: number;
}
interface Band {
  left: number;
  right: number;
  emptyLeft: number;
  emptyRight: number;
  furnaces: number;
}
interface Transition {
  next: Boundary;
  consumed: FieldCounts;
  fields: number;
  furnaces: number;
}

const width = 3;
const powers = [1, 3, 9];
const blank: Boundary = { counts: [0, 0, 0], empty: 0 };

/** A band contains the furnace locations between two columns of projection fields. */
function buildBands(): Band[] {
  let bands: Band[] = [
    { left: 0, right: 0, emptyLeft: 0, emptyRight: 0, furnaces: 0 },
  ];
  for (let y = -1; y < width; y++) {
    const sides: [number, number, number][] = [];
    // The active end points to its field. A single-use furnace points its second port at an empty field.
    for (const row of [y, y + 1]) {
      if (row < 0 || row >= width) continue;
      const cover = powers[row];
      const other = row === y ? y + 1 : y;
      for (const side of [0, 1]) {
        // Horizontal pair: either both ports work, or the facing field stays empty.
        sides.push([
          side === 0 ? cover : 0,
          side === 1 ? cover : 0,
          1 << (row + (side === 0 ? width : 0)),
        ]);
        // Vertical single-use furnace: the other port lies above or below this field.
        sides.push([
          side === 0 ? cover : 0,
          side === 1 ? cover : 0,
          other < 0 || other >= width ? 0 : 1 << (other + side * width),
        ]);
      }
      sides.push([cover, cover, 0]);
    }
    if (y >= 0 && y + 1 < width)
      sides.push(
        [powers[y] + powers[y + 1], 0, 0],
        [0, powers[y] + powers[y + 1], 0],
      );
    const next = new Map<string, Band>();
    for (const band of bands) {
      save(band);
      for (const [left, right, empty] of sides) {
        save({
          left: band.left + left,
          right: band.right + right,
          emptyLeft: band.emptyLeft | (empty & 7),
          emptyRight: band.emptyRight | (empty >> width),
          furnaces: band.furnaces + 1,
        });
      }
    }
    bands = [...next.values()];

    function save(band: Band): void {
      if (
        conflicts(band.left, band.emptyLeft) ||
        conflicts(band.right, band.emptyRight)
      )
        return;
      const key = [band.left, band.right, band.emptyLeft, band.emptyRight].join(
        ',',
      );
      if ((next.get(key)?.furnaces ?? Infinity) > band.furnaces)
        next.set(key, band);
    }
  }
  return bands;
}

function conflicts(cover: number, empty: number): boolean {
  return powers.some(
    (power, row) =>
      (empty & (1 << row)) !== 0 && Math.floor(cover / power) % 3 > 0,
  );
}

const bands = buildBands();
const transitions = new Map<string, Transition[]>();

function boundaryKey(boundary: Boundary): string {
  return `${boundary.counts.join(',')}:${boundary.empty}`;
}

/** Once the two neighboring bands are known, each field's projection depth is fixed. */
function nextBands(from: Boundary): Transition[] {
  const key = boundaryKey(from);
  const cached = transitions.get(key);
  if (cached) return cached;
  const options = new Map<string, Transition>();
  for (const { left, right, emptyLeft, emptyRight, furnaces } of bands) {
    const totals = from.counts.map(
      (count, row) => count + (Math.floor(left / powers[row]) % 3),
    );
    if (
      totals.some(
        (total, row) => total && (from.empty | emptyLeft) & (1 << row),
      )
    )
      continue;
    if (!from.empty && !right && !totals.some(Boolean)) continue;
    const consumed: [number, number, number, number] = [0, 0, 0, 0];
    for (const total of totals) if (total) consumed[total - 1]++;
    const next = {
      counts: powers.map((power) => Math.floor(right / power) % 3),
      empty: emptyRight,
    };
    const step: Transition = {
      next,
      consumed,
      fields: consumed.reduce((sum, count) => sum + count, 0),
      furnaces,
    };
    const id = consumed.join(',') + '/' + boundaryKey(next);
    if ((options.get(id)?.furnaces ?? Infinity) > furnaces)
      options.set(id, step);
  }
  const result = [...options.values()].sort(
    (a, b) => b.fields - a.fields || a.furnaces - b.furnaces,
  );
  transitions.set(key, result);
  return result;
}

function sharedLowerBound(from: Boundary, ports: number): number {
  return Math.ceil(
    (ports - from.counts.reduce((sum, count) => sum + count, 0)) / 2,
  );
}

/** Return a realizable upper bound, requiring an extendable four-deep row for the large cases. */
function stripUpperBound(
  counts: FieldCounts,
  target: number,
  extendable: boolean,
  cache: Map<string, number>,
): number {
  return visit(blank, counts, projections(counts), extendable, target);

  function visit(
    from: Boundary,
    remaining: FieldCounts,
    ports: number,
    needsLoop: boolean,
    lower: number,
  ): number {
    if (!ports) return from.counts.some(Boolean) || needsLoop ? Infinity : 0;
    const fromKey = boundaryKey(from);
    const options = nextBands(from);
    if (
      needsLoop &&
      options.some(
        (s) =>
          s.fields >= 1 &&
          s.fields <= 2 &&
          s.fields === s.consumed[3] &&
          s.furnaces === 2 * s.fields &&
          boundaryKey(s.next) === fromKey,
      )
    )
      needsLoop = false;
    const key = `${fromKey}/${remaining.join(',')}/${String(needsLoop)}`;
    const known = cache.get(key);
    if (known !== undefined) return known;
    let best = Infinity;
    for (const step of options) {
      if (step.consumed.some((n, i) => n > remaining[i])) continue;
      const nextPorts = ports - projections(step.consumed);
      const bound = sharedLowerBound(step.next, nextPorts);
      if (step.furnaces + bound >= best) continue;
      const rest = remaining.map((n, i) => n - step.consumed[i]);
      best = Math.min(
        best,
        step.furnaces + visit(step.next, rest, nextPorts, needsLoop, bound),
      );
      if (best === lower) break;
    }
    cache.set(key, best);
    return best;
  }
}

/** A long four-projection row can lend its four open ends to one- and two-projection fields. */
function cappedRowUpperBound([one, two, three, four]: FieldCounts): number {
  const third =
    3 * Math.ceil(three / 2) +
    (three > 0 && three < 8 && three % 2 === 0 ? 1 : 0);
  if (!four) return Math.ceil(one / 2) + 2 * Math.ceil(two / 2) + third;
  let best = Infinity;
  for (let double = 0; double <= Math.min(2, two); double++) {
    const single = Math.min(one, 4 - 2 * double);
    const cost =
      2 * four +
      2 +
      Math.ceil((one - single) / 2) +
      2 * Math.ceil((two - double) / 2);
    best = Math.min(best, cost);
  }
  return best + third;
}

function verify(): void {
  let reductions = 0;
  let layouts = 0;
  for (let a = 0; a <= 20; a++) {
    for (let b = 0; b <= 20; b++)
      for (let c = 0; c <= 20; c++)
        for (let d = 0; d <= 20; d++) {
          const counts = [a, b, c, d];
          const forges = minimumFormationForges(counts);
          assert.ok(
            b + c + 2 * d <= 2 * Math.floor(forges / 2),
            String(counts),
          );
          if (forges >= 2) {
            assert.ok(forges - 2 * d >= 2, String(counts));
            assert.ok(
              8 * forges - 4 * b - 11 * c - 16 * d >= 8,
              String(counts),
            );
          }
          const seed = counts.map((n, i) =>
            Math.min(n, [4, 4, 14, 12][i] + (n % 2)),
          );
          assert.equal(
            forges - minimumFormationForges(seed),
            (projections(counts) - projections(seed)) / 2,
            String(counts),
          );
          reductions++;
        }
  }
  for (let a = 0; a <= 5; a++) {
    const memo = new Map<string, number>();
    for (let b = 0; b <= 5; b++)
      for (let c = 0; c <= 21; c++)
        for (let d = 0; d <= 13; d++) {
          const counts = [a, b, c, d];
          const expected = minimumFormationForges(counts);
          if (cappedRowUpperBound(counts) !== expected)
            assert.equal(
              stripUpperBound(counts, expected, d >= 12, memo),
              expected,
              String(counts),
            );
          layouts++;
        }
  }
  console.log(
    `Verified ${reductions} reductions and ${layouts} realizable layouts.`,
  );
}

verify();
