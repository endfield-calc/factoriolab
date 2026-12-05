/** Minimum split furnaces for the counts of fields needing one through four projections. */
export function minimumFormationForges([
  one,
  two,
  three,
  four,
]: readonly number[]): number {
  const total = one + 2 * two + 3 * three + 4 * four;
  if (!total) return 0;

  // Shared ports join opposite checkerboard colors. In an optimal split,
  // opposite count differences can cancel equal weights in pairs.
  const counts = [one, two, three, four].map((count) =>
    Math.min(count, 20 - (count % 2)),
  );
  const ports = counts.reduce((sum, count, i) => sum + (i + 1) * count, 0);
  const half = Math.floor(ports / 2);
  const mask = (1n << BigInt(half + 1)) - 1n;
  let sums = 1n;
  for (const [i, count] of counts.entries()) {
    let remaining = count;
    for (let batch = 1; remaining > 0; batch *= 2) {
      const used = Math.min(remaining, batch);
      sums = (sums | (sums << BigInt(used * (i + 1)))) & mask;
      remaining -= used;
    }
  }
  let smaller = half;
  while ((sums & (1n << BigInt(smaller))) === 0n) smaller--;
  const checkerboard = ports - 2 * smaller;

  // Four-projection fields share in straight rows. The two ends have four ports
  // to cover, and each lower field can share at most two of them.
  let singles = four ? Math.max(0, 4 - one - 2 * two - 2 * three) : 0;
  if (one === 0 && two === 0) {
    // Four exterior corners need eight balanced gaps in the projection lattice.
    // An odd region count needs four additional gaps on one checkerboard color.
    if (total % 2 === 0) {
      if (three < 8 || ((three + four) % 2 !== 0 && three < 12))
        singles = Math.max(singles, 2);
    } else if (three < 7 || (three === 7 && four % 2 === 0)) {
      singles = Math.max(singles, 3);
    }
  } else if (
    total % 2 === 0 &&
    // A lone low-degree field can relieve only the gaps of one path into the loop.
    ((one === 1 &&
      two === 0 &&
      (three < 7 || (three === 7 && four % 2 === 0))) ||
      (one === 0 &&
        two === 1 &&
        (three < 6 || (three === 6 && four % 2 === 0))))
  ) {
    singles = Math.max(singles, 2);
  }

  // Small lattice arrangements attain this bound. Separate pairs and loops
  // cover further low fields, and repeating a column extends the four-projection rows.
  return Math.ceil((total + Math.max(checkerboard, singles)) / 2);
}
