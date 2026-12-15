/**
 * Fine particle pollution (PM2.5, the part of smoke that matters most) at
 * official air monitors: EPA AirNow hourly files, public, no key.
 * https://docs.airnowapi.org/docs/HourlyAQObsFactSheet.pdf
 *
 * One file per UTC hour, published about 35 min into the next one. Monitors
 * report at different speeds, so each shows its newest value of the last
 * few files. AirNow data are preliminary, and the UI says so.
 */
import { inArea } from '../geo.ts';
import type { FeatureCollection, SourceOptions } from './source.ts';

const BASE = process.env.AIRNOW_FILES_URL || 'https://s3-us-west-1.amazonaws.com/files.airnowtech.org/airnow';
const HOUR_MS = 3_600_000;
/** How many hourly files to look through, newest first. */
const HOURS = 4;

export interface AirSite {
  id: string;
  name: string;
  agency: string | null;
  lon: number;
  lat: number;
  /** NowCast AQI for PM2.5, as published. */
  aqi: number;
  /** Hourly concentration, µg/m³. */
  pm25: number | null;
  /** Start of the hour measured. */
  time: number;
}

/** Every field in these files is quoted and none contains a quote. */
function cells(line: string): string[] {
  return line.replace(/^"|"\s*$/g, '').split('","');
}

export function parseAir(text: string, time: number): AirSite[] {
  const lines = text.trim().split(/\r?\n/);
  const header = cells(lines[0]);
  const col = (name: string) => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`AirNow file has no ${name} column`);
    return i;
  };
  const [id, name, status, lat, lon, agency, aqi, pm] = ['AQSID', 'SiteName', 'Status', 'Latitude', 'Longitude', 'DataSource', 'PM25_AQI', 'PM25'].map(col);
  const out: AirSite[] = [];
  for (const line of lines.slice(1)) {
    const c = cells(line);
    if (c.length !== header.length || c[status] !== 'Active' || c[aqi] === '') continue;
    const x = Number(c[lon]);
    const y = Number(c[lat]);
    const v = Number(c[aqi]);
    if (!Number.isFinite(v) || !inArea(x, y)) continue;
    out.push({ id: c[id], name: c[name], agency: c[agency] || null, lon: x, lat: y, aqi: Math.round(v), pm25: c[pm] === '' ? null : Number(c[pm]), time });
  }
  return out;
}

const files = new Map<number, { etag: string | null; sites: AirSite[] }>();

export async function loadAir(userAgent: string, signal: AbortSignal): Promise<AirSite[]> {
  const top = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
  const hours = Array.from({ length: HOURS }, (_, i) => top - i * HOUR_MS);
  const results = await Promise.allSettled(
    hours.map(async (t) => {
      const ymdh = new Date(t).toISOString().slice(0, 13).replace(/\D/g, '');
      const prev = files.get(t);
      const headers: Record<string, string> = { 'User-Agent': userAgent };
      if (prev?.etag) headers['If-None-Match'] = prev.etag;
      const res = await fetch(`${BASE}/${ymdh.slice(0, 4)}/${ymdh.slice(0, 8)}/HourlyAQObs_${ymdh}.dat`, { signal, headers });
      if (res.status === 304 && prev) return;
      if (res.status === 404 || res.status === 403) return; // not published yet
      if (!res.ok) throw new Error(`HTTP ${res.status} from AirNow`);
      files.set(t, { etag: res.headers.get('etag'), sites: parseAir(await res.text(), t) });
    }),
  );
  for (const t of files.keys()) if (!hours.includes(t)) files.delete(t);
  const newest = new Map<string, AirSite>();
  for (const t of hours) for (const s of files.get(t)?.sites ?? []) if (!newest.has(s.id)) newest.set(s.id, s);
  if (!newest.size) {
    const bad = results.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
    throw bad?.reason instanceof Error ? bad.reason : new Error('no recent AirNow file');
  }
  return [...newest.values()];
}

export function airSource(userAgent: string): Omit<SourceOptions, 'id'> {
  return {
    intervalMs: 15 * 60_000,
    timeoutMs: 45_000,
    async fetch(signal): Promise<FeatureCollection> {
      const sites = await loadAir(userAgent, signal);
      const high = sites.filter((s) => s.aqi > 100).length;
      return {
        type: 'FeatureCollection',
        features: sites.map(({ lon, lat, ...p }) => ({ type: 'Feature', id: p.id, geometry: { type: 'Point', coordinates: [lon, lat] }, properties: p })),
        detail: `${high} of ${sites.length} monitors above AQI 100 · preliminary data`,
      };
    },
  };
}
