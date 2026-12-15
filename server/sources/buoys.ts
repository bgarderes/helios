/**
 * Sea conditions from NOAA's National Data Buoy Center: latest observations
 * of every station in one text file, public domain, no key.
 * https://www.ndbc.noaa.gov/faq/rt_data_access.shtml
 *
 * Stations that measure waves or water temperature are the Buoys layer.
 * Harbor stations with only wind go to the Wind layer (wind.ts).
 */
import { loadCache, saveCache } from '../cache.ts';
import { inArea } from '../geo.ts';
import type { FeatureCollection, SourceOptions } from './source.ts';

const NDBC = process.env.NDBC_URL || 'https://www.ndbc.noaa.gov';
const HOUR_MS = 3_600_000;
const MAX_AGE_MS = 3 * HOUR_MS;
/** Both layers read the same file: one download serves both. */
const SHARE_MS = 4 * 60_000;
const NAMES_MS = 7 * 24 * HOUR_MS;

export interface SeaStation {
  id: string;
  name: string;
  lon: number;
  lat: number;
  time: number;
  waveFt: number | null;
  periodS: number | null;
  /** Degrees the waves come from. */
  waveDir: number | null;
  waterF: number | null;
  airF: number | null;
  windMph: number | null;
  gustMph: number | null;
  /** Degrees the wind comes from. */
  windDir: number | null;
  pressureHpa: number | null;
  /** Measures the sea, not only the wind. */
  sea: boolean;
}

const tenth = (n: number) => Math.round(n * 10) / 10;

export function parseObs(text: string, now: number): Omit<SeaStation, 'name'>[] {
  const lines = text.split(/\r?\n/);
  const header = lines[0]?.replace(/^#/, '').trim().split(/\s+/) ?? [];
  const col = (name: string) => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`NDBC file has no ${name} column`);
    return i;
  };
  // "mm" is minutes, "MM" is month.
  const [stn, lat, lon, yy, mo, dd, hh, mi] = ['STN', 'LAT', 'LON', 'YYYY', 'MM', 'DD', 'hh', 'mm'].map(col);
  const c = { wdir: col('WDIR'), wspd: col('WSPD'), gst: col('GST'), wvht: col('WVHT'), dpd: col('DPD'), mwd: col('MWD'), pres: col('PRES'), atmp: col('ATMP'), wtmp: col('WTMP') };
  const out: Omit<SeaStation, 'name'>[] = [];
  for (const line of lines) {
    if (!line.trim() || line.startsWith('#')) continue;
    const f = line.trim().split(/\s+/);
    if (f.length !== header.length || !/^[A-Za-z0-9]{3,8}$/.test(f[stn])) continue;
    const time = Date.UTC(+f[yy], +f[mo] - 1, +f[dd], +f[hh], +f[mi]);
    if (!inArea(+f[lon], +f[lat]) || !(now - time < MAX_AGE_MS)) continue;
    const get = (i: number, convert: (n: number) => number = (n) => n) => (f[i] === 'MM' || !Number.isFinite(+f[i]) ? null : convert(+f[i]));
    const mph = (n: number) => Math.round(n * 2.23694);
    const fahrenheit = (n: number) => Math.round(n * 1.8 + 32);
    const s = {
      id: f[stn],
      lon: +f[lon],
      lat: +f[lat],
      time,
      waveFt: get(c.wvht, (n) => tenth(n * 3.28084)),
      periodS: get(c.dpd),
      waveDir: get(c.mwd),
      waterF: get(c.wtmp, fahrenheit),
      airF: get(c.atmp, fahrenheit),
      windMph: get(c.wspd, mph),
      gustMph: get(c.gst, mph),
      windDir: get(c.wdir),
      pressureHpa: get(c.pres),
    };
    out.push({ ...s, sea: s.waveFt !== null || s.waterF !== null || /^\d{5}$/.test(s.id) });
  }
  return out;
}

const ENTITIES: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
export function parseStationNames(xml: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [tag] of xml.matchAll(/<station [^>]*>/g)) {
    const id = /\bid="([^"]*)"/.exec(tag)?.[1];
    const name = /\bname="([^"]*)"/.exec(tag)?.[1];
    if (!id || !name) continue;
    out[id.toUpperCase()] = name
      .trim()
      .replace(/&(amp|quot|apos|lt|gt);/g, (_m, e: string) => ENTITIES[e])
      .replace(/^[0-9]{7}\s*-\s*/, '') // tide station number
      .replace(/\s*\(\d+\)$/, '') // CDIP number
      .replace(/,\s*CA$/, '')
      .replace(/\b(SAN|[A-Z]{4,})\b/g, (w) => w[0] + w.slice(1).toLowerCase())
      .replace(/\s+/g, ' ')
      .trim();
  }
  return out;
}

const CACHE = 'ndbc-names';
let names: { at: number; value: Record<string, string> } | null = loadCache<Record<string, string>>(CACHE, 365 * 24 * HOUR_MS);
let shared: { at: number; data: Promise<SeaStation[]> } | null = null;

async function load(userAgent: string): Promise<SeaStation[]> {
  const init = () => ({ signal: AbortSignal.timeout(40_000), headers: { 'User-Agent': userAgent } });
  const text = async (url: string) => {
    const res = await fetch(url, init());
    if (!res.ok) throw new Error(`HTTP ${res.status} from NDBC`);
    return res.text();
  };
  if (!names || Date.now() - names.at > NAMES_MS) {
    try {
      const value = parseStationNames(await text(`${NDBC}/activestations.xml`));
      names = { at: Date.now(), value };
      saveCache(CACHE, value);
    } catch {
      /* names are a nicety: the station number stands in, next poll tries again */
    }
  }
  const obs = parseObs(await text(`${NDBC}/data/latest_obs/latest_obs.txt`), Date.now());
  return obs.map((s) => ({ ...s, name: names?.value[s.id.toUpperCase()] ?? `Station ${s.id}` }));
}

export function loadSea(userAgent: string): Promise<SeaStation[]> {
  if (!shared || Date.now() - shared.at > SHARE_MS) {
    const mine = { at: Date.now(), data: load(userAgent) };
    shared = mine;
    mine.data.catch(() => {
      if (shared === mine) shared = null;
    });
  }
  return shared.data;
}

export function buoysSource(userAgent: string): Omit<SourceOptions, 'id'> {
  return {
    intervalMs: 10 * 60_000,
    timeoutMs: 90_000,
    async fetch(): Promise<FeatureCollection> {
      const list = (await loadSea(userAgent)).filter((s) => s.sea);
      const waves = list.flatMap((s) => (s.waveFt === null ? [] : [s.waveFt]));
      return {
        type: 'FeatureCollection',
        features: list.map(({ lon, lat, sea: _sea, ...p }) => ({ type: 'Feature', id: p.id, geometry: { type: 'Point', coordinates: [lon, lat] }, properties: p })),
        detail: waves.length ? `Waves ${Math.min(...waves)} to ${Math.max(...waves)} ft` : 'No wave readings right now',
      };
    },
  };
}
