import sample from '/public/data/aef/gypsosia.json';

import type { Region } from './model';
import {
  researchPeople,
  researchPercent,
  researchPopulation,
} from './research';
import { assertRegion } from './validate';

describe('Gypsosia regional research', () => {
  let data: Region;

  beforeEach(() => {
    const raw: unknown = structuredClone(sample);
    assertRegion(raw);
    data = raw;
  });

  it('counts both jobs at every settlement, including reserved workers but excluding housing capacity', () => {
    const plan = data.presets[0].plan;
    const { rift, pillars, citadel } = plan.sites;
    rift.population = { echoling: 100, songseeker: 12 };
    pillars.population = { echoling: 0, songseeker: 0 };
    citadel.population = { echoling: 123, songseeker: 82 };
    rift.reserved = { ...rift.population };
    pillars.homes = { lodge: 200 };
    const people = researchPopulation(plan);
    expect(people).toBe(317);
    expect(researchPercent(data, people, 2)).toBe(150);
    expect(researchPercent(data, people, 3)).toBe(199.25);
  });

  it('fills unlocked channels in order up to the cap without rounding', () => {
    for (const [people, first, second, third] of [
      [0, 0, 0, 0],
      [1, 5, 5, 5],
      [19, 95, 95, 95],
      [20, 100, 100, 100],
      [21, 100, 100.5, 100.5],
      [119, 100, 149.5, 149.5],
      [120, 100, 150, 150],
      [121, 100, 150, 150.25],
      [319, 100, 150, 199.75],
      [320, 100, 150, 200],
      [Number.MAX_SAFE_INTEGER, 100, 150, 200],
    ]) {
      expect([1, 2, 3].map((level) => researchPercent(data, people, level)))
        .withContext(String(people))
        .toEqual([first, second, third]);
    }
  });

  it('inverts each reachable population step and the first thousandth above it', () => {
    for (const [level, cap] of [
      [1, 20],
      [2, 120],
      [3, 320],
    ]) {
      for (let n = 0; n <= cap; n++) {
        const milli =
          Math.min(n, 20) * 1500 +
          Math.min(Math.max(n - 20, 0), 100) * 150 +
          Math.max(n - 120, 0) * 75;
        expect(researchPeople(data, milli / 1000, level)).toBe(n);
        expect(researchPeople(data, (milli + 1) / 1000, level)).toBe(
          n === cap ? undefined : n + 1,
        );
      }
    }
    for (const target of [-0.001, 0.0001, 60.001, 1e6, Infinity, NaN])
      expect(researchPeople(data, target, 3)).toBeUndefined();
  });
});
