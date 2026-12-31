import type { Plan, Region } from './model';

/** Research uses all current residents, including those assigned to jobs. */
export function researchPopulation(plan: Plan): number {
  return Object.values(plan.sites).reduce(
    (n, { population }) => n + population.echoling + population.songseeker,
    0,
  );
}

/** Assume that residents fill the most productive unlocked channel first.
 * V53 shows 150% for 317 people at level 2 but does not show partial fills. */
export function researchPercent(
  data: Region,
  population: number,
  level: number,
): number {
  if (population <= 0) return 0;
  let points = 0;
  for (const { capacity, percent } of data.research.channels.slice(0, level)) {
    const people = Math.min(population, capacity);
    points += people * (percent * 100);
    population -= people;
  }
  return points / 100;
}

/** Minimum regional population for one fully operating lab. The validated
 * 120-second recipe yields exactly 1500, 150 or 75 thousandths/hour per person. */
export function researchPeople(
  data: Region,
  perHour: number,
  level: number,
): number | undefined {
  let remaining = Math.round(perHour * 1000);
  if (!Number.isFinite(perHour) || perHour < 0 || remaining / 1000 !== perHour)
    return;
  const lab = data.recipes.find((f) => f.research);
  if (!lab) return;
  const hourly = (3600 * lab.quantity) / lab.seconds;
  let population = 0;
  for (const { capacity, percent } of data.research.channels.slice(0, level)) {
    const rate = hourly * percent * 10;
    if (remaining <= capacity * rate)
      return population + Math.ceil(remaining / rate);
    population += capacity;
    remaining -= capacity * rate;
  }
  return;
}
