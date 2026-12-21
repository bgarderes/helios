import type { ExpressionSpecification, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { detailTable } from '../ui/drawer';
import { DataLayer, el, fmtPacific } from './base';

export const SEVERITY_COLORS: [string, string][] = [
  ['Extreme', '#d6174a'],
  ['Severe', '#e06c00'],
  ['Moderate', '#c79a00'],
  ['Minor', '#2f86d6'],
  ['Unknown', '#9aa5ab'],
];

const severityColor = [
  'match',
  ['get', 'severity'],
  ...SEVERITY_COLORS.slice(0, 4).flat(),
  SEVERITY_COLORS[4][1],
] as unknown as ExpressionSpecification;

const isSelected: ExpressionSpecification = ['boolean', ['feature-state', 'selected'], false];

/** The weather service breaks its lines at 66 characters; join them, but keep paragraphs and lists. */
const reflow = (s: string) => s.replace(/([^\n])\n(?=[^\s*•.-])/g, '$1 ');

export class AlertsLayer extends DataLayer {
  readonly id = 'alerts' as const;
  readonly layerIds = ['alerts-fill', 'alerts-line'];
  readonly clickable = ['alerts-fill'];
  protected readonly isArea = true;

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    map.addLayer(
      {
        id: 'alerts-fill',
        type: 'fill',
        source: this.id,
        layout: { 'fill-sort-key': ['get', 'severityRank'] },
        paint: {
          'fill-color': severityColor,
          'fill-opacity': ['case', isSelected, 0.32, 0.12],
        },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: 'alerts-line',
        type: 'line',
        source: this.id,
        layout: { 'line-sort-key': ['get', 'severityRank'], 'line-join': 'round' },
        paint: {
          // Selected: blue outline, so it stands out even where alerts overlap.
          'line-color': ['case', isSelected, '#0a84ff', severityColor],
          'line-opacity': ['case', isSelected, 0.95, 0.7],
          'line-width': ['case', isSelected, 2.2, 1],
        },
      },
      beforeId,
    );
  }

  describe(features: MapGeoJSONFeature[]) {
    // Overlapping alerts: list each one once, most severe first.
    const seen = new Set<string>();
    const alerts = features
      .map((f) => f.properties as Record<string, unknown>)
      .filter((p) => !seen.has(String(p.id)) && seen.add(String(p.id)))
      .sort((a, b) => Number(b.severityRank) - Number(a.severityRank));

    const body = el('div', {});
    for (const p of alerts) {
      const color = SEVERITY_COLORS.find(([s]) => s === p.severity)?.[1] ?? SEVERITY_COLORS[4][1];
      const section = el(
        'section',
        { class: 'alert-item' },
        el('h3', { class: 'alert-item__event', style: `--c:${color}` }, String(p.event)),
        detailTable([
          ['Severity', `${p.severity} · ${p.urgency} · ${p.certainty}`],
          ['From', fmtPacific(p.onset as string)],
          ['Until', fmtPacific((p.ends ?? p.expires) as string)],
          ['Area', String(p.areaDesc)],
          ['Issued by', String(p.senderName)],
        ]),
      );
      if (p.headline) section.append(el('p', { class: 'alert-item__headline' }, String(p.headline)));
      if (p.description) section.append(el('pre', { class: 'alert-item__text' }, reflow(String(p.description))));
      if (p.instruction)
        section.append(el('h4', {}, 'What to do'), el('pre', { class: 'alert-item__text' }, reflow(String(p.instruction))));
      body.append(section);
    }
    const first = alerts[0];
    const title = alerts.length === 1 ? String(first.event) : `${alerts.length} alerts here`;
    return { kind: 'Weather alert', title, body };
  }
}
