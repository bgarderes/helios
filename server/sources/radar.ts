/**
 * Rain: what the radars see now, and where a weather model expects it over
 * the next 12 hours. Free, no key.
 *
 * - Now and the last hour: NOAA's national radar mosaic (MRMS), a new image
 *   every 2 minutes. https://opengeo.ncep.noaa.gov/geoserver/www/index.html
 * - Next 12 hours: simulated radar from the HRRR model, one image per hour,
 *   drawn here in the colors NOAA uses for the real one.
 *
 * The source lists the frames; an image is made only when a browser asks.
 */
import type { FastifyInstance } from 'fastify';
import { getEnv } from '../runtime.ts';
import { palettePng } from '../png.ts';
import { forecast, LAST_HOUR, latestRun, RAIN_BOX, sample, type Patch } from './hrrr.ts';
import { fetchPatiently, type FeatureCollection, type SourceOptions } from './source.ts';

const wmsUrl = () => getEnv('RADAR_URL') || 'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows';
const LAYER = 'conus_bref_qcd';
const MIN = 60_000;
const HOUR = 60 * MIN;
const PAST_STEP = 10 * MIN;
const PAST_FRAMES = 6;
export const FORECAST_HOURS = 12;

// ---------------------------------------------------------------- the picture: Web Mercator over RAIN_BOX

const R = 6_378_137;
const RAD = Math.PI / 180;
const mercY = (lat: number) => R * Math.log(Math.tan(Math.PI / 4 + (lat * RAD) / 2));
const X0 = R * RAIN_BOX.west * RAD;
const X1 = R * RAIN_BOX.east * RAD;
const Y0 = mercY(RAIN_BOX.south);
const Y1 = mercY(RAIN_BOX.north);
const heightFor = (width: number) => Math.round((width * (Y1 - Y0)) / (X1 - X0));

/** NOAA's own radar colors by strength (dBZ), measured against its raw data on 2026-12-21. */
const COLORS: [number, string][] = [
  [5, '6376a8'], [10, '435e9f'], [15, '5eadcf'], [17.5, '58c2b9'], [20, '52d6a2'], [25, '0ed614'], [30, '0b880f'],
  [35, '095e09'], [40, 'ffe200'], [45, 'ffb100'], [50, 'ff0000'], [60, 'b40000'],
];
/** Weaker echoes rarely reach the ground. */
const MIN_DBZ = 5;
const MAX_DBZ = 60;
const STEP = 0.5;
const rgb = (hex: string) => [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
const PALETTE: [number, number, number, number][] = [[0, 0, 0, 0]];
for (let v = MIN_DBZ; v <= MAX_DBZ; v += STEP) {
  const i = Math.max(1, COLORS.findIndex(([d]) => d >= v));
  const [d0, c0] = COLORS[i - 1];
  const [d1, c1] = COLORS[i];
  const t = (v - d0) / (d1 - d0);
  const [a, b] = [rgb(c0), rgb(c1)];
  PALETTE.push([...a.map((x, k) => Math.round(x + (b[k] - x) * t)), 255] as [number, number, number, number]);
}

const FORECAST_WIDTH = 900;

export function drawForecast(patch: Patch): Buffer {
  const width = FORECAST_WIDTH;
  const height = heightFor(width);
  const px = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const my = Y1 - ((y + 0.5) / height) * (Y1 - Y0);
    const lat = (2 * Math.atan(Math.exp(my / R)) - Math.PI / 2) / RAD;
    for (let x = 0; x < width; x++) {
      const lon = RAIN_BOX.west + ((x + 0.5) / width) * (RAIN_BOX.east - RAIN_BOX.west);
      const v = sample(patch, lon, lat);
      if (v !== null && v >= MIN_DBZ) px[y * width + x] = 1 + Math.round((Math.min(v, MAX_DBZ) - MIN_DBZ) / STEP);
    }
  }
  return palettePng(width, height, px, PALETTE);
}

async function radarImage(time: number, userAgent: string): Promise<Buffer> {
  const width = 1400;
  const q = new URLSearchParams({
    service: 'WMS', version: '1.3.0', request: 'GetMap', layers: LAYER, styles: '', format: 'image/png', transparent: 'true',
    crs: 'EPSG:3857', bbox: [X0, Y0, X1, Y1].map((n) => n.toFixed(1)).join(','), width: String(width), height: String(heightFor(width)), time: new Date(time).toISOString(),
  });
  const res = await fetchPatiently(`${wmsUrl()}?${q}`, { headers: { 'User-Agent': userAgent }, redirect: 'error' }, 15_000);
  // Errors come back as XML with status 200.
  if (!res.ok || !(res.headers.get('content-type') ?? '').startsWith('image/png')) throw new Error(`radar image unavailable (${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

// ---------------------------------------------------------------- frames

export interface RadarFrameMeta {
  id: string;
  time: number;
  forecast: boolean;
  run?: number;
  hour?: number;
}
type Frame = RadarFrameMeta;
const offered = new Map<string, Frame>();
const images = new Map<string, Promise<Buffer>>();

export function getRadarFrame(id: string): RadarFrameMeta | undefined {
  return offered.get(id);
}

/** Streamable past MRMS radar PNG fetch (for Cloudflare Worker zero-CPU proxy). */
export async function fetchPastRadarResponse(time: number, userAgent: string): Promise<Response> {
  const width = 1400;
  const q = new URLSearchParams({
    service: 'WMS', version: '1.3.0', request: 'GetMap', layers: LAYER, styles: '', format: 'image/png', transparent: 'true',
    crs: 'EPSG:3857', bbox: [X0, Y0, X1, Y1].map((n) => n.toFixed(1)).join(','), width: String(width), height: String(heightFor(width)), time: new Date(time).toISOString(),
  });
  const res = await fetchPatiently(`${wmsUrl()}?${q}`, { headers: { 'User-Agent': userAgent }, redirect: 'error' }, 15_000);
  if (!res.ok || !(res.headers.get('content-type') ?? '').startsWith('image/png')) {
    await res.body?.cancel().catch(() => {});
    return new Response(JSON.stringify({ error: 'rain image unavailable' }), { status: 502, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  }
  return new Response(res.body, { status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=7200, immutable' } });
}

/** The newest image, and the ones closest to each full ten minutes before it. */
export function pickPast(times: number[]): number[] {
  const newest = Math.max(...times);
  const out = new Set<number>([newest]);
  let mark = Math.floor((newest - 4 * MIN) / PAST_STEP) * PAST_STEP;
  for (let i = 0; i < PAST_FRAMES; i++, mark -= PAST_STEP) {
    const t = times.reduce((a, b) => (Math.abs(b - mark) < Math.abs(a - mark) ? b : a));
    if (Math.abs(t - mark) <= PAST_STEP / 2) out.add(t);
  }
  return [...out].sort((a, b) => a - b);
}

async function pastFrames(userAgent: string, signal: AbortSignal): Promise<Frame[]> {
  const res = await fetchPatiently(`${wmsUrl()}?service=WMS&version=1.3.0&request=GetCapabilities`, { headers: { 'User-Agent': userAgent } }, 8000, signal);
  if (!res.ok) throw new Error(`HTTP ${res.status} from NOAA radar`);
  const list = /<Dimension name="time"[^>]*>([^<]+)</.exec(await res.text())?.[1] ?? '';
  const times = list.split(',').map((s) => Date.parse(s.trim())).filter(Number.isFinite);
  if (!times.length) throw new Error('NOAA radar lists no images');
  if (Date.now() - Math.max(...times) > HOUR) throw new Error('NOAA radar images are over an hour old');
  return pickPast(times).map((time) => ({ id: `now-${time}`, time, forecast: false }));
}

async function forecastFrames(userAgent: string, signal: AbortSignal): Promise<Frame[]> {
  const run = await latestRun(userAgent, signal);
  const first = Math.floor(Date.now() / HOUR) * HOUR + HOUR;
  return Array.from({ length: FORECAST_HOURS }, (_, i) => first + i * HOUR)
    .map((time) => ({ id: `fc-${run}-${time}`, time, forecast: true, run, hour: (time - run) / HOUR }))
    .filter((f) => f.hour <= LAST_HOUR);
}

export function radarSource(userAgent: string): Omit<SourceOptions, 'id'> {
  return {
    intervalMs: 4 * MIN,
    async fetch(signal): Promise<FeatureCollection> {
      const [past, next] = await Promise.allSettled([pastFrames(userAgent, signal), forecastFrames(userAgent, signal)]);
      if (past.status === 'rejected' && next.status === 'rejected') throw past.reason;
      const frames = [...(past.status === 'fulfilled' ? past.value : []), ...(next.status === 'fulfilled' ? next.value : [])];
      for (const f of frames) offered.set(f.id, f);
      for (const [id, f] of offered) {
        if (Date.now() - f.time < 3 * HOUR && !(f.run && frames.some((x) => x.run && x.run - f.run! > 2 * HOUR))) continue;
        offered.delete(id);
        images.delete(id);
      }
      const why = (r: PromiseRejectedResult) => (r.reason instanceof Error ? r.reason.message : String(r.reason));
      const note = past.status === 'rejected' ? `Forecast only: ${why(past)}` : next.status === 'rejected' ? `No forecast: ${why(next)}` : undefined;
      const run = next.status === 'fulfilled' ? next.value[0]?.run : undefined;
      return {
        type: 'FeatureCollection',
        features: frames.map(({ id, time, forecast: ahead, run, hour }) => ({
          type: 'Feature',
          id,
          geometry: null,
          properties: { id, time, forecast: ahead, ...(ahead ? { run, hour } : {}) },
        })),
        ...(note ? { note } : {}),
        ...(run ? { detail: `Forecast from the ${new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric' }).format(run)} model run` } : {}),
      };
    },
  };
}

export function registerRadarImages(app: FastifyInstance, userAgent: string): void {
  app.get('/api/radar', async () => ({ box: RAIN_BOX }));
  app.get<{ Params: { file: string } }>('/api/radar/:file', async (req, reply) => {
    const frame = offered.get(req.params.file.replace(/\.png$/, ''));
    if (!frame) return reply.code(404).send({ error: 'no such image' });
    let image = images.get(frame.id);
    if (!image) {
      image = frame.forecast ? forecast(frame.run!, frame.hour!, 'reflectivity', userAgent).then(drawForecast) : radarImage(frame.time, userAgent);
      images.set(frame.id, image);
      image.catch(() => images.delete(frame.id));
    }
    try {
      return reply.type('image/png').header('Cache-Control', 'private, max-age=7200, immutable').send(await image);
    } catch (err) {
      req.log.warn({ err: (err as Error).message }, 'rain image failed');
      return reply.code(502).header('Cache-Control', 'no-store').send({ error: 'rain image unavailable' });
    }
  });
}
