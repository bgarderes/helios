import type { ExpressionSpecification, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { detailTable } from '../ui/drawer';
import { DataLayer, el, extLink, fmtAgo, fmtPacific, type Description } from './base';

/** One hue, denser = lighter, so it reads as haze on the dark map. */
export const SMOKE_LEGEND: [string, string][] = [
  ['Light', '#c2ae98'],
  ['Medium', '#a3835f'],
  ['Heavy', '#7d5430'],
];
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
const color: ExpressionSpecification = ['match', ['get', 'density'], 'heavy', SMOKE_LEGEND[2][1], 'medium', SMOKE_LEGEND[1][1], SMOKE_LEGEND[0][1]];
const isSelected: ExpressionSpecification = ['boolean', ['feature-state', 'selected'], false];

export class SmokeLayer extends DataLayer {
  readonly id = 'smoke' as const;
  readonly layerIds = ['smoke-fill', 'smoke-line'];
  readonly clickable = ['smoke-fill'];
  protected readonly isArea = true;

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    map.addLayer(
      {
        id: 'smoke-fill',
        type: 'fill',
        source: this.id,
        layout: { 'fill-sort-key': ['get', 'rank'] },
        paint: {
          'fill-color': color,
          'fill-opacity': ['+', ['match', ['get', 'density'], 'heavy', 0.32, 'medium', 0.19, 0.08], ['case', isSelected, 0.12, 0]],
        },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: 'smoke-line',
        type: 'line',
        source: this.id,
        paint: {
          'line-color': ['case', isSelected, '#0a84ff', color],
          'line-opacity': ['case', isSelected, 0.95, 0.5],
          'line-width': ['case', isSelected, 2, 1],
        },
      },
      beforeId,
    );
  }

  describe(features: MapGeoJSONFeature[]): Description {
    const seen = new Set<unknown>();
    const list = features
      .filter((f) => !seen.has(f.id) && seen.add(f.id))
      .map((f) => f.properties as Record<string, unknown>)
      .sort((a, b) => Number(b.rank) - Number(a.rank) || Number(b.end) - Number(a.end));
    const body = el('div', {});
    list.slice(0, 6).forEach((p, i) => {
      if (i) body.append(el('h4', { class: 'drawer__sub' }, 'Also over this spot'));
      body.append(
        detailTable([
          ['Density', cap(String(p.density))],
          ['Seen', `${fmtPacific(Number(p.start))} to ${fmtPacific(Number(p.end))}`],
          ['Last seen', fmtAgo(Number(p.end))],
          ['Satellite', String(p.satellite ?? '—')],
        ]),
      );
    });
    const link = extLink('https://www.ospo.noaa.gov/products/land/hms.html', 'NOAA Hazard Mapping System ↗');
    if (link) body.append(el('p', { class: 'drawer__links' }, link));
    body.append(
      el(
        'p',
        { class: 'drawer__note' },
        'Smoke outlined by NOAA from satellite images, in daylight only. It may be high overhead with clean air at ground level, and it can drift far from its fire: check the air quality monitors.',
      ),
    );
    return { kind: 'Smoke plume', title: `${cap(String(list[0].density))} smoke`, body };
  }
}
