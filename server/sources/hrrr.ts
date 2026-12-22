/**
 * NOAA's HRRR weather model (3 km, a new run every hour, 18 hours ahead or
 * more), from NOAA's public archive on Amazon S3: free, no key.
 * https://registry.opendata.aws/noaa-hrrr-pds/
 *
 * A file holds about 170 fields; its .idx says where each one starts, so only
 * the few needed are downloaded. Each is cut to the box below and kept in
 * memory. Whole-region fields are read, so no saved place is ever sent out.
 */
import { getEnv } from '../runtime.ts';
import { readGrib, type Grid } from '../grib.ts';
import { fetchPatiently } from './source.ts';

const hrrrBase = () => getEnv('HRRR_URL') || 'https://noaa-hrrr-bdp-pds.s3.amazonaws.com';
const HOUR = 3_600_000;
/** The last hour that every run has. */
export const LAST_HOUR = 18;

/** Wider than the map area, mostly to the west, where the rain comes from. */
export const RAIN_BOX = { west: -125, south: 31, east: -113, north: 37.2 };

const FIELDS = {
  reflectivity: { name: 'REFD', level: '1000 m above ground', when: (f: number) => (f ? `${f} hour fcst` : 'anl') },
  temperature: { name: 'TMP', level: '2 m above ground', when: (f: number) => (f ? `${f} hour fcst` : 'anl') },
  gust: { name: 'GUST', level: 'surface', when: (f: number) => (f ? `${f} hour fcst` : 'anl') },
  /** Millimetres in the hour that ends at this forecast hour. */
  rain: { name: 'APCP', level: 'surface', when: (f: number) => `${f - 1}-${f} hour acc fcst` },
} as const;
export type Field = keyof typeof FIELDS;

/** Part of the model grid. */
export interface Patch {
  nx: number;
  ny: number;
  locate: (lon: number, lat: number) => [number, number];
  values: Float32Array;
}

function crop(g: Grid): Patch {
  const b = RAIN_BOX;
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  // The edges of the box are curves on the model grid: walk along them.
  for (let i = 0; i <= 40; i++) {
    const lon = b.west + ((b.east - b.west) * i) / 40;
    const lat = b.south + ((b.north - b.south) * i) / 40;
    for (const [x, y] of [g.locate(lon, b.south), g.locate(lon, b.north), g.locate(b.west, lat), g.locate(b.east, lat)]) {
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
  }
  x0 = Math.max(0, Math.floor(x0) - 1);
  y0 = Math.max(0, Math.floor(y0) - 1);
  x1 = Math.min(g.nx - 1, Math.ceil(x1) + 1);
  y1 = Math.min(g.ny - 1, Math.ceil(y1) + 1);
  const nx = x1 - x0 + 1;
  const ny = y1 - y0 + 1;
  const values = new Float32Array(nx * ny);
  for (let y = 0; y < ny; y++) values.set(g.values.subarray((y + y0) * g.nx + x0, (y + y0) * g.nx + x0 + nx), y * nx);
  return {
    nx,
    ny,
    values,
    locate(lon, lat) {
      const [x, y] = g.locate(lon, lat);
      return [x - x0, y - y0];
    },
  };
}

/** Value between the four cells around a point, or null outside the patch. */
export function sample(p: Patch, lon: number, lat: number): number | null {
  const [x, y] = p.locate(lon, lat);
  const c = Math.floor(x);
  const r = Math.floor(y);
  if (c < 0 || r < 0 || c + 1 >= p.nx || r + 1 >= p.ny) return null;
  const [fx, fy] = [x - c, y - r];
  const i = r * p.nx + c;
  const v = p.values;
  return (v[i] * (1 - fx) + v[i + 1] * fx) * (1 - fy) + (v[i + p.nx] * (1 - fx) + v[i + p.nx + 1] * fx) * fy;
}

export function fileUrl(run: number, hour: number): string {
  const iso = new Date(run).toISOString();
  return `${hrrrBase()}/hrrr.${iso.slice(0, 10).replaceAll('-', '')}/conus/hrrr.t${iso.slice(11, 13)}z.wrfsfcf${String(hour).padStart(2, '0')}.grib2`;
}

let known: { run: number; checked: number } | null = null;

/** Start time of the newest run that is complete. */
export async function latestRun(userAgent: string, signal: AbortSignal): Promise<number> {
  if (known && Date.now() - known.checked < 3 * 60_000) return known.run;
  const top = Math.floor(Date.now() / HOUR) * HOUR;
  for (let back = 0; back <= 6; back++) {
    const run = top - back * HOUR;
    if (known && run <= known.run) break;
    const res = await fetchPatiently(`${fileUrl(run, LAST_HOUR)}.idx`, { method: 'HEAD', headers: { 'User-Agent': userAgent } }, 8000, signal);
    if (res.ok) {
      known = { run, checked: Date.now() };
      return run;
    }
    if (res.status !== 404 && res.status !== 403) throw new Error(`HTTP ${res.status} from NOAA's forecast archive`);
  }
  if (!known || top - known.run > 6 * HOUR) throw new Error('no recent HRRR forecast');
  known.checked = Date.now();
  return known.run;
}

const indexes = new Map<string, Promise<string[][]>>();
const patches = new Map<string, Promise<Patch>>();
/** Downloads at a time: the brief asks for some 30 fields at once. */
const SLOTS = 4;
let busy = 0;
const waiting: (() => void)[] = [];

async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (busy >= SLOTS) await new Promise<void>((go) => waiting.push(go));
  else busy++;
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next(); // hands its slot over
    else busy--;
  }
}

function remember<T>(map: Map<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> {
  const hit = map.get(key);
  if (hit) return hit;
  const p = make();
  map.set(key, p);
  p.catch(() => map.delete(key)); // a failure is tried again next time
  return p;
}

async function download(run: number, hour: number, field: Field, userAgent: string): Promise<Patch> {
  const url = fileUrl(run, hour);
  const headers = { 'User-Agent': userAgent };
  const index = await remember(indexes, url, async () => {
    const res = await fetchPatiently(`${url}.idx`, { headers }, 15_000);
    if (!res.ok) throw new Error(`HTTP ${res.status} from NOAA's forecast archive`);
    return (await res.text()).trim().split('\n').map((l) => l.split(':'));
  });
  const want = FIELDS[field];
  const i = index.findIndex((l) => l[3] === want.name && l[4] === want.level && l[5] === want.when(hour));
  if (i < 0) throw new Error(`HRRR file has no ${want.name} for hour ${hour}`);
  const start = Number(index[i][1]);
  const end = index[i + 1] ? Number(index[i + 1][1]) - 1 : '';
  const res = await fetchPatiently(url, { headers: { ...headers, Range: `bytes=${start}-${end}` } }, 30_000);
  if (res.status !== 206) {
    await res.body?.cancel(); // never read a whole 130 MB file
    throw new Error(`HTTP ${res.status} from NOAA's forecast archive`);
  }
  return crop(readGrib(Buffer.from(await res.arrayBuffer())));
}

/** One field at `hour` hours after the start of `run`. */
export function forecast(run: number, hour: number, field: Field, userAgent: string): Promise<Patch> {
  // Keep this run and its neighbors: a browser may still be showing the one before.
  const keep = [run - HOUR, run, run + HOUR].map((r) => fileUrl(r, 0).split('.wrfsfcf')[0]);
  for (const map of [indexes, patches] as Map<string, unknown>[]) for (const k of map.keys()) if (!keep.some((r) => k.startsWith(r))) map.delete(k);
  return remember(patches, `${fileUrl(run, hour)}#${field}`, () => inTurn(() => download(run, hour, field, userAgent)));
}
