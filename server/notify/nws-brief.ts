/**
 * Lightweight morning-brief weather loader backed by NOAA NWS gridpoint JSON
 * (`api.weather.gov`). Used on Cloudflare Workers Free where decoding ~30 HRRR
 * GRIB2 slices server-side would exceed the 10 ms CPU cap. Coordinates are
 * rounded to 2 decimal places (~1.1 km) before calling /points, and the
 * resolved gridpoint URL is cached for 30 days.
 */
import { loadCache, saveCache } from '../cache.ts';
import type { PlaceWeather } from './brief.ts';
import type { AlertPlace } from './rules.ts';

const NWS = 'https://api.weather.gov';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const AHEAD = 15;

interface TimedValue {
  validTime: string;
  value: number | null;
}

interface GridSeries {
  uom?: string;
  values?: TimedValue[];
}

interface GridData {
  properties?: {
    temperature?: GridSeries;
    windGust?: GridSeries;
    windSpeed?: GridSeries;
    quantitativePrecipitation?: GridSeries;
    probabilityOfPrecipitation?: GridSeries;
  };
}

export interface PlaceForecastHour {
  time: number;
  tempF: number | null;
  gustMph: number | null;
  rainIn: number;
  popPct: number | null;
}

export interface PlaceForecast {
  updatedAt: number;
  summary: string;
  tempNowF: number | null;
  lowF: number | null;
  highF: number | null;
  maxGustMph: number | null;
  rainTotalIn: number;
  rainStartAt: number | null;
  maxPopPct: number | null;
  hours: PlaceForecastHour[];
}

/** Parses ISO 8601 duration in hours/days (e.g. PT1H, PT3H, P1D). */
function durationMs(iso: string): number {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(iso);
  if (!m) return HOUR;
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 60_000;
}

function parseRange(validTime: string): [number, number] | null {
  const [startStr, durStr] = validTime.split('/');
  const start = Date.parse(startStr);
  if (!Number.isFinite(start)) return null;
  return [start, start + durationMs(durStr || 'PT1H')];
}

function toF(v: number, uom = ''): number {
  return uom.includes('degF') ? v : v * 1.8 + 32;
}

function toMph(v: number, uom = ''): number {
  if (uom.includes('m_s')) return v * 2.23694;
  if (uom.includes('kt')) return v * 1.15078;
  return v * 0.621371; // wmoUnit:km_h-1
}

function toInches(v: number, uom = ''): number {
  if (uom.includes('in')) return v;
  if (uom.includes('cm')) return v / 2.54;
  if (uom.includes('mm')) return v / 25.4;
  if (uom.includes('m')) return v * 39.3701;
  return v / 25.4;
}

async function resolveGridUrl(place: AlertPlace, userAgent: string): Promise<string> {
  const rLat = place.lat.toFixed(2);
  const rLon = place.lon.toFixed(2);
  const key = `nws-grid:${rLat},${rLon}`;
  const hit = loadCache<string>(key, 30 * DAY);
  if (hit?.value && hit.value.startsWith(`${NWS}/gridpoints/`)) return hit.value;
  const res = await fetch(`${NWS}/points/${rLat},${rLon}`, {
    headers: { 'User-Agent': userAgent, Accept: 'application/geo+json' },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from api.weather.gov points`);
  const json = (await res.json()) as { properties?: { forecastGridData?: string } };
  const url = json.properties?.forecastGridData;
  if (!url || !url.startsWith(`${NWS}/gridpoints/`)) throw new Error('NWS did not return a forecastGridData URL');
  saveCache(key, url);
  return url;
}

export async function loadNwsWeather(places: AlertPlace[], now: number, userAgent: string): Promise<Map<number, PlaceWeather>> {
  const end = now + AHEAD * HOUR;
  const out = new Map<number, PlaceWeather>();
  // Cache fetched grid URLs within this run so nearby places share one request.
  const fetched = new Map<string, Promise<GridData>>();

  for (const p of places) {
    const gridUrl = await resolveGridUrl(p, userAgent);
    let dataPromise = fetched.get(gridUrl);
    if (!dataPromise) {
      dataPromise = fetch(gridUrl, {
        headers: { 'User-Agent': userAgent, Accept: 'application/geo+json' },
        signal: AbortSignal.timeout(15_000),
      }).then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} from api.weather.gov grid`);
        return (await res.json()) as GridData;
      });
      fetched.set(gridUrl, dataPromise);
    }
    const props = (await dataPromise).properties ?? {};
    const w: PlaceWeather = { low: Infinity, high: -Infinity, gust: 0, rain: 0, wet: [] };

    for (const item of props.temperature?.values ?? []) {
      if (item.value === null) continue;
      const r = parseRange(item.validTime);
      if (!r || r[1] <= now || r[0] >= end) continue;
      const f = toF(item.value, props.temperature?.uom);
      w.low = Math.min(w.low, f);
      w.high = Math.max(w.high, f);
    }
    const gustSeries = props.windGust?.values?.length ? props.windGust : props.windSpeed;
    for (const item of gustSeries?.values ?? []) {
      if (item.value === null) continue;
      const r = parseRange(item.validTime);
      if (!r || r[1] <= now || r[0] >= end) continue;
      w.gust = Math.max(w.gust, toMph(item.value, gustSeries?.uom));
    }
    for (const item of props.quantitativePrecipitation?.values ?? []) {
      if (item.value === null || item.value <= 0) continue;
      const r = parseRange(item.validTime);
      if (!r || r[1] <= now || r[0] >= end) continue;
      const overlap = Math.min(r[1], end) - Math.max(r[0], now);
      const frac = Math.max(0, Math.min(1, overlap / (r[1] - r[0])));
      const inches = toInches(item.value * frac, props.quantitativePrecipitation?.uom);
      w.rain += inches;
      if (item.value >= 0.1) {
        for (let t = Math.max(r[0], now); t < Math.min(r[1], end); t += HOUR) w.wet.push(Math.floor(t / HOUR) * HOUR);
      }
    }
    w.wet = [...new Set(w.wet)].sort((a, b) => a - b);
    out.set(p.id, w);
  }
  return out;
}

const FORECAST_HOURS = 12;
const FORECAST_CACHE_MS = 15 * 60_000;
const ptHourFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' });

function valueAt(series: GridSeries | undefined, at: number): number | null {
  for (const item of series?.values ?? []) {
    if (item.value === null) continue;
    const r = parseRange(item.validTime);
    if (r && r[0] <= at && at < r[1]) return item.value;
  }
  return null;
}

export function parseNwsForecast(data: GridData, now = Date.now()): PlaceForecast {
  const props = data.properties ?? {};
  const startHour = Math.floor(now / HOUR) * HOUR;
  const gustSeries = props.windGust?.values?.length ? props.windGust : props.windSpeed;
  const hours: PlaceForecastHour[] = [];
  let lowF = Infinity;
  let highF = -Infinity;
  let maxGustMph = 0;
  let rainTotalIn = 0;
  let rainStartAt: number | null = null;
  let maxPopPct = 0;
  let hasPop = false;
  let hasGust = false;

  for (let i = 0; i < FORECAST_HOURS; i++) {
    const t0 = startHour + i * HOUR;
    const t1 = t0 + HOUR;
    const rawT = valueAt(props.temperature, t0 + 30 * 60_000);
    const tempF = rawT === null ? null : Math.round(toF(rawT, props.temperature?.uom));
    if (tempF !== null) {
      lowF = Math.min(lowF, tempF);
      highF = Math.max(highF, tempF);
    }
    const rawG = valueAt(gustSeries, t0 + 30 * 60_000);
    const gustMph = rawG === null ? null : Math.round(toMph(rawG, gustSeries?.uom));
    if (gustMph !== null) {
      hasGust = true;
      maxGustMph = Math.max(maxGustMph, gustMph);
    }
    const rawP = valueAt(props.probabilityOfPrecipitation, t0 + 30 * 60_000);
    const popPct = rawP === null ? null : Math.max(0, Math.min(100, Math.round(rawP)));
    if (popPct !== null) {
      hasPop = true;
      maxPopPct = Math.max(maxPopPct, popPct);
    }
    let rainIn = 0;
    for (const item of props.quantitativePrecipitation?.values ?? []) {
      if (item.value === null || item.value <= 0) continue;
      const r = parseRange(item.validTime);
      if (!r || r[1] <= t0 || r[0] >= t1) continue;
      const overlap = Math.min(r[1], t1) - Math.max(r[0], t0);
      rainIn += toInches(item.value * Math.max(0, Math.min(1, overlap / (r[1] - r[0]))), props.quantitativePrecipitation?.uom);
    }
    rainTotalIn += rainIn;
    if (rainStartAt === null && (rainIn >= 0.01 || (popPct !== null && popPct >= 40))) rainStartAt = t0;
    hours.push({ time: t0, tempF, gustMph, rainIn: Math.round(rainIn * 100) / 100, popPct });
  }

  const rainRounded = Math.round(rainTotalIn * 100) / 100;
  let summary = 'Dry next 12 h';
  if (rainStartAt !== null) {
    const soon = rainStartAt <= startHour;
    const when = soon ? 'now' : `around ${ptHourFmt.format(rainStartAt)}`;
    const verb = rainRounded >= 0.02 || maxPopPct >= 50 ? 'Rain likely' : 'Chance of rain';
    summary = `${verb} ${when}${rainRounded >= 0.01 ? ` · ${rainRounded.toFixed(2)} in` : ''}`;
  } else if (hasPop && maxPopPct >= 20) {
    summary = `Slight chance of rain (${maxPopPct}%)`;
  }

  return {
    updatedAt: now,
    summary,
    tempNowF: hours[0]?.tempF ?? null,
    lowF: Number.isFinite(lowF) ? lowF : null,
    highF: Number.isFinite(highF) ? highF : null,
    maxGustMph: hasGust ? maxGustMph : null,
    rainTotalIn: rainRounded,
    rainStartAt,
    maxPopPct: hasPop ? maxPopPct : null,
    hours,
  };
}

export async function loadPlaceForecast(place: AlertPlace, userAgent: string, now = Date.now()): Promise<PlaceForecast> {
  const rLat = place.lat.toFixed(2);
  const rLon = place.lon.toFixed(2);
  const cacheKey = `nws-forecast:${rLat},${rLon}`;
  const hit = loadCache<PlaceForecast>(cacheKey, FORECAST_CACHE_MS);
  if (hit?.value && Array.isArray(hit.value.hours)) return hit.value;
  const gridUrl = await resolveGridUrl(place, userAgent);
  const res = await fetch(gridUrl, {
    headers: { 'User-Agent': userAgent, Accept: 'application/geo+json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from api.weather.gov grid`);
  const parsed = parseNwsForecast((await res.json()) as GridData, now);
  saveCache(cacheKey, parsed);
  return parsed;
}
