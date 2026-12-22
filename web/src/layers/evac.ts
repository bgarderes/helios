import type { ExpressionSpecification, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { detailTable } from '../ui/drawer';
import { DataLayer, el, extLink, fmtAgo, fmtPacific, type Description } from './base';

export const EVAC_LEGEND: [string, string][] = [
  ['Order: leave now', '#c8102e'],
  ['Warning: be ready to leave', '#e0a100'],
  ['Shelter in place', '#2563eb'],
  ['Old, never cleared', '#8e8e93'],
];
const color: ExpressionSpecification = ['case', ['==', ['get', 'stale'], true], EVAC_LEGEND[3][1], ['match', ['get', 'level'], 'order', EVAC_LEGEND[0][1], 'shelter', EVAC_LEGEND[2][1], EVAC_LEGEND[1][1]]];
const isSelected: ExpressionSpecification = ['boolean', ['feature-state', 'selected'], false];
const RANK: Record<string, number> = { order: 3, shelter: 2, warning: 1 };

export class EvacLayer extends DataLayer {
  readonly id = 'evac' as const;
  readonly layerIds = ['evac-fill', 'evac-line'];
  readonly clickable = ['evac-fill'];
  protected readonly isArea = true;

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    map.addLayer({ id: 'evac-fill', type: 'fill', source: this.id, paint: { 'fill-color': color, 'fill-opacity': ['case', isSelected, 0.5, ['==', ['get', 'stale'], true], 0.15, 0.34] } }, beforeId);
    map.addLayer({ id: 'evac-line', type: 'line', source: this.id, layout: { 'line-join': 'round' }, paint: { 'line-color': ['case', isSelected, '#0a84ff', color], 'line-width': ['case', isSelected, 2.6, 1.8] } }, beforeId);
  }

  describe(features: MapGeoJSONFeature[]): Description {
    const p = features.map((f) => f.properties as Record<string, unknown>).sort((a, b) => Number(!!a.stale) - Number(!!b.stale) || (RANK[String(b.level)] ?? 0) - (RANK[String(a.level)] ?? 0))[0];
    const edited = Number(p.edited) || null;
    const body = el(
      'div',
      {},
      detailTable([
        ['Zone', String(p.zone ?? '—')],
        ['County', String(p.county ?? '—')],
        ['Reason', String(p.event ?? 'Not given')],
        ['Last changed', edited ? `${fmtPacific(edited)} (${fmtAgo(edited)})` : 'Not given'],
      ]),
    );
    if (p.stale) body.append(el('p', { class: 'drawer__note' }, 'Unchanged for over two weeks, so it may simply never have been cleared. Check with the county.'));
    if (p.info) body.append(el('pre', { class: 'alert-item__text' }, String(p.info)));
    const link = extLink('https://protect.genasys.com/', 'Look up zones on Genasys Protect ↗');
    if (link) body.append(el('p', { class: 'drawer__links' }, link));
    body.append(el('p', { class: 'drawer__note' }, 'Gathered from the counties by Cal OES every 5 minutes. Not every county shares its zones, and this can lag. If officials tell you to leave, leave, whatever this map shows.'));
    return { kind: 'Evacuation zone', title: String(p.status), body };
  }
}
