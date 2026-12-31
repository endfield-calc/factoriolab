import type { MapAmount, MapData, MapSite, MapTruck } from './map-data';
import {
  type MapPoint,
  type ProductionChart,
  productionChart,
  siteWidth,
} from './map-production';

export interface MapZone extends MapPoint {
  site: MapSite;
  chart: ProductionChart;
  width: number;
  height: number;
  arrow: string;
}

export interface MapLane extends MapPoint {
  truck: MapTruck;
  path: string;
  right: boolean;
}

export interface MapHub extends MapPoint {
  width: number;
  height: number;
  main: MapAmount[];
  extra: MapAmount[];
}

export interface MapLayout {
  width: number;
  height: number;
  zones: MapZone[];
  lanes: MapLane[];
  hub: MapHub;
}

export function siteHeight(site: MapSite, chart: ProductionChart): number {
  return (
    76 + Math.max(76, chart.height) + 32 * Math.ceil(site.local.length / 2)
  );
}

/** The game's map places the canyon west, the acropolis east and the
 * compound south. Each side of that triangle has its own freight lanes.
 * The three inward spokes are reserved for regional production. */
export function mapLayout(
  data: MapData,
  compact: boolean,
  english = false,
): MapLayout {
  const width = compact ? 608 : 1224;
  const mid = width / 2;
  const pad = compact ? 8 : 18;
  const w = compact ? 204 : siteWidth;
  const pitch = compact ? 32 : 55;
  const leftEdge = pad + w;
  const byId = Object.fromEntries(data.sites.map((site) => [site.id, site]));
  const zones = ['rift', 'citadel', 'pillars'].map((id, i): MapZone => {
    const site = byId[id];
    const chart = productionChart(site, english);
    return {
      site,
      chart,
      width: w,
      height: compact ? 108 : siteHeight(site, chart),
      x: [pad, width - leftEdge, mid - w / 2][i],
      y: pad,
      arrow: '',
    };
  });
  const [left, right, bottom] = zones;
  const top: MapTruck[] = [],
    west: MapTruck[] = [],
    east: MapTruck[] = [];
  for (const truck of data.trucks) {
    const pair = [truck.from, truck.to];
    if (!pair.includes(bottom.site.id)) top.push(truck);
    else if (pair.includes(left.site.id)) west.push(truck);
    else east.push(truck);
  }
  const across = top.length * pitch + (top.length ? 12 : 0);
  const flank = Math.max(west.length, east.length) * pitch + 28;
  const main =
    data.outputs.length <= (compact ? 4 : 6)
      ? data.outputs
      : data.outputs.filter((o) =>
          ['population', 'dust', 'component'].includes(o.item),
        );
  const extra = data.outputs.slice(main.length);
  const hubHeight = compact
    ? 56 + main.length * 45 + (extra.length ? 40 : 0)
    : 48 + main.length * 44 + Math.ceil(extra.length / 2) * 36;
  const hub: MapHub = {
    main,
    extra,
    width: compact ? 316 : 272,
    height: hubHeight,
    x: 0,
    y: 0,
  };
  hub.x = mid - hub.width / 2;

  if (compact) {
    const north = Math.max(left.height, across);
    left.height = right.height = north;
    hub.y = pad + north + 30;
    const lower = Math.max(bottom.height, flank);
    bottom.y = hub.y + hub.height + 42;
    bottom.height = lower;
  } else {
    const north = Math.max(
      left.height,
      right.height,
      hub.height + across + 36,
      266,
    );
    hub.y = pad + across + (north - hub.height - across) * 0.73;
    bottom.y = pad + north + 46;
    bottom.height = Math.max(bottom.height, flank, 190);
    for (const site of [left, right]) {
      const lowest = hub.y + hub.height / 2 + 42;
      const highest = top.length
        ? (pad + hub.y - top.length * pitch) / 2
        : pad + north / 2;
      site.height = Math.min(
        north,
        Math.max(site.height, 190, north * 0.58, lowest - highest),
      );
      site.y = Math.min(
        highest,
        Math.max(pad + (north - site.height) / 2, lowest - site.height),
      );
    }
  }

  const lanes: MapLane[] = [];
  const crossY =
    (pad + (compact ? hub.y - 30 : hub.y) - top.length * pitch) / 2;
  top.forEach((truck, i) => {
    const y = crossY + pitch * (i + (compact ? 0.5 : 0.71));
    lanes.push({
      x: mid,
      y,
      truck,
      right: truck.from === left.site.id,
      path: `M${leftEdge} ${y} H${width - leftEdge}`,
    });
  });

  for (const [side, fleet] of [
    [left, west],
    [right, east],
  ] as const) {
    const sign = side === left ? 1 : -1;
    const bay = side === left ? bottom.x : bottom.x + w;
    const end = side.y + side.height;
    const offset = bottom.y + (bottom.height - fleet.length * pitch) / 2;
    const spoke = hub.y + hub.height / 2;
    const start = side === left ? leftEdge : width - leftEdge;
    const finish = side === left ? hub.x : hub.x + hub.width;
    side.arrow = compact
      ? `M${finish - sign * 33} ${end} V${hub.y + 24} l${sign * 14} 14 H${finish - sign * 5}`
      : `M${start} ${spoke} H${finish - sign * 5}`;
    fleet.forEach((truck, i) => {
      // Start inner routes nearest the map centre, so nested bends never cross.
      const outer = compact ? 27 : 39;
      const turn = compact ? 16 : 26;
      const trail = (fleet.length - i - 1) * (compact ? 7 : 8);
      const entry = side === left ? outer + trail : width - outer - trail;
      const y = offset + pitch * (i + (compact ? 0.5 : 0.71));
      lanes.push({
        truck,
        y,
        x:
          side === left ? (compact ? 136 : 252) : width - (compact ? 136 : 252),
        right: (truck.from === side.site.id) === (side === left),
        path: `M${entry} ${end} V${y - turn} l${sign * turn} ${turn} H${bay}`,
      });
    });
  }
  bottom.arrow = `M${mid} ${bottom.y} V${hub.y + hub.height + 5}`;
  return {
    width,
    height: bottom.y + bottom.height + pad,
    zones,
    lanes,
    hub,
  };
}
