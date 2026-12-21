import type { ExpressionSpecification, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { detailTable } from '../ui/drawer';
import { DataLayer, el, extLink, fmtAgo, fmtPacific, type Description, type FC } from './base';
import { ensureIcon } from './icons';
import type { Glyph } from '../ui/glyphs';

const MARK: Record<string, Glyph> = { collision: 'car', fire: 'flame', closure: 'bar', weather: 'smoke' };

/** CHP incident kinds and colors; shared with the panel legend. */
const KINDS: [kind: string, label: string, color: string][] = [
  ['collision', 'Collision', '#c2410c'],
  ['hazard', 'Hazard', '#a16207'],
  ['fire', 'Fire', '#d92d20'],
  ['closure', 'Closure', '#be2470'],
  ['weather', 'Weather', '#1769c2'],
  ['other', 'Other', '#667085'],
];
export const INCIDENT_LEGEND: [string, string][] = KINDS.map(([, label, color]) => [label, color]);

interface Detail {
  t: number | null;
  text: string;
}

export class IncidentsLayer extends DataLayer {
  readonly id = 'incidents' as const;
  readonly layerIds = ['incidents-halo', 'incidents-icon'];
  readonly clickable = ['incidents-icon'];

  protected prepare(fc: FC): FC {
    const now = Date.now();
    return {
      type: 'FeatureCollection',
      features: fc.features.map((f) => ({
        ...f,
        properties: { ...f.properties, ageMin: f.properties?.time ? (now - Number(f.properties.time)) / 60_000 : 0 },
      })),
    };
  }

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    const pairs = KINDS.flatMap(([kind, , color]) => [kind, ensureIcon(map, MARK[kind] ?? 'bang', color)]);
    const icon = ['match', ['get', 'kind'], ...pairs, ensureIcon(map, 'bang', KINDS.at(-1)![2])] as unknown as ExpressionSpecification;

    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    map.addLayer(
      {
        id: 'incidents-halo',
        type: 'circle',
        source: this.id,
        filter: ['any', ['get', 'major'], ['>=', ['zoom'], 9]],
        paint: {
          'circle-radius': 16,
          'circle-color': 'rgba(0,0,0,0)',
          'circle-stroke-color': '#0a84ff',
          'circle-stroke-width': ['case', ['boolean', ['feature-state', 'selected'], false], 2.5, 0],
        },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: 'incidents-icon',
        type: 'symbol',
        source: this.id,
        // Zoomed out, only the serious ones.
        filter: ['any', ['get', 'major'], ['>=', ['zoom'], 9]],
        layout: {
          'icon-image': icon,
          'icon-size': [
            'interpolate', ['linear'], ['zoom'],
            7, ['case', ['get', 'major'], 0.75, 0.55],
            12, ['case', ['get', 'major'], 1.1, 0.9],
          ],
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          // Major and newest on top.
          'symbol-sort-key': ['+', ['case', ['get', 'major'], 0, 100000], ['get', 'ageMin']],
        },
        paint: {
          // Older than two hours: fade a little (often cleared but not yet closed by dispatch).
          'icon-opacity': ['step', ['get', 'ageMin'], 1, 120, 0.7],
        },
      },
      beforeId,
    );
  }

  describe(features: MapGeoJSONFeature[]): Description {
    const seen = new Set<unknown>();
    const list = features.filter((f) => !seen.has(f.id) && seen.add(f.id));
    const p = list[0].properties as Record<string, unknown>;
    const time = Number(p.time) || null;
    // Arrays arrive as JSON strings from MapLibre's feature properties.
    const details: Detail[] = typeof p.details === 'string' ? JSON.parse(p.details) : ((p.details as Detail[]) ?? []);

    const rows: [string, string][] = [];
    rows.push(['Location', [p.location, p.desc].filter(Boolean).join(' · ') || '—']);
    if (time) rows.push(['Logged', `${fmtPacific(time)} (${fmtAgo(time)})`]);
    if (p.area) rows.push(['CHP area', String(p.area)]);
    if (p.center) rows.push(['Dispatch', String(p.center)]);
    if (p.code) rows.push(['CHP code', String(p.code)]);
    const body = el('div', {}, detailTable(rows));

    if (details.length) {
      const items = details.map((d) =>
        el('li', {}, el('span', { class: 'mono' }, d.t ? `${fmtPacific(d.t).replace(/^\w+ \d+, /, '')} ` : ''), d.text),
      );
      body.append(el('h4', { class: 'drawer__sub' }, 'Dispatch notes (newest first)'), el('ul', { class: 'drawer__list' }, ...items));
    }
    if (list.length > 1) {
      const others = list.slice(1, 8).map((f) => el('li', {}, `${f.properties.type} · ${f.properties.location}`));
      body.append(el('h4', { class: 'drawer__sub' }, 'Also here'), el('ul', { class: 'drawer__list' }, ...others));
    }
    const link = extLink('https://cad.chp.ca.gov/Traffic.aspx', 'CHP traffic incident page ↗');
    if (link) body.append(el('p', { class: 'drawer__links' }, link));
    body.append(el('p', { class: 'drawer__note' }, 'From CHP dispatch, as logged. Notes are raw dispatcher shorthand.'));
    return { kind: 'CHP incident', title: String(p.type || 'Incident'), body };
  }
}
