import type { ExpressionSpecification, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { detailTable } from '../ui/drawer';
import { DataLayer, el, fmtAgo, type Description } from './base';

/** Altitude bands (feet) and colors; shared with the panel legend. */
export const FLIGHT_ALT_BANDS: [string, string][] = [
  ['Ground', '#6f7d84'],
  ['< 5k ft', '#0f9e86'],
  ['< 15k ft', '#1590c7'],
  ['< 30k ft', '#2f62d9'],
  ['30k ft +', '#6b3fd4'],
];
const EMERGENCY = '#ff3b5c';
const EMERGENCY_SQUAWKS = ['7500', '7600', '7700'];
const SQUAWK_TEXT: Record<string, string> = {
  '7500': '7500 (unlawful interference)',
  '7600': '7600 (radio failure)',
  '7700': '7700 (general emergency)',
};

const CATEGORY: Record<number, string> = {
  2: 'Light (< 15,500 lb)',
  3: 'Small (15,500–75,000 lb)',
  4: 'Large (75,000–300,000 lb)',
  5: 'High-vortex large (e.g. B757)',
  6: 'Heavy (> 300,000 lb)',
  7: 'High performance',
  8: 'Rotorcraft',
  9: 'Glider',
  10: 'Lighter than air',
  11: 'Parachutist',
  12: 'Ultralight / hang glider',
  14: 'Drone (UAV)',
  15: 'Space vehicle',
  16: 'Emergency surface vehicle',
  17: 'Service surface vehicle',
  18: 'Point obstacle',
};
const POS_SOURCE = ['ADS-B', 'ASTERIX', 'MLAT', 'FLARM'];

const altColor: ExpressionSpecification = [
  'case',
  ['in', ['get', 'squawk'], ['literal', EMERGENCY_SQUAWKS]],
  EMERGENCY,
  ['get', 'onGround'],
  FLIGHT_ALT_BANDS[0][1],
  ['step', ['coalesce', ['get', 'altFt'], 0], FLIGHT_ALT_BANDS[1][1], 5000, FLIGHT_ALT_BANDS[2][1], 15000, FLIGHT_ALT_BANDS[3][1], 30000, FLIGHT_ALT_BANDS[4][1]],
];

const ICON = 'bw-plane';
const ICON_DOT = 'bw-plane-dot';

/** Draws a top-down aircraft silhouette pointing north, as an SDF so it can take any color. */
function planeImage(size: number): ImageData {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  const s = size / 32;
  g.scale(s, s);
  g.fillStyle = '#fff';
  g.beginPath();
  // fuselage
  g.moveTo(16, 2);
  g.bezierCurveTo(17.6, 2, 18, 4.5, 18, 7);
  g.lineTo(18, 12.5);
  // right wing
  g.lineTo(29, 18.5);
  g.lineTo(29, 21);
  g.lineTo(18, 17.5);
  g.lineTo(18, 24.5);
  // right tail
  g.lineTo(21.5, 27.5);
  g.lineTo(21.5, 29.5);
  g.lineTo(16, 28);
  // left tail
  g.lineTo(10.5, 29.5);
  g.lineTo(10.5, 27.5);
  g.lineTo(14, 24.5);
  g.lineTo(14, 17.5);
  // left wing
  g.lineTo(3, 21);
  g.lineTo(3, 18.5);
  g.lineTo(14, 12.5);
  g.lineTo(14, 7);
  g.bezierCurveTo(14, 4.5, 14.4, 2, 16, 2);
  g.closePath();
  g.fill();
  return g.getImageData(0, 0, size, size);
}

/** A small round marker for aircraft that report no heading. */
function dotImage(size: number): ImageData {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  g.fillStyle = '#fff';
  g.beginPath();
  g.arc(size / 2, size / 2, size * 0.18, 0, Math.PI * 2);
  g.fill();
  return g.getImageData(0, 0, size, size);
}

function fmtNum(n: unknown, unit: string): string {
  return typeof n === 'number' ? `${n.toLocaleString('en-US')} ${unit}` : '—';
}

export class FlightsLayer extends DataLayer {
  readonly id = 'flights' as const;
  readonly layerIds = ['flights-icon'];
  readonly clickable = ['flights-icon'];
  /** Positions change every update: the open drawer follows the selected aircraft. */
  readonly liveDetails = true;

  protected addToMap(map: MlMap): void {
    if (!map.hasImage(ICON)) map.addImage(ICON, planeImage(64), { sdf: true, pixelRatio: 2 });
    if (!map.hasImage(ICON_DOT)) map.addImage(ICON_DOT, dotImage(64), { sdf: true, pixelRatio: 2 });
    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    // Symbols go above the basemap labels so aircraft are never hidden by place names.
    map.addLayer({
      id: 'flights-icon',
      type: 'symbol',
      source: this.id,
      layout: {
        'icon-image': ['case', ['get', 'hasTrack'], ICON, ICON_DOT],
        'icon-size': ['interpolate', ['linear'], ['zoom'], 6, 0.42, 10, 0.62, 14, 0.85],
        'icon-rotate': ['get', 'track'],
        'icon-rotation-alignment': 'map',
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
        // Higher aircraft drawn on top.
        'symbol-sort-key': ['coalesce', ['get', 'altFt'], 0],
      },
      paint: {
        'icon-color': altColor,
        'icon-opacity': ['case', ['get', 'onGround'], 0.6, 0.95],
        'icon-halo-color': [
          'case',
          ['boolean', ['feature-state', 'selected'], false],
          '#0a84ff',
          ['in', ['get', 'squawk'], ['literal', EMERGENCY_SQUAWKS]],
          'rgba(255,59,92,0.6)',
          '#ffffff',
        ],
        'icon-halo-width': ['case', ['boolean', ['feature-state', 'selected'], false], 2.5, 1.2],
      },
    });
  }

  describe(features: MapGeoJSONFeature[]): Description {
    const f = features[0];
    const p = f.properties as Record<string, unknown>;
    const [lon, lat] = (f.geometry as GeoJSON.Point).coordinates;
    const name = (p.callsign as string | null) || String(p.id).toUpperCase();

    const src = String(p.source ?? 'opensky');
    const isReadsb = src === 'adsb.fi' || src === 'adsb.lol';
    const vr = typeof p.vrateFpm === 'number' ? p.vrateFpm : null;
    const rows: [string, string][] = [
      ['Altitude', p.onGround === true || p.onGround === 'true' ? 'On the ground' : fmtNum(p.altFt, 'ft')],
      ['Ground speed', fmtNum(p.speedKt, 'kt')],
      ['Heading', p.hasTrack === true || p.hasTrack === 'true' ? `${Math.round(Number(p.track))}°` : '—'],
      ['Vertical rate', vr === null ? '—' : vr === 0 ? 'Level' : `${vr > 0 ? '▲' : '▼'} ${Math.abs(vr).toLocaleString('en-US')} ft/min`],
      ['Squawk', p.squawk ? (SQUAWK_TEXT[String(p.squawk)] ?? String(p.squawk)) : '—'],
      ['Aircraft type', (p.typeDesc as string | null) || CATEGORY[Number(p.category)] || 'Not reported'],
      ...(isReadsb
        ? ([
            ['Registration', String(p.registration ?? '—')],
            ...(p.operator ? [['Operator', String(p.operator)]] : []),
          ] as [string, string][])
        : ([['Registered in', String(p.country ?? '—')]] as [string, string][])),
      ['ICAO address', String(p.id).toUpperCase()],
      ['Position', `${lat.toFixed(3)}, ${lon.toFixed(3)} · ${POS_SOURCE[Number(p.posSource)] ?? '—'}`],
      ['Last report', fmtAgo(Number(p.seen))],
    ];
    const body = el('div', {});
    if (EMERGENCY_SQUAWKS.includes(String(p.squawk))) {
      body.append(el('p', { class: 'flight__emergency mono' }, `Emergency squawk ${SQUAWK_TEXT[String(p.squawk)]}`));
    }
    const note = el('p', { class: 'drawer__note' });
    if (src === 'adsb.lol') {
      note.append(
        'Live positions from ',
        el('a', { href: 'https://adsb.lol', target: '_blank', rel: 'noopener noreferrer' }, 'adsb.lol'),
        ' (ODbL 1.0), updated every 60 s. No flight history is kept.',
      );
    } else if (src === 'adsb.fi') {
      note.append(
        'Live positions from ',
        el('a', { href: 'https://adsb.fi', target: '_blank', rel: 'noopener noreferrer' }, 'adsb.fi'),
        ', updated every 30 s. No flight history is kept.',
      );
    } else {
      note.textContent = 'Live positions from the OpenSky Network, updated every 30 s. No flight history is kept.';
    }
    body.append(detailTable(rows), note);
    return { kind: 'Aircraft', title: name, body };
  }
}
