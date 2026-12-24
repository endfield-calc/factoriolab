import { FlowData } from '~/flow/flow-data';
import { Link, linkMaterial } from '~/flow/link';
import { Rational, rational } from '~/rational/rational';
import { Step } from '~/solver/step';

import { BaseId, regionOf } from './base-plan';
import { BasePlanRegion, BasePlanResult, WarehouseFlow } from './base-solver';

interface BaseFlowOptions {
  region: Readonly<Record<string, BasePlanRegion>>;
  label: (key: string) => string;
  rate: (amount: Rational) => string;
  build: (
    steps: Step[],
    region: BasePlanRegion,
    protectedItems: ReadonlySet<string>,
    scope: string,
  ) => FlowData;
  link: (
    item: string,
    rate: Rational,
    total: Rational,
    region: BasePlanRegion,
  ) => Pick<Link, 'text' | 'value' | 'color' | typeof linkMaterial>;
}

/** Join local production graphs at regional stock balances. All quantities are physical rates. */
export function buildBaseFlow(
  result: BasePlanResult,
  options: BaseFlowOptions,
): FlowData | null {
  if (result.resultType !== 'solved') return null;
  const flow: FlowData = { nodes: [], links: [] };
  const groups: string[] = [];
  const marker = (name: string): string => {
    let index = groups.indexOf(name);
    if (index === -1) index = groups.push(name) - 1;
    return String(index + 1);
  };
  const totals = new Map<string, Rational>();
  const warehouse = (region: string, item: string): string =>
    `warehouse|${region}|${item}`;
  const edges: {
    from: string;
    to: string;
    region: string;
    item: string;
    rate: Rational;
  }[] = [];
  const terminals = new Map<
    string,
    {
      region: string;
      item: string;
      amount: Rational;
      label: string;
      source?: string;
    }
  >();
  const addEdge = (
    from: string,
    to: string,
    region: string,
    item: string,
    rate: Rational,
  ): void => {
    if (!rate.gt(rational.zero)) return;
    edges.push({ from, to, region, item, rate });
    if (to.startsWith('warehouse|'))
      totals.set(to, (totals.get(to) ?? rational.zero).add(rate));
  };
  const scopeGraph = (
    scope: string,
    name: string,
    regionId: string,
    steps: Step[],
    movement: WarehouseFlow,
  ): void => {
    if (!steps.length) return;
    const boundary = new Set([
      ...Object.keys(movement.input),
      ...Object.keys(movement.output),
    ]);
    // The warehouse receives each delivery once, replacing the native terminal output.
    const internal = steps.map((step) =>
      step.itemId && boundary.has(step.itemId)
        ? { ...step, output: undefined, surplus: undefined }
        : step,
    );
    const local = options.build(
      internal,
      options.region[regionId],
      boundary,
      scope,
    );
    for (const node of local.nodes)
      flow.nodes.push({
        ...node,
        id: `${scope}|${node.id}`,
        stepId: `${scope}|${node.stepId}`,
        name: `${name} · ${node.name}`,
        sourceLabel: marker(name),
      });
    for (const link of local.links)
      flow.links.push({
        ...link,
        source: `${scope}|${link.source}`,
        target: `${scope}|${link.target}`,
      });
    for (const [id, amount] of Object.entries(movement.input))
      addEdge(
        warehouse(regionId, id),
        `${scope}|i|${id}`,
        regionId,
        id,
        amount,
      );
    for (const [id, amount] of Object.entries(movement.output))
      addEdge(
        `${scope}|i|${id}`,
        warehouse(regionId, id),
        regionId,
        id,
        amount,
      );
  };
  for (const [base, entry] of Object.entries(result.bases))
    scopeGraph(
      base,
      options.label('endfield.bases.names.' + base),
      regionOf(base as BaseId),
      entry.steps,
      entry.warehouse,
    );
  for (const [region, entry] of Object.entries(result.regions)) {
    const regionName = options.region[region].data.locationRecord[region].name;
    scopeGraph(
      'supply|' + region,
      regionName + ' · ' + options.label('endfield.bases.supply'),
      region,
      entry.supplySteps,
      entry.supplyWarehouse,
    );
    for (const [role, amounts] of [
      ['external', entry.external],
      ['final', entry.inventory],
    ] as const) {
      for (const [item, amount] of Object.entries(amounts)) {
        const id = `${role}|${region}|${item}`;
        terminals.set(id, {
          region,
          item,
          amount,
          label: 'endfield.bases.' + role,
        });
        const stock = warehouse(region, item);
        if (role === 'external') addEdge(id, stock, region, item, amount);
        else addEdge(stock, id, region, item, amount);
      }
    }
  }
  for (const { from, to, itemId, rate } of result.transfers) {
    const id = `transfer|${from}|${itemId}`;
    terminals.set(id, {
      region: to,
      item: itemId,
      amount: rate,
      label: 'endfield.bases.shipments',
      source: from,
    });
    addEdge(id, warehouse(to, itemId), to, itemId, rate);
  }
  for (const [id, amount] of totals) {
    const [, region, item] = id.split('|');
    terminals.set(id, {
      region,
      item,
      amount,
      label: 'endfield.bases.warehouse',
    });
  }
  for (const [
    id,
    { region, item, amount, label, source = region },
  ] of terminals) {
    const data = options.region[region].data;
    const icon = data.iconRecord.item[item];
    const title = `${data.locationRecord[source]?.name ?? source} · ${options.label(label)}`;
    flow.nodes.push({
      id,
      stepId: id,
      name: `${title} · ${data.itemRecord[item].name}`,
      sourceLabel: marker(title),
      icon,
      color: icon.color,
      text: options.rate(amount),
    });
  }
  for (const { from, to, region, item, rate } of edges) {
    const total = totals.get(warehouse(region, item)) ?? rate;
    flow.links.push({
      source: from,
      target: to,
      ...options.link(item, rate, total, options.region[region]),
    });
  }
  return flow.nodes.length ? { ...flow, groups } : null;
}
