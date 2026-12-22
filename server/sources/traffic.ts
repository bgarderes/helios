/**
 * Traffic speeds: TomTom Orbis raster flow tiles (free plan: 200K tiles a
 * month, no card). https://docs.tomtom.com/traffic-api/documentation/tomtom-orbis-maps/v2/traffic-flow/raster-flow-tiles
 *
 * The browser asks this server for tiles at /api/traffic/{z}/{x}/{y}.png and
 * never sees the key. Each tile is kept in memory for two minutes, so several
 * redraws cost one TomTom request, and a daily budget (TOMTOM_DAILY_TILE_LIMIT,
 * default 6,000 ≈ 186K a month) stops requests before the free quota runs out.
 * The count is kept in SQLite so a restart does not reset it.
 *
 * The polled "source" only reports status (key present, tiles used today).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { area } from '../config.ts';
import { getDb, getEnv, withFetchSlot } from '../runtime.ts';
import type { FeatureCollection, SourceOptions } from './source.ts';

const apiKey = () => getEnv('TOMTOM_API_KEY') || '';
const apiBase = () => getEnv('TOMTOM_BASE_URL') || 'https://api.tomtom.com';
const dailyLimit = () => Number.parseInt(getEnv('TOMTOM_DAILY_TILE_LIMIT') || '', 10) || 6000;
const TTL_MS = 120_000;
const MAX_CACHED = 800;
/** Tiles are requested at 512 px, a quarter of the requests of 256 px tiles. */
export const TRAFFIC_TILE_SIZE = 512;
const MIN_Z = 5;
const MAX_Z = 17;

const cache = new Map<string, { at: number; png: Uint8Array }>();
let lastError: string | null = null;

// ---------------------------------------------------------------- daily budget (UTC day)

const today = () => new Date().toISOString().slice(0, 10);
let usedDay = '';
let used = 0;

function ensureDayLoaded(): void {
  const t = today();
  if (usedDay === t) return;
  usedDay = t;
  const row = getDb().prepare('SELECT value FROM cache WHERE key = ?').get(`tomtom-tiles:${t}`) as { value?: string } | undefined;
  used = Number(row?.value ?? 0);
}

function tilesUsed(): number {
  ensureDayLoaded();
  return used;
}

function countTile() {
  ensureDayLoaded();
  used++;
  getDb()
    .prepare(
      'INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    )
    .run(`tomtom-tiles:${usedDay}`, String(used), Date.now());
}

// ---------------------------------------------------------------- tile helpers

/** Does tile z/x/y touch the area box (with a margin)? Avoids spending budget on tiles nobody needs. */
function tileTouchesArea(z: number, x: number, y: number): boolean {
  const n = 2 ** z;
  const lon = (t: number) => (t / n) * 360 - 180;
  const lat = (t: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * t) / n))) * 180) / Math.PI;
  const b = area.bbox;
  const pad = 0.5;
  return lon(x + 1) >= b.west - pad && lon(x) <= b.east + pad && lat(y) >= b.south - pad && lat(y + 1) <= b.north + pad;
}

function upstreamSignal(req: FastifyRequest, ms: number): AbortSignal {
  const ctl = new AbortController();
  req.raw.once('close', () => ctl.abort());
  return AbortSignal.any([ctl.signal, AbortSignal.timeout(ms)]);
}

/** Tiny fully transparent PNG for tiles outside the area. */
const EMPTY_PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='), (c) => c.charCodeAt(0));

export async function fetchTrafficTile(
  zStr: string,
  xStr: string,
  yFile: string,
  signal?: AbortSignal,
): Promise<{ status: number; body: Uint8Array | string; contentType: string; cacheControl?: string }> {
  const m = /^(\d+)\.png$/.exec(yFile);
  const z = Number(zStr);
  const x = Number(xStr);
  const y = m ? Number(m[1]) : NaN;
  if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y) || z < MIN_Z || z > MAX_Z || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) {
    return { status: 400, body: JSON.stringify({ error: 'bad tile' }), contentType: 'application/json' };
  }
  const key = apiKey();
  if (!key) return { status: 404, body: JSON.stringify({ error: 'no TomTom key configured' }), contentType: 'application/json' };
  if (!tileTouchesArea(z, x, y)) {
    return { status: 200, body: EMPTY_PNG, contentType: 'image/png', cacheControl: 'private, max-age=110' };
  }

  const k = `${z}/${x}/${y}`;
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < TTL_MS) {
    return { status: 200, body: hit.png, contentType: 'image/png', cacheControl: 'private, max-age=110' };
  }

  const limit = dailyLimit();
  if (tilesUsed() >= limit) {
    if (hit) return { status: 200, body: hit.png, contentType: 'image/png', cacheControl: 'private, max-age=110' };
    return { status: 200, body: EMPTY_PNG, contentType: 'image/png', cacheControl: 'private, max-age=60' };
  }

  const url = `${apiBase()}/maps/orbis/traffic/flow/raster/tile/${z}/${x}/${y}?apiVersion=2&style=dark&tileSize=${TRAFFIC_TILE_SIZE}`;
  let res: Response;
  try {
    countTile();
    const timeout = AbortSignal.timeout(15_000);
    res = await withFetchSlot(() =>
      fetch(url, {
        headers: { 'TomTom-Api-Key': key, Accept: 'image/png' },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: 'error',
      }),
    );
  } catch {
    lastError = 'TomTom unreachable';
    return hit
      ? { status: 200, body: hit.png, contentType: 'image/png', cacheControl: 'private, max-age=110' }
      : { status: 502, body: JSON.stringify({ error: 'TomTom unreachable' }), contentType: 'application/json' };
  }
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || !type.startsWith('image/png')) {
    const body = (await res.text().catch(() => '')).slice(0, 160);
    lastError = `TomTom HTTP ${res.status}${body ? `: ${body}` : ''}`;
    return hit
      ? { status: 200, body: hit.png, contentType: 'image/png', cacheControl: 'private, max-age=110' }
      : { status: 502, body: JSON.stringify({ error: `traffic tile unavailable (${res.status})` }), contentType: 'application/json' };
  }
  const png = new Uint8Array(await res.arrayBuffer());
  lastError = null;
  cache.delete(k);
  cache.set(k, { at: Date.now(), png });
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
  return { status: 200, body: png, contentType: 'image/png', cacheControl: 'private, max-age=110' };
}

export function registerTrafficProxy(app: FastifyInstance): void {
  app.get<{ Params: { z: string; x: string; y: string } }>('/api/traffic/:z/:x/:y', async (req, reply) => {
    const out = await fetchTrafficTile(req.params.z, req.params.x, req.params.y, upstreamSignal(req, 15_000));
    if (out.cacheControl) reply.header('Cache-Control', out.cacheControl);
    return reply.code(out.status).type(out.contentType).send(typeof out.body === 'string' ? out.body : Buffer.from(out.body));
  });
}

export function trafficSource(): Omit<SourceOptions, 'id'> {
  return {
    intervalMs: 60_000,
    missingKey: () => (apiKey() ? null : 'TOMTOM_API_KEY is not set: traffic speeds are off'),
    async fetch(): Promise<FeatureCollection> {
      const n = tilesUsed();
      const limit = dailyLimit();
      const fc: FeatureCollection = {
        type: 'FeatureCollection',
        features: [],
        detail: `${n.toLocaleString('en-US')} of ${limit.toLocaleString('en-US')} TomTom tiles used today (UTC)`,
      };
      if (n >= limit) fc.note = 'Daily tile budget used: speeds frozen until 00:00 UTC';
      else if (lastError) fc.note = lastError;
      return fc;
    },
  };
}
