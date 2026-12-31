import {
  faPeopleGroup,
  faTruck,
  type IconDefinition,
} from '@fortawesome/free-solid-svg-icons';

import {
  type IconData,
  parseIcon,
  parseIconData,
} from '~/data/schema/icon-data';
import type { FlowData } from '~/flow/flow-data';
import { linkMaterial } from '~/flow/link';
import type { Node } from '~/flow/node';
import {
  type FlowSettings,
  initialFlowSettings,
} from '~/state/preferences/flow-settings';

import type { FlowNode, GoalFlow } from './goal-flow';
import type { GoalLabels } from './goal-labels';
import { isFreeGoal, isPeople } from './goals';

function symbolIcon(symbol: IconDefinition): IconData {
  const [w, h, , , path] = symbol.icon;
  const d = Array.isArray(path) ? path.join(' ') : path;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 ${w} ${h}"><path fill="#ffe032" d="${d}"/></svg>`;
  return parseIconData(
    parseIcon({ id: symbol.iconName, x: 0, y: 0, color: '#ffe032' }),
    'data:image/svg+xml,' + encodeURIComponent(svg),
  );
}

const population = symbolIcon(faPeopleGroup);
const truck = symbolIcon(faTruck);

// People, houses and per-minute or per-hour outputs have different units.
// The box diagram shows them on labelled links without summing unlike rates.
export function regionDiagram(
  graph: GoalFlow,
  labels: GoalLabels,
): { data: FlowData; settings: FlowSettings } {
  const sites = labels.data.sites.filter((site) =>
    graph.nodes.some((n) => n.site === site.id),
  );
  const siteNumber = (id: string): string =>
    String(sites.findIndex((s) => s.id === id) + 1);
  function icon(id: string): IconData {
    if (isPeople(id) || isFreeGoal(id) || id === 'earners') return population;
    const item = labels.items[id];
    const color =
      item?.kind === 'raw'
        ? '#94c997'
        : item?.kind === 'resident'
          ? '#e5aa75'
          : item
            ? '#89bbed'
            : '#f0d47b';
    return parseIconData(
      parseIcon({
        id,
        x: (item?.icon ?? labels.data.housing.icon) * 64,
        y: 0,
        color,
      }),
      'data/aef/gypsosia.webp',
    );
  }
  // Use the same machine and terminal namespaces as the base flow layout.
  const ids: Record<string, string> = Object.fromEntries(
    graph.nodes.map((n) => [
      n.id,
      (['income', 'delivery', 'people', 'homes'].includes(n.kind)
        ? 'final|'
        : 'm|') + n.id,
    ]),
  );
  const node = (n: FlowNode): Node => {
    const symbol = n.freight ? truck : icon(n.item);
    const site = n.site ? labels.site(n.site) : '';
    const rate =
      n.kind === 'housing'
        ? '× ' + String(n.amount)
        : labels.rate(n.item, n.amount);
    const facility = n.line
      ? labels.machine(n.line.recipe.machine) + ' × ' + String(n.line.count)
      : '';
    const freight = n.freight;
    const location = freight ? labels.site(freight.from) + ' → ' + site : site;
    const details = freight
      ? labels.t('load', { trucks: freight.trucks, slots: freight.slots })
      : facility;
    const name = [location, details, labels.item(n.item)]
      .filter(Boolean)
      .join(' · ');
    const sourceLabel = freight
      ? siteNumber(freight.from) + ' → ' + siteNumber(freight.to)
      : site && sites.length > 1
        ? '#' + siteNumber(n.site)
        : undefined;
    return {
      id: ids[n.id],
      stepId: n.id,
      name,
      icon: symbol,
      color: symbol.color,
      sourceLabel,
      text: rate,
      machines: n.line ? String(n.line.count) : undefined,
      machineId: n.line?.recipe.machine,
    };
  };
  const data: FlowData = {
    nodes: graph.nodes.map(node),
    links: graph.edges.map((e) => {
      const symbol = icon(e.item);
      return {
        source: ids[e.from],
        target: ids[e.to],
        value: e.amount,
        color: symbol.color,
        text: labels.rate(e.item, e.amount),
        [linkMaterial]: { id: e.item, name: labels.item(e.item), icon: symbol },
      };
    }),
    groups: sites.length > 1 ? sites.map((s) => labels.site(s.id)) : undefined,
  };
  return { data, settings: { ...initialFlowSettings, simplify: true } };
}
