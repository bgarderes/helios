import type { ExpressionSpecification, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { detailTable } from '../ui/drawer';
import { DataLayer, el, extLink, fmtAgo, fmtPacific, type Description } from './base';
import { ensureIcon } from './icons';

const COLOR_UNPLANNED = '#ffe14d';
const COLOR_PLANNED = '#a9ad8c';
const COLOR_WATER = '#4fb8ff';

export const OUTAGE_LEGEND: [string, string][] = [
  ['Power out', COLOR_UNPLANNED],
  ['Planned work', COLOR_PLANNED],
  ['Water out', COLOR_WATER],
];

const KIND: Record<string, string> = { unplanned: 'Power outage', planned: 'Planned power outage', water: 'Water outage' };

const MAPS: Record<string, [string, string]> = {
  LADWP: ['https://www.ladwp.com/outages', 'LADWP outage maps ↗'],
  'Southern California Edison': ['https://www.sce.com/outages-safety/outage-center', 'SCE outage center ↗'],
  'San Diego Gas & Electric': ['https://www.sdge.com/outages', 'SDG&E outages ↗'],
  'PG&E': ['https://pgealerts.alerts.pge.com/outage-center/', 'PG&E outage center ↗'],
};

const customersText = (n: unknown) => (Number(n) ? `${Number(n).toLocaleString('en-US')} ${Number(n) === 1 ? 'customer' : 'customers'}` : 'Not reported');

export class OutagesLayer extends DataLayer {
  readonly id = 'outages' as const;
  readonly layerIds = ['outages-halo', 'outages-icon'];
  readonly clickable = ['outages-icon'];

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    const unplanned = ensureIcon(map, 'round', COLOR_UNPLANNED, 'bolt');
    const planned = ensureIcon(map, 'round', COLOR_PLANNED, 'bolt');
    const water = ensureIcon(map, 'round', COLOR_WATER, 'drop');
    const customers: ExpressionSpecification = ['to-number', ['get', 'customers'], 1];
    // Size follows customers affected: 1, 100, 1,000, 10,000+.
    const size = (k: number): ExpressionSpecification => [
      'interpolate',
      ['linear'],
      ['log10', ['max', 1, customers]],
      0, 0.5 * k,
      2, 0.72 * k,
      3, 1 * k,
      4, 1.4 * k,
    ];

    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    map.addLayer(
      {
        id: 'outages-halo',
        type: 'circle',
        source: this.id,
        filter: ['any', ['>=', customers, 100], ['>=', ['zoom'], 9]],
        paint: {
          'circle-radius': 17,
          'circle-color': 'rgba(0,0,0,0)',
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': ['case', ['boolean', ['feature-state', 'selected'], false], 2.5, 0],
        },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: 'outages-icon',
        type: 'symbol',
        source: this.id,
        // Zoomed out, only the larger ones.
        filter: ['any', ['>=', customers, 100], ['>=', ['zoom'], 9]],
        layout: {
          'icon-image': ['match', ['get', 'kind'], 'planned', planned, 'water', water, unplanned],
          'icon-size': ['interpolate', ['linear'], ['zoom'], 7, size(1.1), 12, size(1.35)],
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          // Larger outages on top.
          'symbol-sort-key': customers,
        },
      },
      beforeId,
    );
  }

  describe(features: MapGeoJSONFeature[]): Description {
    const seen = new Set<unknown>();
    const list = features
      .filter((f) => !seen.has(f.id) && seen.add(f.id))
      .map((f) => f.properties as Record<string, unknown>);
    const p = list[0];
    const where = p.place ? String(p.place) : p.county ? `${p.county} County` : 'Location on map';
    const rows: [string, string][] = [
      ['Affected', customersText(p.customers)],
      ['Utility', String(p.utility)],
    ];
    if (p.place && p.county) rows.push(['County', String(p.county)]);
    if (p.cause) rows.push(['Cause', String(p.cause)]);
    if (p.status) rows.push(['Crew status', String(p.status)]);
    const start = Number(p.start) || null;
    if (start) rows.push(['Out since', `${fmtPacific(start)} (${fmtAgo(start)})`]);
    const restore = Number(p.restore) || null;
    const late = restore !== null && restore < Date.now();
    rows.push(['Expected back', restore ? `${fmtPacific(restore)}${late ? ' (overdue)' : ''}` : p.restoreText ? String(p.restoreText) : 'No estimate yet']);

    const body = el('div', {}, detailTable(rows));
    if (list.length > 1) {
      const others = list
        .slice(1, 8)
        .map((o) => el('li', {}, `${KIND[String(o.kind)] ?? 'Outage'} · ${o.utility} · ${customersText(o.customers)}`));
      body.append(el('h4', { class: 'drawer__sub' }, 'Also here'), el('ul', { class: 'drawer__list' }, ...others));
    }
    const m = MAPS[String(p.utility)];
    const link = m ? extLink(m[0], m[1]) : null;
    if (link) body.append(el('p', { class: 'drawer__links' }, link));
    body.append(
      el('p', { class: 'drawer__note' }, 'The marker is the approximate center of the outage, not its full extent. Utilities update these feeds every few minutes, so a short outage may already be over.'),
    );
    return { kind: KIND[String(p.kind)] ?? 'Outage', title: where, body };
  }
}
