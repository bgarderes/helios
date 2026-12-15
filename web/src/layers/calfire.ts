import type { Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { detailTable } from '../ui/drawer';
import { DataLayer, el, extLink, fmtAgo, fmtPacific, type Description } from './base';
import { ensureIcon } from './icons';

const COLOR_ACTIVE = '#ff3df0';
const COLOR_ENDED = '#8b7f8f';

export const CALFIRE_LEGEND: [string, string][] = [
  ['Active', COLOR_ACTIVE],
  ['Ended < 24 h', COLOR_ENDED],
];

export class CalfireLayer extends DataLayer {
  readonly id = 'calfire' as const;
  readonly layerIds = ['calfire-icon'];
  readonly clickable = ['calfire-icon'];

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    map.addLayer(
      {
        id: 'calfire-icon',
        type: 'symbol',
        source: this.id,
        layout: {
          'icon-image': ['case', ['get', 'active'], ensureIcon(map, 'round', COLOR_ACTIVE, 'flame'), ensureIcon(map, 'round', COLOR_ENDED, 'flame')],
          'icon-size': ['interpolate', ['linear'], ['coalesce', ['get', 'acres'], 0], 0, 1, 1000, 1.25, 50000, 1.6],
          'icon-allow-overlap': true,
          'text-field': ['get', 'name'],
          'text-font': ['Noto Sans Bold'],
          'text-size': 11.5,
          'text-anchor': 'top',
          'text-offset': [0, 1.1],
          'text-optional': true,
        },
        paint: { 'text-color': '#ffd7fb', 'text-halo-color': 'rgba(10,6,14,0.9)', 'text-halo-width': 1.4 },
      },
      beforeId,
    );
  }

  describe(features: MapGeoJSONFeature[]): Description {
    const p = features[0].properties as Record<string, unknown>;
    const has = (v: unknown) => v !== null && v !== undefined;
    const rows: [string, string][] = [
      ['Status', p.active ? 'Active' : `Ended ${fmtPacific(Number(p.ended))}`],
      ['Size', has(p.acres) ? `${Number(p.acres).toLocaleString('en-US')} acres` : 'Not given yet'],
      ['Contained', has(p.contained) ? `${p.contained}%` : 'Not given yet'],
      ['Started', `${fmtPacific(Number(p.started))} (${fmtAgo(Number(p.started))})`],
    ];
    if (has(p.updated)) rows.push(['Last update', `${fmtPacific(Number(p.updated))} (${fmtAgo(Number(p.updated))})`]);
    if (p.location) rows.push(['Where', String(p.location)]);
    if (p.county) rows.push(['County', String(p.county)]);
    if (p.unit) rows.push(['Run by', String(p.unit)]);
    const body = el('div', {}, detailTable(rows));
    const link = p.url ? extLink(String(p.url), 'Incident page: evacuations and maps ↗') : null;
    if (link) body.append(el('p', { class: 'drawer__links' }, link));
    body.append(
      el(
        'p',
        { class: 'drawer__note' },
        'From CAL FIRE. The marker is where the fire started, not its edge, and updates can lag by hours. For evacuations follow the incident page and local alerts.',
      ),
    );
    return { kind: 'CAL FIRE incident', title: String(p.name), body };
  }
}
