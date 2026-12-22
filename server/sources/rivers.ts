/**
 * River and reservoir levels, two public feeds, no key:
 *
 *  - NOAA National Water Prediction Service: county and USGS gauges with the
 *    official flood category. https://api.water.noaa.gov/nwps/v1/docs/
 *  - USGS Water Data API: many more gauges, and the flow in cubic feet per
 *    second. No flood category. https://api.waterdata.usgs.gov/ogcapi/v0/
 *    (The older waterservices.usgs.gov is being retired, so it is not used.)
 *
 * A gauge in both feeds becomes one marker. All readings are provisional.
 */
import type { FastifyInstance } from 'fastify';
import type { Logger } from '../runtime.ts';
import { loadCache, saveCache } from '../cache.ts';
import { area } from '../config.ts';
import { inArea } from '../geo.ts';
import { fetchJson, type FeatureCollection, type SourceOptions } from './source.ts';

const NWPS = process.env.NWPS_URL || 'https://api.water.noaa.gov/nwps/v1';
const USGS = process.env.USGS_WATER_URL || 'https://api.waterdata.usgs.gov/ogcapi/v0/collections';

const HOUR_MS = 3_600_000;
/** Gauges silent for longer are left off the map. */
const MAX_AGE_MS = 6 * HOUR_MS;
/** Two gauges closer than this are the same one. */
const SAME_KM = 0.3;
const LEVEL = '00065';
const FLOW = '00060';

export type Flood = 'none' | 'action' | 'minor' | 'moderate' | 'major';
export interface Gauge {
  id: string;
  name: string;
  kind: 'river' | 'lake';
  lon: number;
  lat: number;
  levelFt: number | null;
  flowCfs: number | null;
  /** Official category, or null when no flood stage is defined here. */
  flood: Flood | null;
  /** Above flood stage for two days without a break: almost always a faulty sensor on these short creeks. */
  doubtful: boolean;
  /** Flooding that could not be checked for a faulty sensor yet: shown on the map, but too early for a phone alert. */
  unchecked?: boolean;
  time: number;
  /** NOAA and USGS ids, for links. */
  lid: string | null;
  usgs: string | null;
}

// ---------------------------------------------------------------- NOAA

interface NwpsGauge {
  lid: string;
  name: string;
  latitude: number;
  longitude: number;
  pedts: { observed: string };
  status: { observed: { primary: number; primaryUnit: string; secondary: number; secondaryUnit: string; floodCategory: string; validTime: string } };
}

const FLOOD: Record<string, Flood> = { no_flooding: 'none', action: 'action', minor: 'minor', moderate: 'moderate', major: 'major' };
/** Missing values are -999 at NOAA and -999999 at USGS. */
const reading = (v: unknown): number | null => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) || Number(v) <= -999 ? null : Number(v));

export function parseNwps(json: { gauges: NwpsGauge[] }, now: number): Gauge[] {
  if (!Array.isArray(json?.gauges)) throw new Error('unexpected format from NOAA water');
  const out: Gauge[] = [];
  for (const g of json.gauges) {
    const o = g.status?.observed;
    const type = g.pedts?.observed?.slice(0, 2) ?? '';
    const time = Date.parse(o?.validTime ?? '');
    // HM is a tide gauge; HP is a reservoir, whose second value is storage, not flow.
    if (!o || type === 'HM' || !/^[A-Z0-9]{3,8}$/.test(g.lid) || !inArea(g.longitude, g.latitude) || !(now - time < MAX_AGE_MS)) continue;
    const levelFt = o.primaryUnit === 'ft' ? reading(o.primary) : null;
    if (levelFt === null) continue;
    const flow = type === 'HP' ? null : reading(o.secondary);
    out.push({
      id: `n-${g.lid}`,
      name: g.name.replace(/\s*\(CA( [A-Z0-9]+)?\)/, '').replace(/\s+/g, ' ').trim(),
      kind: type === 'HP' ? 'lake' : 'river',
      lon: g.longitude,
      lat: g.latitude,
      levelFt,
      flowCfs: flow === null ? null : o.secondaryUnit === 'kcfs' ? Math.round(flow * 1e4) / 10 : o.secondaryUnit === 'cfs' ? flow : null,
      flood: FLOOD[o.floodCategory] ?? null,
      doubtful: false,
      time,
      lid: g.lid,
      usgs: null,
    });
  }
  return out;
}

export interface Stages {
  action: number | null;
  minor: number | null;
  moderate: number | null;
  major: number | null;
}
export type Point = [time: number, value: number];

async function nwpsStages(lid: string, init: RequestInit & { signal: AbortSignal }): Promise<Stages | null> {
  const json = await fetchJson<{ flood?: { categories?: Record<string, { stage?: number }> } }>(`${NWPS}/gauges/${lid}`, init);
  const c = json.flood?.categories ?? {};
  const s = { action: reading(c.action?.stage), minor: reading(c.minor?.stage), moderate: reading(c.moderate?.stage), major: reading(c.major?.stage) };
  return Object.values(s).some((v) => v !== null) ? s : null;
}

async function nwpsHistory(lid: string, since: number, init: RequestInit & { signal: AbortSignal }): Promise<Point[]> {
  const json = await fetchJson<{ data?: { validTime: string; primary: number }[] }>(`${NWPS}/gauges/${lid}/stageflow/observed`, init);
  return (json.data ?? []).flatMap((d): Point[] => {
    const t = Date.parse(d.validTime);
    const v = reading(d.primary);
    return v === null || !(t >= since) ? [] : [[t, v]];
  });
}

/** True when every reading of the last two days is at or above the lowest flood stage. */
export function alwaysAbove(points: Point[], stages: Stages | null, now: number): boolean {
  const floor = stages?.action ?? stages?.minor ?? null;
  if (floor === null) return false;
  const recent = points.filter(([t]) => now - t <= 48 * HOUR_MS);
  return recent.length >= 24 && recent[0][0] < now - 40 * HOUR_MS && recent.every(([, v]) => v >= floor);
}

// ---------------------------------------------------------------- USGS

interface UsgsValue {
  properties: { time_series_id: string; monitoring_location_id: string; parameter_code: string; time: string; value: string | null };
  geometry: { coordinates: [number, number] } | null;
}
interface UsgsSite {
  id: string;
  lon: number;
  lat: number;
  time: number;
  level: { v: number; series: string } | null;
  flow: { v: number; series: string } | null;
}

export function parseUsgs(json: { features: UsgsValue[] }, now: number): UsgsSite[] {
  if (!Array.isArray(json?.features)) throw new Error('unexpected format from USGS water');
  const sites = new Map<string, UsgsSite>();
  for (const { properties: p, geometry: g } of json.features) {
    const id = /^USGS-(\d{8,15})$/.exec(p.monitoring_location_id)?.[1];
    const v = reading(p.value);
    const time = Date.parse(p.time);
    if (!id || !g || v === null || !(now - time < MAX_AGE_MS) || !inArea(g.coordinates[0], g.coordinates[1])) continue;
    let s = sites.get(id);
    if (!s) sites.set(id, (s = { id, lon: g.coordinates[0], lat: g.coordinates[1], time, level: null, flow: null }));
    s.time = Math.max(s.time, time);
    // A few gauges report two series of one kind: keep the first.
    if (p.parameter_code === LEVEL) s.level ??= { v, series: p.time_series_id };
    else if (p.parameter_code === FLOW) s.flow ??= { v, series: p.time_series_id };
  }
  return [...sites.values()];
}

const WORDS: Record<string, string> = {
  R: 'River', C: 'Creek', CR: 'Creek', CRK: 'Creek', CYN: 'Canyon', CN: 'Canyon', CA: 'Canal', WSH: 'Wash', LK: 'Lake', RES: 'Reservoir', DIV: 'Diversion', TRIB: 'Tributary',
  NR: 'near', A: 'at', AT: 'at', BL: 'below', BLW: 'below', AB: 'above', ABV: 'above', NEAR: 'near', BELOW: 'below', ABOVE: 'above', OF: 'of', THE: 'the',
  NF: 'North Fork', SF: 'South Fork', EF: 'East Fork', WF: 'West Fork', MF: 'Middle Fork', N: 'N', S: 'S', E: 'E', W: 'W', HWY: 'Highway', RD: 'Road', ST: 'Street', AVE: 'Avenue', BLVD: 'Boulevard', DR: 'Drain', BR: 'Bridge', CH: 'Channel', WW: 'Wasteway',
};
/** "SANTA ANA R BL PRADO DAM CA" to "Santa Ana River below Prado Dam". */
export function usgsName(raw: string): string {
  const name = raw.trim().replace(/,?\s+(CA|CALIF\.?|CALIFORNIA|AZ|ARIZ\.?|CA-AZ|AZ-CA)\.?$/i, '');
  return name
    .split(/\s+/)
    .map((w) => WORDS[w.toUpperCase().replace(/\.$/, '')] ?? w.toLowerCase().replace(/(^|[-(/])([a-z])/g, (_m, a: string, b: string) => a + b.toUpperCase()))
    .join(' ');
}

interface SiteInfo {
  name: string;
  type: string;
}

// ---------------------------------------------------------------- both

const km = (a: { lon: number; lat: number }, b: { lon: number; lat: number }) => Math.hypot((a.lon - b.lon) * 111.2 * Math.cos((a.lat * Math.PI) / 180), (a.lat - b.lat) * 111.2);

export function mergeGauges(noaa: Gauge[], usgs: UsgsSite[], info: Map<string, SiteInfo>): Gauge[] {
  const left = new Map(usgs.map((s) => [s.id, s]));
  const out = noaa.map((g) => {
    let twin: UsgsSite | null = null;
    for (const s of left.values()) if (km(g, s) <= SAME_KM && (!twin || km(g, s) < km(g, twin))) twin = s;
    if (!twin) return g;
    left.delete(twin.id);
    return { ...g, usgs: twin.id, flowCfs: g.kind === 'lake' ? null : (twin.flow?.v ?? g.flowCfs) };
  });
  for (const s of left.values()) {
    const i = info.get(s.id);
    // Streams, canals and lakes; not wells or tidal water.
    if (i && !/^(ST|LK)/.test(i.type)) continue;
    out.push({
      id: `u-${s.id}`,
      name: i ? usgsName(i.name) : `USGS gauge ${s.id}`,
      kind: i?.type === 'LK' ? 'lake' : 'river',
      lon: s.lon,
      lat: s.lat,
      levelFt: s.level?.v ?? null,
      flowCfs: s.flow?.v ?? null,
      flood: null,
      doubtful: false,
      time: s.time,
      lid: null,
      usgs: s.id,
    });
  }
  return out;
}

/** How long a flood waits for its sensor check before it counts anyway. */
const UNCHECKED_MS = 30 * 60_000;

/** What the history route may serve: the gauges on the map now. */
const known = new Map<string, { lid: string | null; usgs: string | null; code: string; series: string | null }>();

export function riversSource(userAgent: string, log: Logger): Omit<SourceOptions, 'id'> {
  const headers = { 'User-Agent': userAgent, Accept: 'application/json' };
  const NAMES = 'usgs-gauge-names';
  const info = new Map<string, SiteInfo>(Object.entries(loadCache<Record<string, SiteInfo>>(NAMES, 90 * 24 * HOUR_MS)?.value ?? {}));
  const doubts = new Map<string, { at: number; doubtful: boolean }>();
  /** When the check of a gauge first failed. */
  const failing = new Map<string, number>();
  let noaa: Gauge[] | null = null;
  let usgs: UsgsSite[] | null = null;

  async function loadNames(sites: UsgsSite[], signal: AbortSignal): Promise<void> {
    const missing = sites.filter((s) => !info.has(s.id)).map((s) => `USGS-${s.id}`);
    if (!missing.length) return;
    for (let i = 0; i < missing.length; i += 100) {
      const q = new URLSearchParams({ f: 'json', id: missing.slice(i, i + 100).join(','), properties: 'monitoring_location_name,site_type_code', skipGeometry: 'true', limit: '100' });
      const json = await fetchJson<{ features: { id: string; properties: { monitoring_location_name: string; site_type_code: string } }[] }>(`${USGS}/monitoring-locations/items?${q}`, { signal, headers });
      for (const f of json.features) info.set(f.id.replace('USGS-', ''), { name: f.properties.monitoring_location_name, type: f.properties.site_type_code });
    }
    saveCache(NAMES, Object.fromEntries(info));
  }

  async function checkFlood(lid: string, now: number, signal: AbortSignal): Promise<Pick<Gauge, 'doubtful' | 'unchecked'>> {
    const seen = doubts.get(lid);
    if (seen && now - seen.at < HOUR_MS) return { doubtful: seen.doubtful };
    try {
      const [stages, points] = await Promise.all([nwpsStages(lid, { signal, headers }), nwpsHistory(lid, now - 48 * HOUR_MS, { signal, headers })]);
      const doubtful = alwaysAbove(points, stages, now);
      doubts.set(lid, { at: now, doubtful });
      failing.delete(lid);
      return { doubtful };
    } catch (err) {
      log.warn({ source: 'rivers', gauge: lid, err: String(err) }, 'flood reading not checked');
      if (seen) return { doubtful: seen.doubtful };
      // Never checked: show the flood, and after half an hour of trying stop holding it back.
      const since = failing.get(lid) ?? now;
      failing.set(lid, since);
      return { doubtful: false, ...(now - since < UNCHECKED_MS ? { unchecked: true } : {}) };
    }
  }

  return {
    intervalMs: 10 * 60_000,
    timeoutMs: 60_000,
    async fetch(signal) {
      const now = Date.now();
      const { south, north, west, east } = area.bbox;
      const nq = new URLSearchParams({ 'bbox.xmin': String(west), 'bbox.ymin': String(south), 'bbox.xmax': String(east), 'bbox.ymax': String(north), srid: 'EPSG_4326' });
      const uq = new URLSearchParams({ f: 'json', bbox: [west, south, east, north].join(','), parameter_code: `${FLOW},${LEVEL}`, limit: '5000' });
      const [n, u] = await Promise.allSettled([
        fetchJson<{ gauges: NwpsGauge[] }>(`${NWPS}/gauges?${nq}`, { signal, headers }).then((j) => parseNwps(j, now)),
        fetchJson<{ features: UsgsValue[] }>(`${USGS}/latest-continuous/items?${uq}`, { signal, headers }).then((j) => parseUsgs(j, now)),
      ]);
      const failed: string[] = [];
      for (const [name, r] of [['NOAA', n], ['USGS', u]] as const) {
        if (r.status === 'fulfilled') continue;
        failed.push(name);
        log.warn({ source: 'rivers', feed: name, err: String(r.reason?.message ?? r.reason) }, 'river feed failed');
      }
      if (failed.length === 2) throw new Error('NOAA and USGS river feeds both failed');
      // A failed feed keeps its last gauges until those readings are too old.
      noaa = n.status === 'fulfilled' ? n.value : (noaa ?? []).filter((g) => now - g.time < MAX_AGE_MS);
      usgs = u.status === 'fulfilled' ? u.value : (usgs ?? []).filter((s) => now - s.time < MAX_AGE_MS);
      await loadNames(usgs, signal).catch((err) => log.warn({ source: 'rivers', err: String(err) }, 'gauge names failed'));

      const gauges = mergeGauges(noaa, usgs, info);
      const high = gauges.filter((g) => g.flood && g.flood !== 'none');
      for (const g of high) Object.assign(g, await checkFlood(g.lid!, now, signal));

      known.clear();
      const bySite = new Map(usgs.map((s) => [s.id, s]));
      for (const g of gauges) {
        const s = g.usgs ? bySite.get(g.usgs) : undefined;
        known.set(g.id, { lid: g.lid, usgs: g.usgs, code: s && !s.level ? FLOW : LEVEL, series: (s?.level ?? s?.flow)?.series ?? null });
      }
      const real = high.filter((g) => !g.doubtful).length;
      const fc: FeatureCollection = {
        type: 'FeatureCollection',
        features: gauges.map(({ lon, lat, ...p }) => ({ type: 'Feature', id: p.id, geometry: { type: 'Point', coordinates: [Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5] }, properties: p })),
        detail: `${real} at or above a flood stage · ${noaa.length} NOAA gauges, ${gauges.length - noaa.length} more from USGS`,
      };
      if (failed.length) fc.note = `${failed.join(', ')} not updating`;
      return fc;
    },
  };
}

// ---------------------------------------------------------------- history for the drawer chart

const HISTORY_MS = 3 * 24 * HOUR_MS;
const MAX_POINTS = 300;
interface History {
  unit: 'ft' | 'cfs';
  points: Point[];
  stages: Stages | null;
}

async function loadHistory(id: string, userAgent: string): Promise<History> {
  const g = known.get(id)!;
  const init = { signal: AbortSignal.timeout(25_000), headers: { 'User-Agent': userAgent, Accept: 'application/json' } };
  const since = Date.now() - HISTORY_MS;
  let points: Point[];
  let stages: Stages | null = null;
  if (g.lid) {
    [points, stages] = await Promise.all([nwpsHistory(g.lid, since, init), nwpsStages(g.lid, init).catch(() => null)]);
  } else {
    const q = new URLSearchParams({ f: 'json', monitoring_location_id: `USGS-${g.usgs}`, parameter_code: g.code, time: 'P3D', properties: 'time,value,time_series_id', skipGeometry: 'true', limit: '5000' });
    const json = await fetchJson<{ features: UsgsValue[] }>(`${USGS}/continuous/items?${q}`, init);
    points = json.features.flatMap(({ properties: p }): Point[] => {
      const v = reading(p.value);
      return v === null || p.time_series_id !== g.series ? [] : [[Date.parse(p.time), v]];
    });
  }
  points.sort((a, b) => a[0] - b[0]);
  // Thin out 5-minute readings, always keeping the newest.
  const step = Math.ceil(points.length / MAX_POINTS);
  if (step > 1) points = points.filter((_, i) => (points.length - 1 - i) % step === 0);
  return { unit: g.lid || g.code === LEVEL ? 'ft' : 'cfs', points, stages };
}

export async function getRiverHistory(id: string, userAgent: string): Promise<History | null> {
  if (!known.has(id)) return null;
  return loadHistory(id, userAgent);
}

export function registerRiverHistory(app: FastifyInstance, userAgent: string): void {
  const recent = new Map<string, { at: number; data: Promise<History> }>();
  app.get<{ Params: { id: string } }>('/api/rivers/:id/history', async (req, reply) => {
    const { id } = req.params;
    if (!known.has(id)) return reply.code(404).send({ error: 'unknown gauge' });
    const now = Date.now();
    for (const [k, v] of recent) if (now - v.at > 5 * 60_000) recent.delete(k);
    let hit = recent.get(id);
    if (!hit) recent.set(id, (hit = { at: now, data: loadHistory(id, userAgent) }));
    try {
      return reply.header('Cache-Control', 'no-store').send(await hit.data);
    } catch {
      recent.delete(id);
      return reply.code(502).send({ error: 'history unavailable' });
    }
  });
}
