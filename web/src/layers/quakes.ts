import type { ExpressionSpecification, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { detailTable } from '../ui/drawer';
import { DataLayer, el, extLink, fmtAgo, fmtPacific, type FC } from './base';

/** Age bands (hours) and their colors; shared with the panel legend. */
export const QUAKE_AGE_BANDS: [string, string][] = [
  ['< 1 h', '#ff3b5c'],
  ['< 24 h', '#ff8a3d'],
  ['< 3 d', '#ffd166'],
  ['< 7 d', '#7f8f96'],
];

const ageColor: ExpressionSpecification = [
  'step',
  ['get', 'ageH'],
  QUAKE_AGE_BANDS[0][1],
  1,
  QUAKE_AGE_BANDS[1][1],
  24,
  QUAKE_AGE_BANDS[2][1],
  72,
  QUAKE_AGE_BANDS[3][1],
];

/**
 * Radius by magnitude. Each step up in magnitude is roughly 1.5× wider, so a
 * M5 clearly dwarfs a M3. Negative or missing magnitudes clamp to the smallest.
 */
const magRadius: ExpressionSpecification = [
  'interpolate',
  ['linear'],
  ['max', 0, ['to-number', ['get', 'mag'], 0]],
  0, 4,
  1, 5,
  2, 7,
  3, 11,
  4, 16,
  5, 24,
  6, 34,
  7, 46,
];

/** Slightly larger when zoomed in, so dots stay easy to click. */
const radius: ExpressionSpecification = [
  'interpolate',
  ['linear'],
  ['zoom'],
  6, ['*', magRadius, 0.85],
  9, magRadius,
  13, ['*', magRadius, 1.3],
];

export class QuakesLayer extends DataLayer {
  readonly id = 'quakes' as const;
  readonly layerIds = ['quakes-circle'];
  readonly clickable = ['quakes-circle'];

  protected prepare(fc: FC): FC {
    const now = Date.now();
    return {
      type: 'FeatureCollection',
      features: fc.features.map((f) => ({
        ...f,
        properties: { ...f.properties, ageH: (now - (f.properties?.time as number)) / 3_600_000 },
      })),
    };
  }

  protected addToMap(map: MlMap): void {
    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    map.addLayer({
      id: 'quakes-circle',
      type: 'circle',
      source: this.id,
      // Small ones are frequent: shown from zoom 9.
      filter: ['any', ['>=', ['to-number', ['get', 'mag'], 0], 2.5], ['>=', ['zoom'], 9]],
      layout: { 'circle-sort-key': ['-', 0, ['get', 'mag']] }, // small quakes drawn on top of big ones
      paint: {
        'circle-radius': radius,
        'circle-color': ageColor,
        'circle-opacity': ['step', ['get', 'ageH'], 0.9, 72, 0.55],
        'circle-stroke-color': ['case', ['boolean', ['feature-state', 'selected'], false], '#ffffff', 'rgba(0,0,0,0.6)'],
        'circle-stroke-width': ['case', ['boolean', ['feature-state', 'selected'], false], 2.5, 0.75],
      },
    });
  }

  describe(features: MapGeoJSONFeature[]) {
    // Several events can overlap: show the largest, list the rest.
    const seen = new Set<unknown>();
    features = features
      .filter((f) => !seen.has(f.id) && seen.add(f.id))
      .sort((a, b) => Number(b.properties.mag) - Number(a.properties.mag));
    const p = features[0].properties as Record<string, unknown>;
    const mag = Number(p.mag);
    const time = Number(p.time);
    const [lon, lat] = (features[0].geometry as GeoJSON.Point).coordinates;
    const rows: [string, string][] = [
      ['Magnitude', `${mag.toFixed(1)} ${p.magType ?? ''}`.trim()],
      ['Time', `${fmtPacific(time)} (${fmtAgo(time)})`],
      ['Depth', `${Number(p.depthKm).toFixed(1)} km`],
      ['Location', `${lat.toFixed(3)}, ${lon.toFixed(3)}`],
      ['Review', p.status === 'reviewed' ? 'Reviewed by a seismologist' : 'Automatic solution'],
    ];
    if (p.felt) rows.push(['Felt reports', String(p.felt)]);
    if (Number(p.tsunami) === 1) rows.push(['Tsunami', 'Flagged by USGS: check tsunami.gov']);
    if (p.pager) rows.push(['PAGER alert', String(p.pager)]);

    const body = el('div', {}, detailTable(rows));
    const link = extLink(String(p.url), 'USGS event page ↗');
    if (link) body.append(el('p', { class: 'drawer__links' }, link));
    if (features.length > 1) {
      const others = features.slice(1, 9).map((f) => {
        const t = Number(f.properties.time);
        return el('li', {}, `M ${Number(f.properties.mag).toFixed(1)} · ${fmtPacific(t)} (${fmtAgo(t)})`);
      });
      if (features.length > 9) others.push(el('li', {}, `+ ${features.length - 9} more`));
      body.append(el('h4', { class: 'drawer__sub' }, 'Also at this spot'), el('ul', { class: 'drawer__list mono' }, ...others));
    }
    return { kind: 'Earthquake', title: `M ${mag.toFixed(1)} · ${p.place ?? 'Unknown location'}`, body };
  }
}
