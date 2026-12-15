import type { ExpressionSpecification, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { timeChart, type Point } from '../ui/chart';
import { detailTable } from '../ui/drawer';
import { DataLayer, el, extLink, fmtAgo, fmtPacific, type Description, type FC } from './base';

const NORMAL = '#5aa9ff';
const UNRATED = '#4a78ad';
const DOUBTFUL = '#8a949a';
/** The National Weather Service's own flood colors: [name, color]. */
const FLOOD: Record<string, [string, string]> = {
  action: ['Near flood stage', '#ffe14d'],
  minor: ['Minor flooding', '#ff9900'],
  moderate: ['Moderate flooding', '#ff3b3b'],
  major: ['Major flooding', '#cc5cff'],
};
const RANK = ['none', 'action', 'minor', 'moderate', 'major'];
/** Gauges without a flood warning are drawn from this zoom on. */
const CALM_ZOOM = 8;

export const RIVER_LEGEND: [string, string][] = [
  ['Below flood stage', NORMAL],
  ['No flood stage set', UNRATED],
  ...Object.values(FLOOD),
  ['Reading in doubt', DOUBTFUL],
];

interface RiverProps {
  id: string;
  name: string;
  kind: string;
  levelFt?: number | null;
  flowCfs?: number | null;
  flood?: string | null;
  doubtful: boolean;
  time: number;
  lid?: string | null;
  usgs?: string | null;
}
interface History {
  unit: 'ft' | 'cfs';
  points: Point[];
  stages: Record<string, number | null> | null;
}

const has = (v: unknown): v is number => typeof v === 'number';
export const fmtLevel = (ft: number) => `${ft.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 2 })} ft`;
export const fmtFlow = (cfs: number) => `${cfs.toLocaleString('en-US', { maximumFractionDigits: cfs < 10 ? 1 : 0 })} cfs`;

/** How the last reading compares with about three hours earlier. */
function trend(h: History): string | null {
  const last = h.points[h.points.length - 1];
  const before = h.points.filter(([t]) => last[0] - t >= 2.5 * 3_600_000).pop();
  if (!before || last[0] - before[0] > 5 * 3_600_000) return null;
  const change = last[1] - before[1];
  const small = h.unit === 'ft' ? 0.1 : Math.max(1, Math.abs(before[1]) * 0.05);
  if (Math.abs(change) < small) return 'Steady over 3 hours';
  return `${change > 0 ? '▲ Rising' : '▼ Falling'}, ${h.unit === 'ft' ? fmtLevel(Math.abs(change)) : fmtFlow(Math.abs(change))} in 3 hours`;
}

export class RiversLayer extends DataLayer {
  readonly id = 'rivers' as const;
  readonly layerIds = ['rivers-calm', 'rivers-high'];
  readonly clickable = ['rivers-high', 'rivers-calm'];

  protected prepare(fc: FC): FC {
    return {
      ...fc,
      features: fc.features.map((f) => {
        const p = f.properties as unknown as RiverProps;
        const rank = p.doubtful ? 0 : Math.max(0, RANK.indexOf(p.flood ?? 'none'));
        const color = p.doubtful ? DOUBTFUL : rank ? FLOOD[RANK[rank]][1] : p.flood ? NORMAL : UNRATED;
        return { ...f, properties: { ...p, rank, color } };
      }),
    };
  }

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    const selected = (on: unknown, off: unknown) => ['case', ['boolean', ['feature-state', 'selected'], false], on, off] as unknown as ExpressionSpecification;
    map.addLayer(
      {
        id: 'rivers-calm',
        type: 'circle',
        source: this.id,
        minzoom: CALM_ZOOM,
        filter: ['==', ['get', 'rank'], 0],
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 3.5, 13, 7],
          'circle-color': ['get', 'color'],
          'circle-stroke-color': selected('#ffffff', 'rgba(0,0,0,0.75)'),
          'circle-stroke-width': selected(2.5, 1),
        },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: 'rivers-high',
        type: 'circle',
        source: this.id,
        filter: ['>', ['get', 'rank'], 0],
        layout: { 'circle-sort-key': ['get', 'rank'] }, // worst on top
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 6, 12, 10],
          'circle-color': ['get', 'color'],
          'circle-stroke-color': selected('#ffffff', 'rgba(0,0,0,0.8)'),
          'circle-stroke-width': selected(3, 1.5),
        },
      },
      beforeId,
    );
  }

  describe(features: MapGeoJSONFeature[]): Description {
    const p = features[0].properties as unknown as RiverProps;
    const flood = p.flood ? FLOOD[p.flood] : undefined;
    const rows: [string, string][] = [];
    if (has(p.levelFt)) rows.push([p.kind === 'lake' ? 'Water surface' : 'Level', fmtLevel(p.levelFt)]);
    if (has(p.flowCfs)) rows.push(['Flow', fmtFlow(p.flowCfs)]);
    const state = p.doubtful ? 'In doubt' : flood ? flood[0] : p.flood ? 'Below flood stage' : 'No flood stage set for this gauge';
    rows.push(['Flood status', state], ['Measured', `${fmtPacific(p.time)} (${fmtAgo(p.time)})`]);

    const body = el('div', {});
    if (p.doubtful) {
      body.append(
        el('div', { class: 'verdict verdict--fixed' }, 'Probably a faulty sensor', el('p', {}, `The gauge reports “${flood?.[0].toLowerCase()}”, but it has read above flood stage for two days without a break. Creeks here rise and fall within hours.`)),
      );
    } else if (flood) body.append(el('p', { class: 'aqi', style: `--c:${flood[1]}` }, flood[0]));
    const table = el('div', {}, detailTable(rows));
    const chart = el('div', {}, el('p', { class: 'drawer__note' }, 'Loading the last 3 days…'));
    body.append(table, chart);

    const ctl = new AbortController();
    void fetch(`/api/rivers/${encodeURIComponent(p.id)}/history`, { signal: ctl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const h = (await res.json()) as History;
        if (ctl.signal.aborted) return;
        if (h.points.length < 2) throw new Error('no readings');
        const format = h.unit === 'ft' ? fmtLevel : fmtFlow;
        const marks = Object.entries(h.stages ?? {}).flatMap(([k, v]) => (v === null ? [] : [{ value: v, label: FLOOD[k][0], color: FLOOD[k][1] }]));
        const way = p.doubtful ? null : trend(h);
        if (way) rows.splice(1, 0, ['Trend', way]);
        for (const m of marks) rows.push([m.label, `from ${fmtLevel(m.value)}`]);
        table.replaceChildren(detailTable(rows));
        chart.replaceChildren(timeChart(h.points, { label: `${h.unit === 'ft' ? 'Level' : 'Flow'}, last 3 days`, format, minSpan: h.unit === 'ft' ? 1 : 5, marks }));
      })
      .catch(() => {
        if (!ctl.signal.aborted) chart.replaceChildren(el('p', { class: 'drawer__note' }, 'The last 3 days are not available right now.'));
      });

    const links = [
      p.lid ? extLink(`https://water.noaa.gov/gauges/${p.lid}`, 'NOAA gauge page ↗') : null,
      p.usgs ? extLink(`https://waterdata.usgs.gov/monitoring-location/USGS-${p.usgs}/`, 'USGS gauge page ↗') : null,
    ].filter((l) => l !== null);
    const linkRow = el('p', { class: 'drawer__links' });
    links.forEach((l, i) => linkRow.append(i ? ' · ' : '', l));
    body.append(
      linkRow,
      el('p', { class: 'drawer__note' }, 'Level is height above the gauge’s own zero point, not the water’s depth. Preliminary automatic readings from NOAA, USGS and county agencies. Follow official warnings, not this map.'),
    );
    return { kind: p.kind === 'lake' ? 'Lake or reservoir' : 'River gauge', title: p.name, body, dispose: () => ctl.abort() };
  }
}
