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
import { db } from '../db.ts';
import type { FeatureCollection, SourceOptions } from './source.ts';

const KEY = process.env.TOMTOM_API_KEY || '';
const BASE = process.env.TOMTOM_BASE_URL || 'https://api.tomtom.com';
const DAILY_LIMIT = Number.parseInt(process.env.TOMTOM_DAILY_TILE_LIMIT || '', 10) || 6000;
const TTL_MS = 120_000;
const MAX_CACHED = 800;
/** Tiles are requested at 512 px, a quarter of the requests of 256 px tiles. */
export const TRAFFIC_TILE_SIZE = 512;
const MIN_Z = 5;
const MAX_Z = 17;

const cache = new Map<string, { at: number; png: Buffer }>();
let lastError: string | null = null;

// ---------------------------------------------------------------- daily budget (UTC day)

const today = () => new Date().toISOString().slice(0, 10);
const getUsed = db.prepare('SELECT value FROM cache WHERE key = ?');
const setUsed = db.prepare(
  'INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
);
let usedDay = today();
let used = Number((getUsed.get(`tomtom-tiles:${usedDay}`) as { value?: string } | undefined)?.value ?? 0);

function tilesUsed(): number {
  if (usedDay !== today()) {
    usedDay = today();
    used = 0;
  }
  return used;
}

function countTile() {
  tilesUsed();
  used++;
  setUsed.run(`tomtom-tiles:${usedDay}`, String(used), Date.now());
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
const EMPTY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

export function registerTrafficProxy(app: FastifyInstance): void {
  app.get<{ Params: { z: string; x: string; y: string } }>('/api/traffic/:z/:x/:y', async (req, reply) => {
    const m = /^(\d+)\.png$/.exec(req.params.y);
    const z = Number(req.params.z);
    const x = Number(req.params.x);
    const y = m ? Number(m[1]) : NaN;
    if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y) || z < MIN_Z || z > MAX_Z || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) {
      return reply.code(400).send({ error: 'bad tile' });
    }
    if (!KEY) return reply.code(404).send({ error: 'no TomTom key configured' });
    reply.header('Cache-Control', 'private, max-age=110');
    if (!tileTouchesArea(z, x, y)) return reply.type('image/png').send(EMPTY_PNG);

    const k = `${z}/${x}/${y}`;
    const hit = cache.get(k);
    if (hit && Date.now() - hit.at < TTL_MS) return reply.type('image/png').send(hit.png);

    if (tilesUsed() >= DAILY_LIMIT) {
      // Out of budget: an older copy is better than nothing.
      if (hit) return reply.type('image/png').send(hit.png);
      // A blank tile, not an error: the panel row already says the budget is used.
      return reply.header('Cache-Control', 'private, max-age=60').type('image/png').send(EMPTY_PNG);
    }

    const url = `${BASE}/maps/orbis/traffic/flow/raster/tile/${z}/${x}/${y}?apiVersion=2&style=dark&tileSize=${TRAFFIC_TILE_SIZE}`;
    let res: Response;
    try {
      countTile();
      res = await fetch(url, {
        headers: { 'TomTom-Api-Key': KEY, Accept: 'image/png' },
        signal: upstreamSignal(req, 15_000),
        redirect: 'error',
      });
    } catch {
      lastError = 'TomTom unreachable';
      return hit ? reply.type('image/png').send(hit.png) : reply.code(502).send({ error: 'TomTom unreachable' });
    }
    const type = res.headers.get('content-type') ?? '';
    if (!res.ok || !type.startsWith('image/png')) {
      const body = (await res.text().catch(() => '')).slice(0, 160);
      lastError = `TomTom HTTP ${res.status}${body ? `: ${body}` : ''}`;
      req.log.warn({ status: res.status }, 'traffic tile failed');
      return hit ? reply.type('image/png').send(hit.png) : reply.code(502).send({ error: `traffic tile unavailable (${res.status})` });
    }
    const png = Buffer.from(await res.arrayBuffer());
    lastError = null;
    cache.delete(k);
    cache.set(k, { at: Date.now(), png });
    if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
    return reply.type('image/png').send(png);
  });
}

export function trafficSource(): Omit<SourceOptions, 'id'> {
  return {
    intervalMs: 60_000,
    missingKey: () => (KEY ? null : 'TOMTOM_API_KEY is not set: traffic speeds are off'),
    async fetch(): Promise<FeatureCollection> {
      const n = tilesUsed();
      const fc: FeatureCollection = {
        type: 'FeatureCollection',
        features: [],
        detail: `${n.toLocaleString('en-US')} of ${DAILY_LIMIT.toLocaleString('en-US')} TomTom tiles used today (UTC)`,
      };
      if (n >= DAILY_LIMIT) fc.note = 'Daily tile budget used: speeds frozen until 00:00 UTC';
      else if (lastError) fc.note = lastError;
      return fc;
    },
  };
}
