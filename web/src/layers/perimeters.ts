import type { ExpressionSpecification, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { detailTable } from '../ui/drawer';
import { DataLayer, el, fmtAgo, fmtPacific, type Description } from './base';

export const PERIMETER_LEGEND: [string, string][] = [
  ['Active fire', '#d4260b'],
  ['Planned burn', '#a855b5'],
  ['Contained or old', '#8a6f63'],
];
const color: ExpressionSpecification = ['case', ['!=', ['get', 'active'], true], PERIMETER_LEGEND[2][1], ['==', ['get', 'planned'], true], PERIMETER_LEGEND[1][1], PERIMETER_LEGEND[0][1]];
const isSelected: ExpressionSpecification = ['boolean', ['feature-state', 'selected'], false];

export class PerimetersLayer extends DataLayer {
  readonly id = 'perimeters' as const;
  readonly layerIds = ['perimeters-fill', 'perimeters-line'];
  readonly clickable = ['perimeters-fill'];
  protected readonly isArea = true;

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    map.addLayer({ id: 'perimeters-fill', type: 'fill', source: this.id, paint: { 'fill-color': color, 'fill-opacity': ['case', isSelected, 0.45, ['==', ['get', 'active'], true], 0.3, 0.16] } }, beforeId);
    map.addLayer({ id: 'perimeters-line', type: 'line', source: this.id, layout: { 'line-join': 'round' }, paint: { 'line-color': ['case', isSelected, '#0a84ff', color], 'line-width': ['case', isSelected, 2.6, ['==', ['get', 'active'], true], 2, 1.2] } }, beforeId);
  }

  describe(features: MapGeoJSONFeature[]): Description {
    const p = features.map((f) => f.properties as Record<string, unknown>).sort((a, b) => Number(!!b.active) - Number(!!a.active))[0];
    const num = (v: unknown) => (v === null || v === undefined || v === 'null' ? null : Number(v));
    const [acres, contained, mapped, started] = [num(p.acres), num(p.contained), num(p.mapped), num(p.started)];
    const body = el(
      'div',
      {},
      detailTable([
        ['Status', p.active ? 'Active' : contained === 100 ? 'Contained' : 'No recent news'],
        ['Size', acres === null ? 'Not given' : `${Math.round(acres).toLocaleString('en-US')} acres`],
        ['Contained', contained === null ? 'Not given' : `${contained}%`],
        ['Outline drawn', mapped ? `${fmtPacific(mapped)} (${fmtAgo(mapped)})` : 'Not given'],
        ['Mapped by', String(p.method ?? 'Not given')],
        ['Started', fmtPacific(started)],
        ['County', String(p.county ?? '—')],
      ]),
      el('p', { class: 'drawer__note' }, 'From the National Interagency Fire Center. Outlines are often drawn once a day, so a fast fire is larger than shown, and many small fires never get one.'),
    );
    return { kind: p.planned ? 'Planned burn' : 'Fire perimeter', title: String(p.name), body };
  }
}
