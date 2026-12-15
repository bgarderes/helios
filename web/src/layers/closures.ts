import type { GeoJSONSource, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { detailTable } from '../ui/drawer';
import { DataLayer, el, extLink, fmtAgo, fmtPacific, type Description, type FC } from './base';
import { ensureIcon } from './icons';

const COLOR_FULL = '#ff3b3b';
const COLOR_LANE = '#ff9f1c';
const COLOR_CHAINS = '#8fd3ff';

export const CLOSURE_LEGEND: [string, string][] = [
  ['Full closure', COLOR_FULL],
  ['Lane closure', COLOR_LANE],
  ['Chains required', COLOR_CHAINS],
];

const CHAIN_LEVELS: Record<string, string> = {
  'R-1': 'R-1: chains or snow tires required',
  'R-2': 'R-2: chains required except 4WD with snow tires',
  'R-3': 'R-3: chains required on all vehicles',
};

export class ClosuresLayer extends DataLayer {
  readonly id = 'closures' as const;
  readonly layerIds = ['closures-extent', 'closures-halo', 'closures-icon'];
  readonly clickable = ['closures-icon'];

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    const full = ensureIcon(map, 'diamond', COLOR_FULL, 'bar');
    const lane = ensureIcon(map, 'diamond', COLOR_LANE, 'bang');
    const chains = ensureIcon(map, 'diamond', COLOR_CHAINS, 'snow');

    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    // Selected closure: a dashed line to where it ends (straight line, not the road's shape).
    map.addSource('closures-extent', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer(
      {
        id: 'closures-extent',
        type: 'line',
        source: 'closures-extent',
        paint: { 'line-color': '#ffffff', 'line-width': 2, 'line-dasharray': [2, 2], 'line-opacity': 0.8 },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: 'closures-halo',
        type: 'circle',
        source: this.id,
        paint: {
          'circle-radius': 15,
          'circle-color': 'rgba(0,0,0,0)',
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': ['case', ['boolean', ['feature-state', 'selected'], false], 2.5, 0],
        },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: 'closures-icon',
        type: 'symbol',
        source: this.id,
        layout: {
          'icon-image': ['match', ['get', 'kind'], 'full', full, 'chains', chains, lane],
          'icon-size': ['interpolate', ['linear'], ['zoom'], 7, ['case', ['==', ['get', 'kind'], 'lane'], 0.5, 0.7], 12, 0.95],
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          'symbol-sort-key': ['match', ['get', 'kind'], 'full', 0, 'chains', 1, 2],
        },
      },
      beforeId,
    );
  }

  select(id: string | number | null): void {
    super.select(id);
    const src = this.map?.getSource('closures-extent') as GeoJSONSource | undefined;
    if (!src) return;
    const f = id === null ? null : this.data.features.find((x) => x.id === id);
    const p = f?.properties as Record<string, unknown> | undefined;
    const end = p?.endCoord as [number, number] | null | undefined;
    const start = (f?.geometry as GeoJSON.Point | undefined)?.coordinates;
    const fc: FC = { type: 'FeatureCollection', features: [] };
    if (start && end && (start[0] !== end[0] || start[1] !== end[1])) {
      fc.features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [start, end] } });
    }
    src.setData(fc);
  }

  describe(features: MapGeoJSONFeature[]): Description {
    const seen = new Set<unknown>();
    const list = features.filter((f) => !seen.has(f.id) && seen.add(f.id));
    const p = list[0].properties as Record<string, unknown>;
    const route = p.route ? String(p.route) : 'Road';
    const rows: [string, string][] = [];
    let kind: string;
    let title: string;

    if (p.kind === 'chains') {
      kind = 'Chain control';
      title = `${route} · chains required`;
      rows.push(['Level', CHAIN_LEVELS[String(p.level)] ?? String(p.level)]);
      if (p.from) rows.push(['Checkpoint', String(p.from)]);
      if (p.direction) rows.push(['Direction', String(p.direction)]);
      if (p.statusText) rows.push(['Caltrans says', String(p.statusText)]);
      if (p.since) rows.push(['Since', `${p.since} PT`]);
    } else {
      const full = p.kind === 'full';
      kind = full ? 'Full closure' : 'Lane closure';
      title = `${route} · ${p.facility ?? 'closure'}`;
      rows.push(['Closure', [p.closureType, p.lanesClosed && p.lanesTotal ? `${p.lanesClosed} of ${p.lanesTotal} lanes` : null].filter(Boolean).join(' · ') || '—']);
      if (p.direction) rows.push(['Direction', String(p.direction)]);
      if (p.from) rows.push(['From', String(p.from)]);
      if (p.to && p.to !== p.from) rows.push(['To', String(p.to)]);
      if (p.work) rows.push(['Work', String(p.work)]);
      const setUp = Number(p.setUp) || null;
      if (setUp) rows.push(['In effect since', `${fmtPacific(setUp)} (${fmtAgo(setUp)})`]);
      const ends = Number(p.ends) || null;
      rows.push(['Planned end', ends ? fmtPacific(ends) : 'Not set']);
      if (p.delay) rows.push(['Expected delay', String(p.delay)]);
    }
    if (p.county) rows.push(['County', String(p.county)]);
    const body = el('div', {}, detailTable(rows));
    if (list.length > 1) {
      const others = list.slice(1, 8).map((f) => el('li', {}, `${f.properties.route ?? ''} ${f.properties.facility ?? f.properties.kind} · ${f.properties.from ?? ''}`));
      body.append(el('h4', { class: 'drawer__sub' }, 'Also here'), el('ul', { class: 'drawer__list' }, ...others));
    }
    const link = extLink('https://quickmap.dot.ca.gov/', 'Caltrans QuickMap ↗');
    if (link) body.append(el('p', { class: 'drawer__links' }, link));
    if (p.kind !== 'chains') {
      body.append(el('p', { class: 'drawer__note' }, 'Shown while the Caltrans crew reports it set up. The dashed line is a straight line to where it ends, not the road.'));
    }
    return { kind, title, body };
  }
}
