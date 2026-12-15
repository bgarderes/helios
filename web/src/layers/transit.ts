import type { ExpressionSpecification, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { detailTable } from '../ui/drawer';
import { DataLayer, el, extLink, fmtAgo, fmtPacific, type Description } from './base';

const isSelected: ExpressionSpecification = ['boolean', ['feature-state', 'selected'], false];
const strokeColor: ExpressionSpecification = ['case', isSelected, '#ffffff', 'rgba(0,0,0,0.75)'];

function updated(t: unknown): [string, string] | null {
  const n = Number(t);
  return n ? ['Position', `${fmtAgo(n)} (${fmtPacific(n)})`] : null;
}

function pushIf(rows: [string, string][], label: string, value: unknown) {
  if (value !== null && value !== undefined && value !== '') rows.push([label, String(value)]);
}

// ---------------------------------------------------------------- buses

const BUS_METRO = '#f28b2c';
const BUS_RAPID = '#e2392b';
const BUS_MTS = '#ffcf5c';

export const BUS_LEGEND: [string, string][] = [
  ['Metro bus', BUS_METRO],
  ['Metro Rapid', BUS_RAPID],
  ['MTS bus (key)', BUS_MTS],
];

/** LA Metro and San Diego MTS buses. Shown from zoom 10: ~1,700 dots would bury the overview. */
export class BusesLayer extends DataLayer {
  readonly id = 'buses' as const;
  readonly layerIds = ['buses-circle', 'buses-label'];
  readonly clickable = ['buses-circle'];
  readonly liveDetails = true;

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    map.addLayer(
      {
        id: 'buses-circle',
        type: 'circle',
        source: this.id,
        minzoom: 10,
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 2.5, 13, 4.5, 16, 7],
          'circle-color': [
            'case',
            ['==', ['get', 'agency'], 'San Diego MTS'], BUS_MTS,
            ['get', 'rapid'], BUS_RAPID,
            BUS_METRO,
          ],
          'circle-stroke-color': strokeColor,
          'circle-stroke-width': ['case', isSelected, 2.5, 0.75],
        },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: 'buses-label',
        type: 'symbol',
        source: this.id,
        minzoom: 13.5,
        layout: {
          'text-field': ['case', ['get', 'noLine'], '', ['get', 'lineCode']],
          'text-font': ['Noto Sans Regular'],
          'text-size': 10,
          'text-offset': [0, -1.1],
          'text-allow-overlap': false,
        },
        paint: { 'text-color': '#ffd9b5', 'text-halo-color': 'rgba(0,0,0,0.85)', 'text-halo-width': 1.2 },
      },
      beforeId,
    );
  }

  describe(features: MapGeoJSONFeature[]): Description {
    const p = features[0].properties as Record<string, unknown>;
    const rows: [string, string][] = [];
    pushIf(rows, 'Route', p.name);
    pushIf(rows, 'Direction', [p.heading, p.toward].filter(Boolean).join(' · '));
    pushIf(rows, 'Speed', p.mph === null || p.mph === undefined ? null : `${p.mph} mph`);
    pushIf(rows, 'Bus', p.vehicle);
    pushIf(rows, 'Agency', p.agency);
    const u = updated(p.time);
    if (u) rows.push(u);
    return { kind: p.rapid ? 'Metro Rapid bus' : 'Bus', title: String(p.line), body: el('div', {}, detailTable(rows)) };
  }
}

// ---------------------------------------------------------------- Metro rail and trolley

export const RAIL_LEGEND: [string, string][] = [
  ['A', '#0072BC'],
  ['B', '#EB131B'],
  ['C', '#58A738'],
  ['D', '#A05DA5'],
  ['E', '#FDB913'],
  ['K', '#E56DB1'],
  ['Line not reported', '#8b939c'],
  ['MTS Trolley (key)', '#B87333'],
];
const RAIL_UNKNOWN = '#8b939c';

export class RailLayer extends DataLayer {
  readonly id = 'rail' as const;
  readonly layerIds = ['rail-circle', 'rail-label'];
  readonly clickable = ['rail-circle'];
  readonly liveDetails = true;

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    map.addLayer(
      {
        id: 'rail-circle',
        type: 'circle',
        source: this.id,
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 3.5, 12, 6, 15, 8],
          'circle-color': ['coalesce', ['get', 'color'], RAIL_UNKNOWN],
          'circle-opacity': ['case', ['get', 'noLine'], 0.7, 1],
          'circle-stroke-color': ['case', isSelected, '#ffffff', 'rgba(255,255,255,0.85)'],
          'circle-stroke-width': ['case', isSelected, 3, 1.25],
        },
      },
      beforeId,
    );
    // Line letter inside the dot when zoomed in ("A", "K"; trolleys by color only).
    map.addLayer(
      {
        id: 'rail-label',
        type: 'symbol',
        source: this.id,
        minzoom: 12,
        filter: ['all', ['==', ['get', 'agency'], 'LA Metro'], ['!', ['get', 'noLine']]],
        layout: {
          'text-field': ['slice', ['get', 'line'], 0, 1],
          'text-font': ['Noto Sans Bold'],
          'text-size': 10,
          'text-allow-overlap': true,
          'text-ignore-placement': true,
        },
        paint: { 'text-color': '#0b0b0b' },
      },
      beforeId,
    );
  }

  describe(features: MapGeoJSONFeature[]): Description {
    const p = features[0].properties as Record<string, unknown>;
    const rows: [string, string][] = [];
    pushIf(rows, 'Direction', [p.heading, p.toward].filter(Boolean).join(' · '));
    pushIf(rows, 'Speed', p.mph === null || p.mph === undefined ? null : `${p.mph} mph`);
    pushIf(rows, 'Train', p.vehicle);
    pushIf(rows, 'Agency', p.agency);
    const u = updated(p.time);
    if (u) rows.push(u);
    const body = el('div', {}, detailTable(rows));
    if (p.noLine) body.append(el('p', { class: 'drawer__note' }, 'Metro reports this train’s position but not which line or trip it is running (often between trips, or out of service).'));
    if (p.agency === 'LA Metro') body.append(el('p', { class: 'drawer__note' }, 'Metro reports each train by its car numbers.'));
    return { kind: p.agency === 'LA Metro' ? 'Metro Rail' : 'Trolley', title: String(p.line), body };
  }
}

// ---------------------------------------------------------------- trains

const AMTRAK = '#4da3ff';

export const TRAIN_LEGEND: [string, string][] = [
  ['Amtrak', AMTRAK],
  ['Metrolink (key)', '#2fb6c9'],
];

export class TrainsLayer extends DataLayer {
  readonly id = 'trains' as const;
  readonly layerIds = ['trains-circle', 'trains-label'];
  readonly clickable = ['trains-circle'];
  readonly liveDetails = true;

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    map.addLayer(
      {
        id: 'trains-circle',
        type: 'circle',
        source: this.id,
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 7, 5, 12, 8],
          'circle-color': ['coalesce', ['get', 'lineColor'], AMTRAK],
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': ['case', isSelected, 3.5, 1.75],
        },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: 'trains-label',
        type: 'symbol',
        source: this.id,
        minzoom: 8,
        layout: {
          'text-field': ['get', 'number'],
          'text-font': ['Noto Sans Bold'],
          'text-size': 11,
          'text-anchor': 'left',
          'text-offset': [0.9, 0],
          'text-allow-overlap': true,
        },
        paint: { 'text-color': '#cfe6ff', 'text-halo-color': 'rgba(0,0,0,0.9)', 'text-halo-width': 1.4 },
      },
      beforeId,
    );
  }

  describe(features: MapGeoJSONFeature[]): Description {
    const p = features[0].properties as Record<string, unknown>;
    const rows: [string, string][] = [];
    if (p.from || p.to) rows.push(['Route', `${p.from ?? '?'} → ${p.to ?? '?'}`]);
    if (p.nextStop) {
      const eta = Number(p.nextEta);
      rows.push(['Next stop', eta ? `${p.nextStop} · ${fmtPacific(eta)}` : String(p.nextStop)]);
    }
    if (p.delayMin !== null && p.delayMin !== undefined) {
      const d = Number(p.delayMin);
      rows.push(['Status', d <= 0 ? (d < -1 ? `${-d} min early` : 'On time') : `${d} min late`]);
    }
    pushIf(rows, 'Speed', p.mph === null || p.mph === undefined ? null : `${p.mph} mph`);
    pushIf(rows, 'Heading', p.heading);
    pushIf(rows, 'Operator', p.operator);
    const u = updated(p.time);
    if (u) rows.push(u);
    const body = el('div', {}, detailTable(rows));
    if (p.operator === 'Amtrak') {
      const link = extLink('https://www.amtrak.com/track-your-train.html', 'Amtrak Track Your Train ↗');
      if (link) body.append(el('p', { class: 'drawer__links' }, link));
      body.append(el('p', { class: 'drawer__note' }, 'Amtrak data via Amtraker, an unofficial mirror of Amtrak’s train map.'));
    }
    const title = p.number ? `${p.route} ${p.number}` : String(p.route);
    return { kind: String(p.operator ?? 'Train'), title, body };
  }
}
