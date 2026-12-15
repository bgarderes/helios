import type { ExpressionSpecification, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { detailTable } from '../ui/drawer';
import { DataLayer, el, extLink, fmtAgo, fmtPacific, type Description, type FC } from './base';

/** [gust or wind below this many mph, label, color] */
const BANDS: [number, string, string][] = [
  [10, '< 10 mph', '#7f9aa3'],
  [25, '10–25 mph', '#8fe0c0'],
  [40, '25–40 mph', '#ffe14d'],
  [58, '40–58 mph', '#ff9900'],
  [Infinity, '58 mph +', '#ff3b5c'],
];
export const WIND_LEGEND: [string, string][] = BANDS.map(([, l, c]) => [l, c]);

const POINTS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
export const compass = (deg: number) => POINTS[Math.round(deg / 22.5) % 16];

/** "12 mph from the NE, gusts 25 mph" */
export function fmtWind(mph: number, gust: number | null, dir: number | null): string {
  const base = mph === 0 ? 'Calm' : `${mph} mph${dir === null ? '' : ` from ${compass(dir)}`}`;
  return gust !== null && gust > mph ? `${base}, gusts ${gust} mph` : base;
}

const KIND: Record<string, string> = { airport: 'Airport', hills: 'Hills and canyons', coast: 'Harbor or coast' };
const ICON = 'bw-wind';
const ICON_CALM = 'bw-wind-calm';

/** One-color shapes (SDF), so the map can tint them. The arrow points up. */
function image(draw: (g: CanvasRenderingContext2D) => void): ImageData {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  g.scale(2, 2);
  g.fillStyle = '#fff';
  g.beginPath();
  draw(g);
  g.fill();
  return g.getImageData(0, 0, 64, 64);
}

export class WindLayer extends DataLayer {
  readonly id = 'wind' as const;
  readonly layerIds = ['wind-arrow'];
  readonly clickable = ['wind-arrow'];

  protected prepare(fc: FC): FC {
    return {
      ...fc,
      features: fc.features.map((f) => {
        const p = f.properties as Record<string, unknown>;
        // Arrows fly with the wind: reports say where it comes from.
        const moving = typeof p.dir === 'number';
        return { ...f, properties: { ...p, top: Math.max(Number(p.mph), Number(p.gustMph ?? 0)), moving, turn: moving ? (Number(p.dir) + 180) % 360 : 0 } };
      }),
    };
  }

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    if (!map.hasImage(ICON))
      map.addImage(
        ICON,
        image((g) => {
          for (const [x, y] of [[16, 3], [24, 13], [18.2, 11.6], [18.2, 28], [13.8, 28], [13.8, 11.6], [8, 13]]) g.lineTo(x, y);
          g.closePath();
        }),
        { sdf: true, pixelRatio: 2 },
      );
    if (!map.hasImage(ICON_CALM)) map.addImage(ICON_CALM, image((g) => g.arc(16, 16, 5, 0, Math.PI * 2)), { sdf: true, pixelRatio: 2 });
    map.addSource(this.id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    const color = ['step', ['get', 'top'], BANDS[0][2], ...BANDS.slice(1).flatMap(([, , c], i) => [BANDS[i][0], c])] as unknown as ExpressionSpecification;
    map.addLayer(
      {
        id: 'wind-arrow',
        type: 'symbol',
        source: this.id,
        layout: {
          'icon-image': ['case', ['get', 'moving'], ICON, ICON_CALM],
          'icon-size': ['interpolate', ['linear'], ['zoom'], 6, 0.6, 11, 0.9],
          'icon-rotate': ['get', 'turn'],
          'icon-rotation-alignment': 'map',
          'icon-padding': 1,
          // Where stations crowd together the windiest one is shown.
          'symbol-sort-key': ['-', 0, ['get', 'top']],
          'text-field': ['step', ['zoom'], '', 8.5, ['to-string', ['get', 'top']]],
          'text-font': ['Noto Sans Bold'],
          'text-size': 10.5,
          'text-variable-anchor': ['left', 'right', 'bottom'],
          'text-radial-offset': 1.1,
          'text-optional': true,
        },
        paint: {
          'icon-color': color,
          'icon-halo-color': ['case', ['boolean', ['feature-state', 'selected'], false], '#ffffff', 'rgba(0,0,0,0.8)'],
          'icon-halo-width': ['case', ['boolean', ['feature-state', 'selected'], false], 2.5, 1.2],
          'text-color': color,
          'text-halo-color': 'rgba(0,0,0,0.85)',
          'text-halo-width': 1.2,
        },
      },
      beforeId,
    );
  }

  describe(features: MapGeoJSONFeature[]): Description {
    const p = features[0].properties as Record<string, unknown>;
    const num = (k: string) => (typeof p[k] === 'number' ? (p[k] as number) : null);
    const mph = Number(p.mph);
    const dir = num('dir');
    const rows: [string, string][] = [['Wind', fmtWind(mph, null, dir)]];
    if (dir === null && mph > 0) rows[0][1] += ', direction variable or not given';
    rows.push(['Gusts', num('gustMph') === null ? 'None reported' : `${num('gustMph')} mph`]);
    const peakTime = num('peakTime');
    if (num('peakMph') !== null) rows.push(['Top gust today', `${num('peakMph')} mph${peakTime ? ` at ${fmtPacific(peakTime)}` : ''}`]);
    if (num('tempF') !== null) rows.push(['Temperature', `${num('tempF')} °F`]);
    if (num('humidity') !== null) rows.push(['Humidity', `${num('humidity')}%`]);
    const time = Number(p.time);
    rows.push(['Measured', `${fmtPacific(time)} (${fmtAgo(time)})`], ['Station', `${p.id} · ${KIND[String(p.kind)] ?? ''}`]);
    const body = el('div', {}, detailTable(rows));
    const id = encodeURIComponent(String(p.id));
    const link =
      p.kind === 'coast'
        ? extLink(`https://www.ndbc.noaa.gov/station_page.php?station=${id.toLowerCase()}`, 'Station page at NOAA ↗')
        : extLink(`https://mesonet.agron.iastate.edu/sites/site.php?station=${id}&network=${p.kind === 'airport' ? 'CA_ASOS' : 'CA_DCP'}`, 'Station page ↗');
    if (link) body.append(el('p', { class: 'drawer__links' }, link));
    body.append(
      el('p', { class: 'drawer__note' }, `The arrow points where the wind is going; the number is the gust, or the wind when no gust is reported. Preliminary data${p.kind === 'coast' ? ' from NOAA’s National Data Buoy Center.' : ', via the Iowa Environmental Mesonet. Hill stations report about once an hour.'}`),
    );
    return { kind: 'Wind station', title: String(p.name), body };
  }
}
