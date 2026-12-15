/**
 * Wind at ground stations, no key:
 *
 *  - Iowa Environmental Mesonet (Iowa State University), which republishes
 *    the airport stations (ASOS/AWOS) and the fire-weather stations in the
 *    mountains and canyons (RAWS and county gauges, network CA_DCP).
 *    https://mesonet.agron.iastate.edu/api/
 *  - NOAA NDBC harbor and pier stations, shared with the Buoys layer.
 *
 * Airports report every 5 to 60 minutes, RAWS once an hour.
 */
import type { FastifyBaseLogger } from 'fastify';
import { inArea } from '../geo.ts';
import { loadSea } from './buoys.ts';
import { fetchJson, type FeatureCollection, type SourceOptions } from './source.ts';

const IEM = process.env.IEM_URL || 'https://mesonet.agron.iastate.edu/api/1';
const HOUR_MS = 3_600_000;
const MAX_AGE_MS = 2.5 * HOUR_MS;
const MPH_PER_KT = 1.15078;
/** Faster than anything plausible here: a broken sensor. */
const MAX_MPH = 150;

export interface WindStation {
  id: string;
  name: string;
  kind: 'airport' | 'hills' | 'coast';
  lon: number;
  lat: number;
  mph: number;
  gustMph: number | null;
  /** Degrees the wind comes from; null when calm or variable. */
  dir: number | null;
  /** Highest gust since midnight. */
  peakMph: number | null;
  peakTime: number | null;
  tempF: number | null;
  humidity: number | null;
  time: number;
}

interface IemRow {
  station: string;
  name: string;
  utc_valid: string | null;
  lon: number;
  lat: number;
  sknt: number | null;
  gust: number | null;
  drct: number | null;
  tmpf: number | null;
  relh: number | null;
  max_gust: number | null;
  utc_max_gust_ts: string | null;
}

const KEEP_UPPER = new Set(['AFB', 'NAS', 'NAF', 'MCAS', 'NAWS', 'AAF', 'CDF', 'AWOS', 'APCD', 'NE', 'NW', 'SE', 'SW', 'SSE', 'SSW', 'NNE', 'NNW']);
const LOWER = new Set(['at', 'of', 'the', 'and', 'near']);
/** "BEVERLY HILLS - RAWS #5108" to "Beverly Hills". */
export function stationName(raw: string): string {
  const s = raw
    .replace(/[\s-]*\b(LERT|ALERT)\s*(#.*|\d*)$/i, '')
    .replace(/[\s-]*\bRAWS\b/i, '')
    .replace(/\s*#\s*\d+/, '')
    .replace(/\s*\((AWOS|AUT|WAS [A-Z0-9]+|BDF)\)/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (s !== s.toUpperCase()) return s;
  return s
    .split(' ')
    .map((w, i) => (KEEP_UPPER.has(w) || /\d/.test(w) ? w : i && LOWER.has(w.toLowerCase()) ? w.toLowerCase() : w.toLowerCase().replace(/(^|[-(/.])([a-z])/g, (_m, a: string, b: string) => a + b.toUpperCase())))
    .join(' ')
    .replace(/\bAfb\b/, 'AFB');
}

const speed = (kt: number | null): number | null => {
  if (kt === null || !Number.isFinite(kt) || kt < 0) return null;
  const v = Math.round(kt * MPH_PER_KT);
  return v > MAX_MPH ? null : v;
};

export function parseIem(json: { data: IemRow[] }, kind: WindStation['kind'], now: number): WindStation[] {
  if (!Array.isArray(json?.data)) throw new Error('unexpected format from Iowa Mesonet');
  const out: WindStation[] = [];
  for (const r of json.data) {
    const time = Date.parse(r.utc_valid ?? '');
    const mph = speed(r.sknt);
    if (mph === null || !(now - time < MAX_AGE_MS) || !/^[A-Z0-9]{3,8}$/.test(r.station) || !inArea(r.lon, r.lat)) continue;
    const gust = speed(r.gust);
    const peak = speed(r.max_gust);
    out.push({
      id: r.station,
      name: stationName(r.name),
      kind,
      lon: r.lon,
      lat: r.lat,
      mph,
      gustMph: gust !== null && gust > mph ? gust : null,
      dir: mph === 0 || r.drct === null ? null : Math.round(r.drct) % 360,
      peakMph: peak || null,
      peakTime: peak && r.utc_max_gust_ts ? Date.parse(r.utc_max_gust_ts) || null : null,
      tempF: r.tmpf === null ? null : Math.round(r.tmpf),
      humidity: r.relh === null ? null : Math.round(r.relh),
      time,
    });
  }
  return out;
}

export function windSource(userAgent: string, log: FastifyBaseLogger): Omit<SourceOptions, 'id'> {
  const headers = { 'User-Agent': userAgent, Accept: 'application/json' };
  const lastGood = new Map<string, WindStation[]>();
  return {
    // The mountain list covers all of California, about 3.5 MB: no need to ask more often than it changes.
    intervalMs: 15 * 60_000,
    timeoutMs: 90_000,
    async fetch(signal) {
      const now = Date.now();
      const iem = (network: string, kind: WindStation['kind']) => async () => parseIem(await fetchJson(`${IEM}/currents.json?network=${network}&minutes=150`, { signal, headers }), kind, now);
      const jobs: [string, () => Promise<WindStation[]>][] = [
        [
          'harbors',
          async () =>
            (await loadSea(userAgent)).flatMap((s): WindStation[] =>
              s.sea || s.windMph === null
                ? []
                : [{ id: s.id, name: s.name, kind: 'coast', lon: s.lon, lat: s.lat, mph: s.windMph, gustMph: s.gustMph !== null && s.gustMph > s.windMph ? s.gustMph : null, dir: s.windMph === 0 ? null : s.windDir, peakMph: null, peakTime: null, tempF: s.airF, humidity: null, time: s.time }],
            ),
        ],
        ['airports', iem('CA_ASOS', 'airport')],
        ['mountains', iem('CA_DCP', 'hills')],
      ];
      const results = await Promise.allSettled(jobs.map(([, run]) => run()));
      const failed: string[] = [];
      results.forEach((r, i) => {
        const name = jobs[i][0];
        if (r.status === 'fulfilled') lastGood.set(name, r.value);
        else {
          failed.push(name);
          log.warn({ source: 'wind', feed: name, err: String(r.reason?.message ?? r.reason) }, 'wind feed failed');
        }
      });
      if (failed.length === jobs.length) throw new Error('all wind feeds failed');

      const list = new Map<string, WindStation>();
      const parts: string[] = [];
      for (const [name] of jobs) {
        let n = 0;
        for (const s of lastGood.get(name) ?? []) {
          if (list.has(s.id) || now - s.time >= MAX_AGE_MS) continue;
          list.set(s.id, s);
          n++;
        }
        parts.push(`${n} ${name}`);
      }
      const all = [...list.values()];
      const top = all.reduce<WindStation | null>((a, b) => (!a || (b.gustMph ?? b.mph) > (a.gustMph ?? a.mph) ? b : a), null);
      const fc: FeatureCollection = {
        type: 'FeatureCollection',
        features: all.map(({ lon, lat, ...p }) => ({ type: 'Feature', id: p.id, geometry: { type: 'Point', coordinates: [lon, lat] }, properties: p })),
        detail: `${top ? `Strongest: ${top.gustMph ?? top.mph} mph at ${top.name}\n` : ''}${parts.join(', ')}`,
      };
      if (failed.length) fc.note = `${failed.join(', ')} not updating`;
      return fc;
    },
  };
}
