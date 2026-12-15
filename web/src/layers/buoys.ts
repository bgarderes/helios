import type { ExpressionSpecification, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { detailTable } from '../ui/drawer';
import { DataLayer, el, extLink, fmtAgo, fmtPacific, type Description } from './base';
import { compass, fmtWind } from './wind';

/** [waves below this many feet, label, color] */
const WAVES: [number, string, string][] = [
  [3, 'Waves < 3 ft', '#8fe3ff'],
  [6, '3–6 ft', '#4fb0ff'],
  [10, '6–10 ft', '#ffc23d'],
  [Infinity, '10 ft +', '#ff5f56'],
];
const NO_WAVES = '#9aa7ad';
export const BUOY_LEGEND: [string, string][] = [...WAVES.map(([, l, c]): [string, string] => [l, c]), ['No wave sensor', NO_WAVES]];

const waveColor = [
  'case',
  ['==', ['typeof', ['get', 'waveFt']], 'number'],
  ['step', ['get', 'waveFt'], WAVES[0][2], WAVES[0][0], WAVES[1][2], WAVES[1][0], WAVES[2][2], WAVES[2][0], WAVES[3][2]],
  NO_WAVES,
] as unknown as ExpressionSpecification;

/** Rings, so they do not look like the filled dots on land; the number is the wave height in feet. */
export class BuoysLayer extends DataLayer {
  readonly id = 'buoys' as const;
  readonly layerIds = ['buoys-ring', 'buoys-label'];
  readonly clickable = ['buoys-ring'];

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    map.addLayer(
      {
        id: 'buoys-ring',
        type: 'circle',
        source: this.id,
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 5, 8.5, 12],
          'circle-color': 'rgba(8,20,28,0.85)',
          'circle-stroke-color': ['case', ['boolean', ['feature-state', 'selected'], false], '#ffffff', waveColor],
          'circle-stroke-width': ['case', ['boolean', ['feature-state', 'selected'], false], 3, 2],
        },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: 'buoys-label',
        type: 'symbol',
        source: this.id,
        minzoom: 8,
        filter: ['==', ['typeof', ['get', 'waveFt']], 'number'],
        layout: {
          'text-field': ['to-string', ['round', ['get', 'waveFt']]],
          'text-font': ['Noto Sans Bold'],
          'text-size': 11,
          'text-allow-overlap': true,
          'text-ignore-placement': true,
        },
        paint: { 'text-color': waveColor },
      },
      beforeId,
    );
  }

  describe(features: MapGeoJSONFeature[]): Description {
    const p = features[0].properties as Record<string, unknown>;
    const num = (k: string) => (typeof p[k] === 'number' ? (p[k] as number) : null);
    const rows: [string, string][] = [];
    const wave = num('waveFt');
    const period = num('periodS');
    const dir = num('waveDir');
    if (wave !== null) rows.push(['Wave height', `${wave.toFixed(1)} ft`]);
    if (period !== null) rows.push(['Wave period', `${Math.round(period)} s`]);
    if (dir !== null) rows.push(['Waves from', `${compass(dir)} (${Math.round(dir)}°)`]);
    if (num('waterF') !== null) rows.push(['Water', `${num('waterF')} °F`]);
    if (num('airF') !== null) rows.push(['Air', `${num('airF')} °F`]);
    if (num('windMph') !== null) rows.push(['Wind', fmtWind(num('windMph')!, num('gustMph'), num('windDir'))]);
    if (num('pressureHpa') !== null) rows.push(['Pressure', `${num('pressureHpa')} hPa`]);
    const time = Number(p.time);
    rows.push(['Measured', `${fmtPacific(time)} (${fmtAgo(time)})`], ['Station', String(p.id)]);
    const body = el('div', {}, detailTable(rows));
    const link = extLink(`https://www.ndbc.noaa.gov/station_page.php?station=${encodeURIComponent(String(p.id).toLowerCase())}`, 'History and forecast at NOAA ↗');
    if (link) body.append(el('p', { class: 'drawer__links' }, link));
    body.append(
      el('p', { class: 'drawer__note' }, 'Wave height is the average of the highest third of waves; single waves can be about twice as high. Breaking surf at the beach differs. Preliminary data from NOAA’s National Data Buoy Center and its partners.'),
    );
    return { kind: /^\d/.test(String(p.id)) ? 'Ocean buoy' : 'Coast station', title: String(p.name), body };
  }
}
