import type { ExpressionSpecification, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { detailTable } from '../ui/drawer';
import { aqiCategory } from './air';
import { DataLayer, el, extLink, fmtAgo, fmtPacific, type Description, type FC } from './base';

/** Age bands (hours) and colors; shared with the panel legend. */
export const FIRE_AGE_BANDS: [string, string][] = [
  ['< 3 h', '#ff4d2e'],
  ['< 12 h', '#ff9a3d'],
  ['< 24 h', '#a8674a'],
];
const COLOR_FIXED = '#6f8088';
const COLOR_LIKELY = '#ffd23f';
const COLOR_OFFICIAL = '#ff3df0';
export const FIRE_LEGEND: [string, string][] = [...FIRE_AGE_BANDS, ['Official incident (ring)', COLOR_OFFICIAL], ['Likely fire (ring)', COLOR_LIKELY], ['Fixed heat source', COLOR_FIXED]];

const isFixed: ExpressionSpecification = ['==', ['get', 'verdict'], 'fixed'];

const VERDICT: Record<string, [string, string]> = {
  official: ['Official fire incident', 'This heat is where CAL FIRE lists a fire.'],
  likely: ['Likely a fire', 'Other evidence backs this one up. It may be a planned or farm burn.'],
  fixed: ['Likely a fixed heat source', 'Hot on most recent days and weak: typical of a refinery, landfill, cement plant or solar site.'],
  unconfirmed: ['Unconfirmed', 'Not enough evidence either way. New or small fires start out like this.'],
};

const ageColor: ExpressionSpecification = [
  'step',
  ['get', 'ageH'],
  FIRE_AGE_BANDS[0][1],
  3,
  FIRE_AGE_BANDS[1][1],
  12,
  FIRE_AGE_BANDS[2][1],
];

/** Fire radiative power (MW) to marker radius. */
const radius: ExpressionSpecification = [
  'interpolate',
  ['linear'],
  ['get', 'frp'],
  0, 3,
  10, 4.5,
  50, 6.5,
  200, 9,
  1000, 14,
];

export class FiresLayer extends DataLayer {
  readonly id = 'fires' as const;
  readonly layerIds = ['fires-glow', 'fires-likely', 'fires-circle'];
  readonly clickable = ['fires-circle'];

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

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    map.addLayer(
      {
        id: 'fires-glow',
        type: 'circle',
        source: this.id,
        filter: ['all', ['<', ['get', 'ageH'], 3], ['!', isFixed]],
        paint: {
          'circle-radius': ['*', radius, 2.2],
          'circle-color': FIRE_AGE_BANDS[0][1],
          'circle-opacity': 0.16,
          'circle-blur': 0.8,
        },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: 'fires-likely',
        type: 'circle',
        source: this.id,
        filter: ['in', ['get', 'verdict'], ['literal', ['official', 'likely']]],
        paint: {
          'circle-radius': ['+', radius, 4],
          'circle-color': 'rgba(0,0,0,0)',
          'circle-stroke-color': ['case', ['==', ['get', 'verdict'], 'official'], COLOR_OFFICIAL, COLOR_LIKELY],
          'circle-stroke-width': 1.75,
        },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: 'fires-circle',
        type: 'circle',
        source: this.id,
        filter: ['any', ['!', isFixed], ['>=', ['zoom'], 9]], // refineries and the like only close up
        layout: { 'circle-sort-key': ['-', ['case', isFixed, -100, 0], ['get', 'ageH']] }, // newest on top, fixed sources at the bottom
        paint: {
          'circle-radius': radius,
          'circle-color': ['case', isFixed, COLOR_FIXED, ageColor],
          'circle-opacity': ['case', isFixed, 0.6, 0.9],
          'circle-stroke-color': ['case', ['boolean', ['feature-state', 'selected'], false], '#ffffff', 'rgba(0,0,0,0.65)'],
          'circle-stroke-width': ['case', ['boolean', ['feature-state', 'selected'], false], 2.5, 0.75],
        },
      },
      beforeId,
    );
  }

  describe(features: MapGeoJSONFeature[]): Description {
    // A single fire often shows up as several neighbouring pixels: summarise them.
    const seen = new Set<unknown>();
    const list = features
      .filter((f) => !seen.has(f.id) && seen.add(f.id))
      .map((f) => ({ f, p: f.properties as Record<string, unknown> }))
      .sort((a, b) => Number(b.p.frp) - Number(a.p.frp));
    const top = list[0];
    const [lon, lat] = (top.f.geometry as GeoJSON.Point).coordinates;

    const rows: [string, string][] = [
      ['Detected', `${fmtPacific(Number(top.p.time))} (${fmtAgo(Number(top.p.time))})`],
      ['Radiative power', `${Number(top.p.frp).toLocaleString('en-US', { maximumFractionDigits: 1 })} MW`],
      ['Confidence', String(top.p.confidence ?? 'not given')],
      ['Satellite', `${top.p.satellite} (VIIRS)${top.p.daynight ? ` · ${top.p.daynight} pass` : ''}`],
      ['Brightness', top.p.brightK ? `${Number(top.p.brightK).toFixed(0)} K` : '—'],
      ['Location', `${lat.toFixed(4)}, ${lon.toFixed(4)}`],
    ];
    const p = top.p;
    const [verdict, why] = VERDICT[String(p.verdict)] ?? VERDICT.unconfirmed;
    const has = (v: unknown) => v !== null && v !== undefined;
    const scans = Number(p.goesScans);
    const size = [
      has(p.incidentAcres) ? `${Number(p.incidentAcres).toLocaleString('en-US')} acres` : 'size not given',
      has(p.incidentContained) ? `${p.incidentContained}% contained` : 'containment not given',
    ].join(', ');
    const checks: [string, string][] = [
      [
        'CAL FIRE',
        !has(p.incident) ? 'Not available right now' : p.incident ? `${p.incident}: ${size}. Reported start ${Number(p.incidentKm) < 1 ? 'under 1' : p.incidentKm} km away` : 'No incident listed here (small fires usually are not)',
      ],
      [
        'GOES satellites',
        !has(p.goesScans)
          ? 'Not available right now'
          : scans
            ? `Saw heat here in ${scans} ${scans === 1 ? 'scan' : 'scans'}, ${fmtPacific(Number(p.goesFirst))} to ${fmtPacific(Number(p.goesLast))}`
            : 'Saw nothing here (they miss small fires)',
      ],
      ['Hot days', `${p.hotDays} of the last 5`],
      ['Smoke above', !has(p.smoke) ? 'Not available right now' : p.smoke === 'none' ? 'None mapped' : `${String(p.smoke)[0].toUpperCase()}${String(p.smoke).slice(1)} plume overhead`],
      [
        'Air nearby',
        has(p.airAqi)
          ? `PM2.5 AQI ${p.airAqi} (${aqiCategory(Number(p.airAqi))[1].toLowerCase()}) at ${p.airSite}, ${Number(p.airKm) < 1 ? 'under 1' : p.airKm} km away, ${fmtPacific(Number(p.airTime))}`
          : 'No monitor reporting within 25 km',
      ],
    ];
    const incidentLink = p.incidentUrl ? extLink(String(p.incidentUrl), 'CAL FIRE incident page ↗') : null;
    const body = el(
      'div',
      {},
      el('div', { class: `verdict verdict--${p.verdict}` }, el('b', {}, verdict), el('p', {}, why)),
      el('h3', { class: 'drawer__sub' }, 'Cross-checks'),
      detailTable(checks),
      incidentLink && el('p', { class: 'drawer__links' }, incidentLink),
      el('h3', { class: 'drawer__sub' }, 'Detection'),
      detailTable(rows),
    );
    if (Number(p.spotCount) > 1) {
      body.append(
        el('h3', { class: 'drawer__sub' }, `Whole spot: ${Number(p.spotCount).toLocaleString('en-US')} detections`),
        el(
          'p',
          { class: 'drawer__list' },
          `Combined ${Number(p.spotFrp).toLocaleString('en-US', { maximumFractionDigits: 0 })} MW over the last 24 h`,
        ),
      );
    }
    body.append(
      el(
        'p',
        { class: 'drawer__note' },
        'An automatic estimate, not an official fire report: for emergencies follow CAL FIRE and local alerts. Each detection is a 375 m pixel ' +
          'that was unusually hot when the satellite passed. Data: NASA FIRMS, CAL FIRE, NOAA HMS, EPA AirNow and local air agencies (preliminary).',
      ),
    );
    return { kind: 'Satellite heat detection', title: `${Number(top.p.frp).toFixed(1)} MW · ${fmtAgo(Number(top.p.time))}`, body };
  }
}
