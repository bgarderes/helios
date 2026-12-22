/**
 * Public webcams. Networks were picked by what their terms allow:
 *
 *  - ALERTCalifornia (UC San Diego): mountaintop and fire-watch cameras, no
 *    key. CC BY-NC-ND 4.0: personal, non-commercial, credited and unaltered,
 *    so frames are passed on as they come. https://alertcalifornia.org/terms/
 *  - NOAA NDBC BuoyCAMs: open ocean, hourly in daylight, public domain.
 *  - USGS river cameras (HIVIS): creeks and rivers beside a water gauge, most
 *    hourly, public domain. https://apps.usgs.gov/hivis/
 *  - Windy Webcams (free WINDY_WEBCAMS_KEY, optional): beach, airport, harbor
 *    and city views. Needs the credit and link the drawer shows.
 *    https://api.windy.com/webcams/terms
 *
 * Left out on purpose: HPWREN (its terms ask for a license for real-time
 * images) and FAA WeatherCams (no open access).
 *
 * Only the lists are polled. A picture is fetched when a camera is open in
 * the drawer, passed straight through, and never stored.
 */
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { getEnv, type Logger } from '../runtime.ts';
import { area } from '../config.ts';
import { inArea } from '../geo.ts';
import { usgsName } from './rivers.ts';
import { fetchJson, type FeatureCollection, type SourceOptions } from './source.ts';

const ALERTCA = process.env.ALERTCA_URL || 'https://cameras.alertcalifornia.org/public-camera-data';
const NDBC = process.env.NDBC_URL || 'https://www.ndbc.noaa.gov';
const USGS_CAMS = process.env.USGS_CAMS_URL || 'https://api.waterdata.usgs.gov/nims/v0';
const USGS_PICTURES = process.env.USGS_PICTURES_URL || 'https://usgs-nims-images.s3.amazonaws.com';
const WINDY = process.env.WINDY_URL || 'https://api.windy.com/webcams/api/v3';

const MAX_IMAGE = 8 * 1024 * 1024;
const HOUR_MS = 3_600_000;
/** Cameras with no picture for this long are left off the map. */
const ALERTCA_MAX_AGE_MS = HOUR_MS;
const NDBC_MAX_AGE_MS = 24 * HOUR_MS; // dark at night
const USGS_MAX_AGE_MS = 24 * HOUR_MS; // some skip the night
const WINDY_MAX_AGE_MS = 24 * HOUR_MS;
/** Windy forbids constant scanning of its list, and it hardly changes. */
const WINDY_LIST_MS = 12 * HOUR_MS;
const WINDY_PAGE = 50;
/** Highest offset the free tier accepts. */
const WINDY_MAX_OFFSET = 1000;
/** Ten at most. Leaves out traffic (own layer) and indoor. */
const WINDY_CATEGORIES = ['beach', 'coast', 'port', 'airport', 'mountain', 'landscape', 'lake', 'meteo', 'city', 'forest'];

export type WebcamKind = 'mountain' | 'ocean' | 'river' | 'beach' | 'airport' | 'other';
interface Cam {
  id: string;
  name: string;
  link: string | null;
}
interface Site {
  kind: WebcamKind;
  network: 'alertca' | 'ndbc' | 'usgs' | 'windy';
  lon: number;
  lat: number;
  /** Feet above sea level, when known. */
  elevationFt: number | null;
  place: string | null;
  cams: Cam[];
}

const key = () => getEnv('WINDY_WEBCAMS_KEY')?.trim() ?? '';

/** Ids on the current lists; the image route serves nothing else. NDBC ids map to their picture file. */
const known = new Map<string, string | null>();

// ---------------------------------------------------------------- lists

interface AlertcaFeature {
  geometry: { coordinates: [number, number, number?] } | null;
  properties: { id: string; name: string; sponsor?: string; last_frame_ts?: number | null };
}

export function parseAlertca(json: { features: AlertcaFeature[] }, now: number): Site[] {
  if (!Array.isArray(json?.features)) throw new Error('unexpected format from ALERTCalifornia');
  // Most mountaintops carry two or more cameras: one marker per place.
  const sites = new Map<string, Site>();
  for (const { geometry, properties: p } of json.features) {
    const [lon, lat, elev] = geometry?.coordinates ?? [NaN, NaN];
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(p?.id ?? '') || !Number.isFinite(lon) || !Number.isFinite(lat) || !inArea(lon, lat)) continue;
    if (!p.last_frame_ts || now - p.last_frame_ts * 1000 > ALERTCA_MAX_AGE_MS) continue;
    const k = `${lon.toFixed(3)},${lat.toFixed(3)}`;
    let site = sites.get(k);
    if (!site) {
      site = { kind: 'mountain', network: 'alertca', lon, lat, elevationFt: elev ? Math.round(elev * 3.28084) : null, place: null, cams: [] };
      sites.set(k, site);
    }
    site.cams.push({ id: `a-${p.id}`, name: p.name || p.id, link: null });
  }
  for (const s of sites.values()) s.cams.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
  return [...sites.values()];
}

interface Buoy {
  id: string;
  name: string;
  lat: number;
  lng: number;
  img: string | null;
}

/** "Z90A_2026_12_15_1810.jpg": camera, then UTC date and time. */
export function buoyImageTime(file: string): number | null {
  const m = /^[A-Za-z0-9]+_(\d{4})_(\d\d)_(\d\d)_(\d\d)(\d\d)\.jpg$/.exec(file);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null;
}

export function parseBuoys(json: Buoy[], now: number): { sites: Site[]; files: Map<string, string> } {
  if (!Array.isArray(json)) throw new Error('unexpected format from NDBC');
  const sites: Site[] = [];
  const files = new Map<string, string>();
  for (const b of json) {
    const time = b.img ? buoyImageTime(b.img) : null;
    if (time === null || now - time > NDBC_MAX_AGE_MS || !/^[A-Za-z0-9]{1,10}$/.test(b.id) || !inArea(b.lng, b.lat)) continue;
    const [name, ...where] = b.name.split(/\s+-\s*/);
    const id = `b-${b.id}`;
    files.set(id, b.img!);
    sites.push({
      kind: 'ocean',
      network: 'ndbc',
      lon: b.lng,
      lat: b.lat,
      elevationFt: null,
      place: where.join(' - ') || null,
      cams: [{ id, name: `${name.trim()} buoy (${b.id})`, link: `https://www.ndbc.noaa.gov/station_page.php?station=${b.id}` }],
    });
  }
  return { sites, files };
}

interface UsgsCam {
  camId: string;
  camName: string;
  camDesc?: string;
  lat: string;
  lng: string;
  newestImageDT?: string;
  hideCam?: boolean;
}

export function parseUsgsCams(json: UsgsCam[], now: number): Site[] {
  if (!Array.isArray(json)) throw new Error('unexpected format from USGS cameras');
  return json.flatMap((c): Site[] => {
    const lon = Number(c.lng);
    const lat = Number(c.lat);
    if (c.hideCam || !/^[A-Za-z0-9_-]{1,120}$/.test(c.camId) || !inArea(lon, lat) || !(now - Date.parse(c.newestImageDT ?? '') < USGS_MAX_AGE_MS)) return [];
    return [{ kind: 'river', network: 'usgs', lon, lat, elevationFt: null, place: null, cams: [{ id: `r-${c.camId}`, name: usgsName(c.camName), link: `https://apps.usgs.gov/hivis/camera/${c.camId}` }] }];
  });
}

interface WindyCam {
  webcamId: number;
  title: string;
  status: string;
  lastUpdatedOn: string;
  categories?: { id: string }[];
  location?: { latitude: number; longitude: number; city?: string };
  images?: { current?: { preview?: string } };
}

function windyKind(cats: string[]): WebcamKind {
  if (cats.includes('airport')) return 'airport';
  if (cats.some((c) => c === 'beach' || c === 'coast' || c === 'port')) return 'beach';
  return cats.includes('mountain') ? 'mountain' : 'other';
}

export function parseWindy(list: WindyCam[], now: number): Site[] {
  const out: Site[] = [];
  for (const c of list) {
    const { latitude: lat, longitude: lon, city } = c.location ?? { latitude: NaN, longitude: NaN };
    if (!Number.isSafeInteger(c.webcamId) || c.status !== 'active' || !Number.isFinite(lat) || !Number.isFinite(lon) || !inArea(lon, lat)) continue;
    const time = Date.parse(c.lastUpdatedOn);
    if (!(now - time < WINDY_MAX_AGE_MS)) continue;
    out.push({
      kind: windyKind((c.categories ?? []).map((x) => x.id)),
      network: 'windy',
      lon,
      lat,
      elevationFt: null,
      place: city || null,
      cams: [{ id: `w-${c.webcamId}`, name: c.title || 'Webcam', link: `https://www.windy.com/webcams/${c.webcamId}` }],
    });
  }
  return out;
}

const windyHeaders = (userAgent: string) => ({ 'User-Agent': userAgent, Accept: 'application/json', 'x-windy-api-key': key() });

async function loadWindy(userAgent: string, signal: AbortSignal): Promise<WindyCam[]> {
  const { south, north, west, east } = area.bbox;
  const all: WindyCam[] = [];
  for (let offset = 0; offset <= WINDY_MAX_OFFSET; offset += WINDY_PAGE) {
    const q = new URLSearchParams({
      bbox: [north, east, south, west].join(','),
      categories: WINDY_CATEGORIES.join(','),
      categoryOperation: 'or',
      include: 'categories,location',
      limit: String(WINDY_PAGE),
      offset: String(offset),
    });
    const page = await fetchJson<{ total: number; webcams: WindyCam[] }>(`${WINDY}/webcams?${q}`, { signal, headers: windyHeaders(userAgent) });
    if (!Array.isArray(page?.webcams)) throw new Error('unexpected format from Windy');
    all.push(...page.webcams);
    if (page.webcams.length < WINDY_PAGE || all.length >= page.total) break;
  }
  return all;
}

export function webcamsSource(userAgent: string, log: Logger): Omit<SourceOptions, 'id'> {
  const headers = { 'User-Agent': userAgent, Accept: 'application/json' };
  const lastGood = new Map<string, { sites: Site[]; files?: Map<string, string> }>();
  let windy: { at: number; list: WindyCam[] } | null = null;

  return {
    intervalMs: 10 * 60_000,
    timeoutMs: 60_000,
    async fetch(signal) {
      const now = Date.now();
      const jobs: [string, () => Promise<{ sites: Site[]; files?: Map<string, string> }>][] = [
        ['ALERTCalifornia', async () => ({ sites: parseAlertca(await fetchJson(`${ALERTCA}/all_cameras-v3.json`, { signal, headers }), now) })],
        ['USGS rivers', async () => ({ sites: parseUsgsCams(await fetchJson(`${USGS_CAMS}/cameras?enabled=true`, { signal, headers }), now) })],
        ['NOAA buoys', async () => parseBuoys(await fetchJson(`${NDBC}/buoycams.php`, { signal, headers }), now)],
      ];
      if (key()) {
        jobs.push([
          'Windy',
          async () => {
            if (!windy || now - windy.at > WINDY_LIST_MS) windy = { at: now, list: await loadWindy(userAgent, signal) };
            return { sites: parseWindy(windy.list, windy.at) };
          },
        ]);
      }

      // One quick retry: a hiccup should not hide a network until the next poll in 10 minutes.
      const retry = async <T>(run: () => Promise<T>) => {
        try {
          return await run();
        } catch {
          await new Promise((r) => setTimeout(r, 3000));
          return run();
        }
      };
      const results = await Promise.allSettled(jobs.map(([, run]) => retry(run)));
      const failed: string[] = [];
      results.forEach((r, i) => {
        const name = jobs[i][0];
        if (r.status === 'fulfilled') lastGood.set(name, r.value);
        else {
          failed.push(name);
          log.warn({ source: 'webcams', network: name, err: String(r.reason?.message ?? r.reason) }, 'webcam list failed');
        }
      });
      if (failed.length === jobs.length) throw new Error('all webcam lists failed');

      known.clear();
      const features: unknown[] = [];
      const parts: string[] = [];
      let count = 0;
      for (const [name] of jobs) {
        const g = lastGood.get(name);
        if (!g) continue;
        let n = 0;
        for (const { lon, lat, ...s } of g.sites) {
          n += s.cams.length;
          for (const c of s.cams) known.set(c.id, g.files?.get(c.id) ?? null);
          features.push({
            type: 'Feature',
            id: s.cams[0].id,
            geometry: { type: 'Point', coordinates: [Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5] },
            properties: { id: s.cams[0].id, ...s },
          });
        }
        count += n;
        parts.push(`${n} ${name}`);
      }
      const fc: FeatureCollection = {
        type: 'FeatureCollection',
        features,
        count,
        detail: parts.join(', ') + (key() ? '' : '\nBeach and airport cameras need a free WINDY_WEBCAMS_KEY in .env (see README).'),
      };
      if (failed.length) fc.note = `${failed.join(', ')} not updating`;
      return fc;
    },
  };
}

// ---------------------------------------------------------------- pictures

interface Picture {
  res: Response;
  /** When it was taken, as far as the network says. */
  time: number | null;
}

/** ".../2026-12-15T19-31-59_000Z-86d4.jpg" */
export function alertcaImageTime(path: string): number | null {
  const m = /\/(\d{4})-(\d\d)-(\d\d)T(\d\d)-(\d\d)-(\d\d)_\d+Z[^/]*$/.exec(path);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}

const sameHost = (u: URL, base: string) => u.origin === new URL(base).origin;

/** ALERTCalifornia answers "latest frame" with a redirect to the newest file on the same host. */
async function fetchAlertca(id: string, init: RequestInit): Promise<Picture> {
  const first = new URL(`${ALERTCA}/${id}/latest-frame.jpg`);
  const res = await fetch(first, { ...init, redirect: 'manual' });
  if (res.status < 300 || res.status > 399) return { res, time: null };
  await res.body?.cancel().catch(() => {});
  const next = new URL(res.headers.get('location') ?? '', first);
  if (!sameHost(next, ALERTCA)) throw new Error('unexpected redirect');
  return { res: await fetch(next, { ...init, redirect: 'error' }), time: alertcaImageTime(next.pathname) };
}

/** USGS keeps each camera's newest picture, with the time printed on it, under a fixed name. */
async function fetchUsgsCam(id: string, init: RequestInit): Promise<Picture> {
  const res = await fetch(`${USGS_PICTURES}/overlay/${id}/${id}_newest.jpg`, { ...init, redirect: 'error' });
  return { res, time: Date.parse(res.headers.get('last-modified') ?? '') || null };
}

/** Free-tier picture links expire after 10 minutes, so a fresh one is asked for each time. */
async function fetchWindy(id: string, userAgent: string, signal: AbortSignal): Promise<Picture> {
  const cam = await fetchJson<WindyCam>(`${WINDY}/webcams/${id}?include=images`, { signal, headers: windyHeaders(userAgent) });
  const url = new URL(cam.images?.current?.preview ?? '');
  const ok = (url.protocol === 'https:' && url.hostname.endsWith('.windy.com')) || sameHost(url, WINDY);
  if (!ok) throw new Error('unexpected image host');
  return { res: await fetch(url, { signal, headers: { 'User-Agent': userAgent }, redirect: 'error' }), time: Date.parse(cam.lastUpdatedOn) || null };
}

export async function fetchWebcamImage(id: string, userAgent: string, signal: AbortSignal): Promise<Response> {
  if (!known.has(id)) return new Response(JSON.stringify({ error: 'unknown camera' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
  const init = { signal, headers: { 'User-Agent': userAgent } };
  let pic: Picture;
  try {
    if (id.startsWith('a-')) pic = await fetchAlertca(id.slice(2), init);
    else if (id.startsWith('r-')) pic = await fetchUsgsCam(id.slice(2), init);
    else if (id.startsWith('w-')) pic = await fetchWindy(id.slice(2), userAgent, signal);
    else {
      const file = known.get(id)!;
      pic = { res: await fetch(`${NDBC}/images/buoycam/${file}`, { ...init, redirect: 'error' }), time: buoyImageTime(file) };
    }
  } catch {
    return new Response(JSON.stringify({ error: 'camera unreachable' }), { status: 502, headers: { 'Content-Type': 'application/json' } });
  }
  const { res, time } = pic;
  const type = res.headers.get('content-type') ?? '';
  const length = Number(res.headers.get('content-length') ?? 0);
  if (!res.ok || !/^image\/(jpeg|png|webp)\b/.test(type) || !res.body || length > MAX_IMAGE) {
    await res.body?.cancel().catch(() => {});
    return new Response(JSON.stringify({ error: `camera image unavailable (${res.status})` }), { status: 502, headers: { 'Content-Type': 'application/json' } });
  }
  const headers = new Headers({ 'Content-Type': type, 'Cache-Control': 'no-store' });
  if (time) headers.set('X-Picture-Time', String(time));
  if (length) headers.set('Content-Length', String(length));
  return new Response(res.body, { status: 200, headers });
}

export function registerWebcamProxy(app: FastifyInstance, userAgent: string): void {
  app.get<{ Params: { id: string } }>('/api/webcams/:id/image', async (req, reply) => {
    const { id } = req.params;
    if (!known.has(id)) return reply.code(404).send({ error: 'unknown camera' });
    const ctl = new AbortController();
    req.raw.once('close', () => ctl.abort());
    const signal = AbortSignal.any([ctl.signal, AbortSignal.timeout(20_000)]);
    const init = { signal, headers: { 'User-Agent': userAgent } };
    let pic: Picture;
    try {
      if (id.startsWith('a-')) pic = await fetchAlertca(id.slice(2), init);
      else if (id.startsWith('r-')) pic = await fetchUsgsCam(id.slice(2), init);
      else if (id.startsWith('w-')) pic = await fetchWindy(id.slice(2), userAgent, signal);
      else {
        const file = known.get(id)!;
        pic = { res: await fetch(`${NDBC}/images/buoycam/${file}`, { ...init, redirect: 'error' }), time: buoyImageTime(file) };
      }
    } catch {
      return reply.code(502).send({ error: 'camera unreachable' });
    }
    const { res, time } = pic;
    const type = res.headers.get('content-type') ?? '';
    const length = Number(res.headers.get('content-length') ?? 0);
    if (!res.ok || !/^image\/(jpeg|png|webp)\b/.test(type) || !res.body || length > MAX_IMAGE) {
      await res.body?.cancel().catch(() => {});
      return reply.code(502).send({ error: `camera image unavailable (${res.status})` });
    }
    if (time) reply.header('X-Picture-Time', time);
    if (length) reply.header('Content-Length', length);
    return reply
      .header('Cache-Control', 'no-store')
      .type(type)
      .send(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream));
  });
}
