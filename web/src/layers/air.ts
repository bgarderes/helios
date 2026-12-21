import type { ExpressionSpecification, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { detailTable } from '../ui/drawer';
import { DataLayer, el, extLink, fmtPacific, type Description } from './base';

/** EPA's official AQI categories and colors, not to be restyled: [upper bound, name, color]. */
const AQI: [number, string, string][] = [
  [50, 'Good', '#00e400'],
  [100, 'Moderate', '#ffff00'],
  [150, 'Unhealthy for sensitive groups', '#ff7e00'],
  [200, 'Unhealthy', '#ff0000'],
  [300, 'Very unhealthy', '#8f3f97'],
  [Infinity, 'Hazardous', '#7e0023'],
];
export const aqiCategory = (aqi: number) => AQI.find(([max]) => aqi <= max)!;

export const AIR_LEGEND: [string, string][] = [
  ['0–50', AQI[0][2]],
  ['51–100', AQI[1][2]],
  ['101–150', AQI[2][2]],
  ['151–200', AQI[3][2]],
  ['201–300', AQI[4][2]],
  ['301+', AQI[5][2]],
];

const stepped = (values: string[]): ExpressionSpecification =>
  ['step', ['get', 'aqi'], values[0], 51, values[1], 101, values[2], 151, values[3], 201, values[4], 301, values[5]] as unknown as ExpressionSpecification;

export class AirLayer extends DataLayer {
  readonly id = 'air' as const;
  readonly layerIds = ['air-circle', 'air-label'];
  readonly clickable = ['air-circle'];

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    map.addLayer(
      {
        id: 'air-circle',
        type: 'circle',
        source: this.id,
        layout: { 'circle-sort-key': ['get', 'aqi'] }, // worst on top
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 7, 5, 9, 11, 12, 13],
          'circle-color': stepped(AQI.map((a) => a[2])),
          'circle-opacity': 0.85,
          'circle-stroke-color': ['case', ['boolean', ['feature-state', 'selected'], false], '#0a84ff', 'rgba(0,0,0,0.45)'],
          'circle-stroke-width': ['case', ['boolean', ['feature-state', 'selected'], false], 2.5, 1],
        },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: 'air-label',
        type: 'symbol',
        source: this.id,
        minzoom: 8.5,
        layout: {
          'text-field': ['to-string', ['get', 'aqi']],
          'text-font': ['Noto Sans Bold'],
          'text-size': 10.5,
          'text-allow-overlap': true,
          'text-ignore-placement': true,
        },
        paint: { 'text-color': stepped(['#000', '#000', '#000', '#fff', '#fff', '#fff']) },
      },
      beforeId,
    );
  }

  describe(features: MapGeoJSONFeature[]): Description {
    const p = features[0].properties as Record<string, unknown>;
    const aqi = Number(p.aqi);
    const [, name, color] = aqiCategory(aqi);
    const rows: [string, string][] = [['Monitor', String(p.name)]];
    if (p.pm25 !== null && p.pm25 !== undefined) rows.push(['PM2.5, this hour', `${p.pm25} µg/m³`]);
    rows.push(['Hour starting', fmtPacific(Number(p.time))]);
    if (p.agency) rows.push(['Run by', String(p.agency)]);
    const body = el('div', {}, el('p', { class: 'aqi', style: `--c:${color}` }, name), detailTable(rows));
    const link = extLink('https://fire.airnow.gov/', 'AirNow fire and smoke map ↗');
    if (link) body.append(el('p', { class: 'drawer__links' }, link));
    body.append(
      el(
        'p',
        { class: 'drawer__note' },
        'Preliminary data from local air agencies and EPA AirNow. Fine particles (PM2.5) also come from traffic, dust, fog and fireplaces, so a high value alone does not mean a fire.',
      ),
    );
    return { kind: 'Air quality', title: `AQI ${aqi} · PM2.5`, body };
  }
}
