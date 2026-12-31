/**
 * Singleton SQLite-backed Durable Object running Helios's state, live
 * WebSockets (Hibernation API), staggered source pollers, phone alerts,
 * NWS-backed morning brief, and zero-CPU stream proxies on Workers Free.
 */
import { DurableObject } from 'cloudflare:workers';
import { HRRR_FIELDS, RAIN_BOX, type HrrrField } from '../shared/grib.ts';
import { area, config } from '../server/config.ts';
import { areaOutline, inBBox } from '../server/geo.ts';
import { baselines, initHistorySchema, pruneHistory, record } from '../server/history.ts';
import { initNotifySchema, Notifier } from '../server/notify/index.ts';
import { loadNwsWeather, loadPlaceForecast } from '../server/notify/nws-brief.ts';
import { KINDS } from '../server/notify/rules.ts';
import { createConsoleLogger, setDb, setWorkerRuntime, withFetchSlot, type SqlDb } from '../server/runtime.ts';
import { airSource } from '../server/sources/air.ts';
import { alertsSource } from '../server/sources/alerts.ts';
import { buoysSource } from '../server/sources/buoys.ts';
import { calfireSource } from '../server/sources/calfire.ts';
import { cameraLinks, camerasSource } from '../server/sources/cameras.ts';
import { closureJobs, closuresSource } from '../server/sources/closures.ts';
import { evacSource } from '../server/sources/evac.ts';
import { firesSource } from '../server/sources/fires.ts';
import { flightsSource } from '../server/sources/flights.ts';
import { fileUrl as hrrrFileUrl, LAST_HOUR as HRRR_LAST_HOUR } from '../server/sources/hrrr.ts';
import { incidentsSource } from '../server/sources/incidents.ts';
import { internetSource } from '../server/sources/internet.ts';
import { outagesSource } from '../server/sources/outages.ts';
import { perimetersSource } from '../server/sources/perimeters.ts';
import { quakesSource } from '../server/sources/quakes.ts';
import { fetchPastRadarResponse, getRadarFrame, radarSource } from '../server/sources/radar.ts';
import { getRiverHistory, riversSource } from '../server/sources/rivers.ts';
import { smokeSource } from '../server/sources/smoke.ts';
import { PolledSource, type LayerMessage } from '../server/sources/source.ts';
import { fetchTrafficTile, trafficSource } from '../server/sources/traffic.ts';
import { busesSource, railSource, trainsSource } from '../server/sources/transit.ts';
import { fetchWebcamImage, webcamsSource } from '../server/sources/webcams.ts';
import { windSource } from '../server/sources/wind.ts';
import {
  checkCredentials,
  checkSecretToken,
  createSession,
  destroySession,
  getSession,
  getSessionByHash,
  parseCookie,
  purgeExpiredSessions,
  SESSION_COOKIE,
  sha256Hex,
} from './auth.ts';

export interface WorkerEnv {
  ASSETS: Fetcher;
  HELIOS_HUB: DurableObjectNamespace<HeliosHub>;
  COOKIE_SECURE?: string;
  TRUST_PROXY?: string;
  PUBLIC_URL?: string;
  SESSION_TTL_HOURS?: string;
  TOMTOM_DAILY_TILE_LIMIT?: string;
  LOG_LEVEL?: string;
  NWS_CONTACT?: string;
  OPENSKY_CLIENT_ID?: string;
  OPENSKY_CLIENT_SECRET?: string;
  ADSB_LOL_API_KEY?: string;
  FIRMS_MAP_KEY?: string;
  TOMTOM_API_KEY?: string;
  METROLINK_API_KEY?: string;
  MTS_API_KEY?: string;
  WINDY_WEBCAMS_KEY?: string;
  BARK_KEY?: string;
  BARK_ENCRYPTION_KEY?: string;
  SETUP_TOKEN?: string;
}

const MAX_PLACES = 20;
const PLACE_KINDS = new Set(['home', 'work', 'other']);
const CAM_ID_RE = /^d\d{1,2}-[A-Za-z0-9_.-]{1,120}$/;
const CAM_FILE_RE = /^[A-Za-z0-9_.-]{1,120}\.(m3u8|ts|aac|m4s|mp4)$/;
const VIDEO_TYPES: Record<string, string> = {
  m3u8: 'application/vnd.apple.mpegurl',
  ts: 'video/mp2t',
  aac: 'audio/aac',
  m4s: 'video/iso.segment',
  mp4: 'video/mp4',
};
/** Oversized district JSON streamed raw to the browser on Workers Free (10 ms CPU cap). */
const RAW_CLOSURE_KEYS = ['lcs7'];

const PUBLIC_PATHS = new Set(['/', '/login', '/index.html', '/login.html', '/api/login', '/api/admin/seed']);
const LIMIT_WINDOW_MS = 15 * 60_000;
const LIMIT_LOCK_MS = 15 * 60_000;
const LIMIT_MAX_PER_IP = 5;
const LIMIT_GLOBAL_WINDOW_MS = 60 * 60_000;
const LIMIT_MAX_GLOBAL = 50;
const MAX_JSON_BODY = 16 * 1024;
const MAX_SEED_BODY = 2 * 1024 * 1024;
const MAX_HRRR_SLICE = 10 * 1024 * 1024;
const MAX_PLAYLIST_BYTES = 256 * 1024;
const KIND_IDS = KINDS.map((k) => k.id);

const ACTIVE_TICK_MS = 12_000;
const IDLE_GRACE_MS = 60_000;
const IDLE_TICK_MS = 60_000;
const SAMPLE_MS = 30 * 60_000;
const HOUSEKEEPING_MS = 10 * 60_000;

function wrapSql(sql: SqlStorage): SqlDb {
  return {
    exec: (query: string) => {
      sql.exec(query);
    },
    prepare: (query: string) => ({
      get: (...params: unknown[]) => sql.exec(query, ...params).toArray()[0],
      all: (...params: unknown[]) => sql.exec(query, ...params).toArray(),
      run: (...params: unknown[]) => {
        const cur = sql.exec(query, ...params);
        return { changes: cur.rowsWritten };
      },
    }),
  };
}

function json(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders },
  });
}

function sameOrigin(req: Request): boolean {
  const fetchSite = req.headers.get('Sec-Fetch-Site');
  if (fetchSite === 'cross-site') return false;
  const origin = req.headers.get('Origin');
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(req.url).host;
  } catch {
    return false;
  }
}

async function readJsonLimited(req: Request, maxBytes: number): Promise<{ ok: true; data: unknown } | { ok: false; status: number; error: string }> {
  const lenHeader = Number(req.headers.get('Content-Length'));
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) return { ok: false, status: 413, error: 'payload_too_large' };
  const text = await req.text().catch(() => '');
  if (text.length > maxBytes || new TextEncoder().encode(text).length > maxBytes) {
    return { ok: false, status: 413, error: 'payload_too_large' };
  }
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: 'invalid_json' };
  }
}

function isValidNotifySettings(v: unknown): v is Parameters<Notifier['updateSettings']>[0] {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const obj = v as Record<string, unknown>;
  const allowed = new Set(['enabled', 'kinds', 'mutedPlaces', 'quiet', 'brief']);
  if (Object.keys(obj).some((k) => !allowed.has(k))) return false;
  if (typeof obj.enabled !== 'boolean') return false;
  if (!obj.kinds || typeof obj.kinds !== 'object' || Array.isArray(obj.kinds)) return false;
  const kinds = obj.kinds as Record<string, unknown>;
  if (Object.keys(kinds).length !== KIND_IDS.length || !KIND_IDS.every((id) => typeof kinds[id] === 'boolean')) return false;
  if (!Array.isArray(obj.mutedPlaces) || obj.mutedPlaces.length > 100 || !obj.mutedPlaces.every((n) => typeof n === 'number' && Number.isInteger(n))) return false;
  if (!obj.quiet || typeof obj.quiet !== 'object' || Array.isArray(obj.quiet)) return false;
  const quiet = obj.quiet as Record<string, unknown>;
  if (
    Object.keys(quiet).length !== 3 ||
    typeof quiet.on !== 'boolean' ||
    typeof quiet.from !== 'number' || !Number.isInteger(quiet.from) || quiet.from < 0 || quiet.from > 23 ||
    typeof quiet.to !== 'number' || !Number.isInteger(quiet.to) || quiet.to < 0 || quiet.to > 23
  ) return false;
  if (!obj.brief || typeof obj.brief !== 'object' || Array.isArray(obj.brief)) return false;
  const brief = obj.brief as Record<string, unknown>;
  if (
    Object.keys(brief).length !== 2 ||
    typeof brief.on !== 'boolean' ||
    typeof brief.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(brief.time)
  ) return false;
  return true;
}

function checkPlaylist(text: string, base: URL): string | null {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) {
      if (/URI="/i.test(line)) return null;
      out.push(line);
      continue;
    }
    let name = line;
    if (/^https?:/i.test(line)) {
      const u = new URL(line);
      if (u.origin !== base.origin || new URL('./', u).pathname !== base.pathname) return null;
      name = u.pathname.split('/').at(-1)!;
    }
    if (!CAM_FILE_RE.test(name)) return null;
    out.push(name);
  }
  return out.join('\n') + '\n';
}

function setSessionCookie(token: string): string {
  const maxAge = Math.floor(config.sessionTtlMs / 1000);
  const parts = [`${SESSION_COOKIE}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAge}`];
  if (config.cookieSecure) parts.push('Secure');
  return parts.join('; ');
}

function clearSessionCookie(): string {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (config.cookieSecure) parts.push('Secure');
  return parts.join('; ');
}

export class HeliosHub extends DurableObject<WorkerEnv> {
  private log;
  private sources: PolledSource[];
  private notifier: Notifier;
  private loginQueue: Promise<unknown> = Promise.resolve();
  private lastClientAt = 0;
  private lastSampleAt = 0;
  private lastHousekeepAt = 0;
  private lastHeartbeatAt = 0;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    setWorkerRuntime(env as unknown as Record<string, string | undefined>);
    setDb(wrapSql(ctx.storage.sql));

    // Run schema setup synchronously so sources calling loadCache() in their
    // constructors always see initialized tables.
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id            INTEGER PRIMARY KEY,
        username      TEXT    NOT NULL UNIQUE,
        password_hash TEXT    NOT NULL,
        created_at    INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT    PRIMARY KEY,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cache (
        key        TEXT    PRIMARY KEY,
        value      TEXT    NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS places (
        id         INTEGER PRIMARY KEY,
        name       TEXT    NOT NULL,
        kind       TEXT    NOT NULL,
        address    TEXT,
        lon        REAL    NOT NULL,
        lat        REAL    NOT NULL,
        approx     INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_limits (
        bucket       TEXT    PRIMARY KEY,
        failures     TEXT    NOT NULL,
        locked_until INTEGER NOT NULL
      );
    `);
    initHistorySchema();
    initNotifySchema();
    purgeExpiredSessions();

    this.log = createConsoleLogger(config.logLevel, { app: 'helios' });
    const onLayer = (m: LayerMessage, rawJson?: string) => this.onLayer(m, rawJson);

    this.sources = [
      new PolledSource({ id: 'quakes', ...quakesSource(config.userAgent) }, onLayer, this.log),
      new PolledSource({ id: 'alerts', ...alertsSource(config.userAgent, this.log) }, onLayer, this.log),
      new PolledSource({ id: 'cameras', ...camerasSource(config.userAgentPlain, this.log) }, onLayer, this.log),
      new PolledSource({ id: 'fires', ...firesSource(config.userAgentPlain, this.log) }, onLayer, this.log),
      new PolledSource({ id: 'flights', ...flightsSource(config.userAgentPlain, this.log) }, onLayer, this.log),
      new PolledSource({ id: 'incidents', ...incidentsSource(config.userAgentPlain) }, onLayer, this.log),
      new PolledSource(
        { id: 'closures', ...closuresSource(config.userAgentPlain, this.log, { skipKeys: RAW_CLOSURE_KEYS, incremental: true }) },
        onLayer,
        this.log,
      ),
      new PolledSource({ id: 'traffic', ...trafficSource() }, onLayer, this.log),
      new PolledSource({ id: 'trains', ...trainsSource(config.userAgentPlain) }, onLayer, this.log),
      new PolledSource({ id: 'rail', ...railSource(config.userAgentPlain, this.log) }, onLayer, this.log),
      new PolledSource({ id: 'buses', ...busesSource(config.userAgentPlain, this.log) }, onLayer, this.log),
      new PolledSource({ id: 'outages', ...outagesSource(config.userAgentPlain, this.log) }, onLayer, this.log),
      new PolledSource({ id: 'internet', ...internetSource(config.userAgentPlain, this.log) }, onLayer, this.log),
      new PolledSource({ id: 'smoke', ...smokeSource(config.userAgentPlain) }, onLayer, this.log),
      new PolledSource({ id: 'air', ...airSource(config.userAgentPlain) }, onLayer, this.log),
      new PolledSource({ id: 'calfire', ...calfireSource(config.userAgentPlain) }, onLayer, this.log),
      new PolledSource({ id: 'webcams', ...webcamsSource(config.userAgentPlain, this.log) }, onLayer, this.log),
      new PolledSource({ id: 'rivers', ...riversSource(config.userAgentPlain, this.log) }, onLayer, this.log),
      new PolledSource({ id: 'buoys', ...buoysSource(config.userAgentPlain) }, onLayer, this.log),
      new PolledSource({ id: 'wind', ...windSource(config.userAgentPlain, this.log) }, onLayer, this.log),
      new PolledSource({ id: 'radar', ...radarSource(config.userAgentPlain) }, onLayer, this.log),
      new PolledSource({ id: 'evac', ...evacSource(config.userAgentPlain) }, onLayer, this.log),
      new PolledSource({ id: 'perimeters', ...perimetersSource(config.userAgentPlain) }, onLayer, this.log),
    ];

    this.notifier = new Notifier(this.sources, this.log, {
      weatherLoader: loadNwsWeather,
      autoTick: false,
    });
    this.notifier.onChange = () => void this.scheduleAlarm();
  }

  // ---------------------------------------------------------------- persistent rate limiter (survives DO hibernation)

  private retryAfterMs(ip: string, now = Date.now()): number {
    const read = (bucket: string) =>
      this.ctx.storage.sql.exec('SELECT locked_until FROM auth_limits WHERE bucket = ?', bucket).toArray()[0] as
        | { locked_until: number }
        | undefined;
    const ipWait = Math.max(0, (read(`ip:${ip}`)?.locked_until ?? 0) - now);
    const globalWait = Math.max(0, (read('global')?.locked_until ?? 0) - now);
    return Math.max(ipWait, globalWait);
  }

  private recordAuthFailure(ip: string, now = Date.now()): void {
    const bump = (bucket: string, windowMs: number, max: number) => {
      const row = this.ctx.storage.sql
        .exec('SELECT failures, locked_until FROM auth_limits WHERE bucket = ?', bucket)
        .toArray()[0] as { failures: string; locked_until: number } | undefined;
      let list: number[] = [];
      try {
        list = row ? (JSON.parse(row.failures) as number[]) : [];
      } catch {
        list = [];
      }
      list = list.filter((t) => now - t < windowMs);
      list.push(now);
      let lockedUntil = row?.locked_until ?? 0;
      if (list.length >= max) {
        lockedUntil = now + LIMIT_LOCK_MS;
        list = [];
      }
      this.ctx.storage.sql.exec(
        'INSERT INTO auth_limits (bucket, failures, locked_until) VALUES (?, ?, ?) ON CONFLICT(bucket) DO UPDATE SET failures = excluded.failures, locked_until = excluded.locked_until',
        bucket,
        JSON.stringify(list),
        lockedUntil,
      );
    };
    bump(`ip:${ip}`, LIMIT_WINDOW_MS, LIMIT_MAX_PER_IP);
    bump('global', LIMIT_GLOBAL_WINDOW_MS, LIMIT_MAX_GLOBAL);
  }

  private clearAuthFailure(ip: string): void {
    this.ctx.storage.sql.exec('DELETE FROM auth_limits WHERE bucket = ?', `ip:${ip}`);
  }

  private sweepAuthLimits(now = Date.now()): void {
    const rows = this.ctx.storage.sql.exec('SELECT bucket, failures, locked_until FROM auth_limits').toArray() as {
      bucket: string;
      failures: string;
      locked_until: number;
    }[];
    for (const r of rows) {
      if (r.locked_until > now) continue;
      const windowMs = r.bucket === 'global' ? LIMIT_GLOBAL_WINDOW_MS : LIMIT_WINDOW_MS;
      let list: number[] = [];
      try {
        list = JSON.parse(r.failures) as number[];
      } catch {
        list = [];
      }
      if (list.every((t) => now - t >= windowMs)) {
        this.ctx.storage.sql.exec('DELETE FROM auth_limits WHERE bucket = ?', r.bucket);
      }
    }
  }

  // ---------------------------------------------------------------- WebSockets & Alarm scheduler

  private sockets(): WebSocket[] {
    return this.ctx.getWebSockets();
  }

  private closeEndedSessions(): void {
    for (const ws of this.sockets()) {
      const att = ws.deserializeAttachment() as { tokenHash?: string } | null;
      if (!getSessionByHash(att?.tokenHash)) {
        try {
          ws.close(4401, 'session ended');
        } catch {
          /* already closed */
        }
      }
    }
  }

  private broadcastRaw(data: string, targets?: WebSocket[]): void {
    const sockets = targets ?? this.sockets();
    for (const ws of sockets) {
      try {
        ws.send(data);
      } catch {
        /* ignore dead socket */
      }
    }
  }

  private broadcast(message: unknown): void {
    const sockets = this.sockets();
    if (!sockets.length) return;
    this.broadcastRaw(JSON.stringify(message), sockets);
  }

  private onLayer(m: LayerMessage, rawJson?: string): void {
    const sockets = this.sockets();
    if (sockets.length) {
      this.broadcastRaw(rawJson ?? JSON.stringify(m), sockets);
    }
    if (m.status.state !== 'ok' || m.status.note || (m.id !== 'incidents' && m.id !== 'outages')) return;
    const features = (this.sources.find((s) => s.id === m.id)?.data?.features ?? []) as {
      properties: { kind: string; customers?: number | null };
    }[];
    if (m.id === 'incidents') {
      record('incidents', features.length);
      record('collisions', features.filter((f) => f.properties.kind === 'collision').length);
    } else {
      record(
        'powerOut',
        features.reduce((n, f) => n + (f.properties.kind === 'unplanned' ? (f.properties.customers ?? 0) : 0), 0),
      );
    }
    this.broadcast({ type: 'baselines', list: baselines() });
  }

  private async scheduleAlarm(delayMs?: number): Promise<void> {
    const now = Date.now();
    const watching = this.sockets().length > 0 || now - this.lastClientAt < IDLE_GRACE_MS;
    const next = delayMs ?? (watching ? ACTIVE_TICK_MS : IDLE_TICK_MS);
    await this.ctx.storage.setAlarm(now + next);
  }

  async onCron(): Promise<void> {
    await this.alarm();
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const activeClients = this.sockets().length > 0;
    if (activeClients) this.lastClientAt = now;
    const watching = activeClients || now - this.lastClientAt < IDLE_GRACE_MS;

    if (activeClients && now - this.lastHeartbeatAt >= 12_000) {
      this.closeEndedSessions();
      this.broadcast({ type: 'heartbeat', serverTime: now });
      this.lastHeartbeatAt = now;
    }

    // Poll at most 1 due source per alarm invocation to stay well inside
    // Workers Free limits (50 external subrequests, 10 ms CPU).
    const candidates = this.sources
      .filter((s) => (watching || this.notifier.needs(s.id)) && s.isDue(now))
      .sort((a, b) => a.nextDueAt - b.nextDueAt);

    if (candidates.length > 0) {
      // Avoid overlapping heavy parse with other work; keep brief weather fast on Free tier.
      await candidates[0].pollOnce();
    } else if (!watching && now - this.lastSampleAt >= SAMPLE_MS) {
      this.lastSampleAt = now;
      const sampleTarget = this.sources.find((s) => s.id === 'incidents' || s.id === 'outages');
      if (sampleTarget) await sampleTarget.pollOnce();
    }

    await this.notifier.tick(now);

    if (now - this.lastHousekeepAt >= HOUSEKEEPING_MS) {
      this.lastHousekeepAt = now;
      purgeExpiredSessions();
      pruneHistory();
      this.sweepAuthLimits(now);
    }

    const stillMoreDue = this.sources.some((s) => (watching || this.notifier.needs(s.id)) && s.isDue(Date.now()));
    const nextDelay = stillMoreDue ? 2_500 : watching ? ACTIVE_TICK_MS : IDLE_TICK_MS;
    await this.scheduleAlarm(nextDelay);
  }

  webSocketMessage(): void {
    /* browser only listens */
  }

  webSocketClose(ws: WebSocket): void {
    try {
      ws.close();
    } catch {
      /* already closed */
    }
    if (this.sockets().length === 0) this.lastClientAt = Date.now();
  }

  webSocketError(ws: WebSocket): void {
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }

  // ---------------------------------------------------------------- HTTP router

  private oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const run = this.loginQueue.then(work);
    this.loginQueue = run.catch(() => {});
    return run;
  }

  private listPlaces() {
    return (
      this.ctx.storage.sql.exec('SELECT id, name, kind, address, lon, lat, approx FROM places ORDER BY id').toArray() as {
        id: number;
        name: string;
        kind: string;
        address: string | null;
        lon: number;
        lat: number;
        approx: number;
      }[]
    ).map((p) => ({ ...p, approx: p.approx === 1 }));
  }

  private async servePage(request: Request, file: string): Promise<Response> {
    const url = new URL(`/${file}`, request.url);
    const res = await this.env.ASSETS.fetch(new Request(url.toString(), { method: 'GET' }));
    if (!res.ok) return new Response('Frontend asset missing', { status: 503 });
    return new Response(res.body, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const token = parseCookie(request.headers.get('Cookie'), SESSION_COOKIE);
    const session = await getSession(token);

    if (!PUBLIC_PATHS.has(path)) {
      if ((method !== 'GET' || path === '/ws') && !sameOrigin(request)) return json({ error: 'forbidden' }, 403);
      if (!session) return json({ error: 'unauthorized' }, 401);
    }

    // ---- pages (canonical redirect prevents direct *.html access bypassing auth/CSP)
    if (path === '/index.html' && method === 'GET') {
      return Response.redirect(new URL('/', request.url).toString(), 301);
    }
    if (path === '/login.html' && method === 'GET') {
      return Response.redirect(new URL('/login', request.url).toString(), 301);
    }
    if (path === '/' && method === 'GET') {
      return session ? this.servePage(request, 'index.html') : Response.redirect(new URL('/login', request.url).toString(), 302);
    }
    if (path === '/login' && method === 'GET') {
      return session ? Response.redirect(new URL('/', request.url).toString(), 302) : this.servePage(request, 'login.html');
    }

    // ---- WebSocket
    if (path === '/ws' && method === 'GET') {
      if (request.headers.get('Upgrade') !== 'websocket') return json({ error: 'expected websocket' }, 426);
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const tokenHash = await sha256Hex(token!);
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ tokenHash });
      server.send(JSON.stringify({ type: 'hello', serverTime: Date.now(), user: session!.username }));
      for (const s of this.sources) server.send(s.snapshotJson());
      server.send(JSON.stringify({ type: 'baselines', list: baselines() }));
      this.lastClientAt = Date.now();
      this.lastHeartbeatAt = Date.now();
      await this.scheduleAlarm(500);
      return new Response(null, { status: 101, webSocket: client });
    }

    // ---- one-time seed route (disabled once SETUP_TOKEN secret is deleted)
    if (path === '/api/admin/seed' && method === 'POST') {
      if (!this.env.SETUP_TOKEN) return json({ error: 'not_found' }, 404);
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      const wait = this.retryAfterMs(ip);
      if (wait > 0) return json({ error: 'too_many_attempts', retryAfter: Math.ceil(wait / 1000) }, 429);
      const ok = await checkSecretToken(request.headers.get('X-Setup-Token'), this.env.SETUP_TOKEN);
      if (!ok) {
        this.recordAuthFailure(ip);
        return json({ error: 'forbidden' }, 403);
      }
      this.clearAuthFailure(ip);
      return this.handleSeed(request, url);
    }

    // ---- auth API
    if (path === '/api/login' && method === 'POST') {
      if (!sameOrigin(request)) return json({ error: 'forbidden' }, 403);
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      return this.oneAtATime(async () => {
        const wait = this.retryAfterMs(ip);
        if (wait > 0) {
          const secs = Math.ceil(wait / 1000);
          return json({ error: 'too_many_attempts', retryAfter: secs }, 429, { 'Retry-After': String(secs) });
        }
        const parsed = await readJsonLimited(request, MAX_JSON_BODY);
        if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
        const body = parsed.data as { username?: unknown; password?: unknown } | null;
        if (!body || typeof body.username !== 'string' || typeof body.password !== 'string' || !body.username.trim() || !body.password || body.username.length > 64 || body.password.length > 256) {
          return json({ error: 'invalid_request' }, 400);
        }
        const user = await checkCredentials(body.username.trim(), body.password);
        if (!user) {
          this.recordAuthFailure(ip);
          this.log.warn({ ip }, 'login failed');
          return json({ error: 'invalid_credentials' }, 401);
        }
        this.clearAuthFailure(ip);
        await destroySession(token);
        const newTok = await createSession(user.id);
        this.log.info({ user: user.username }, 'login ok');
        return new Response(null, { status: 204, headers: { 'Set-Cookie': setSessionCookie(newTok), 'Cache-Control': 'no-store' } });
      });
    }

    if (path === '/api/logout' && method === 'POST') {
      await destroySession(token);
      this.closeEndedSessions();
      return new Response(null, { status: 204, headers: { 'Set-Cookie': clearSessionCookie(), 'Cache-Control': 'no-store' } });
    }

    if (path === '/api/session' && method === 'GET') {
      return json({ username: session!.username, expiresAt: session!.expiresAt });
    }

    if (path === '/api/config' && method === 'GET') {
      return json({ area, outline: areaOutline, rawClosures: RAW_CLOSURE_KEYS, hrrrMode: 'client' });
    }

    // ---- places
    if (path === '/api/places' && method === 'GET') return json(this.listPlaces());
    if (path === '/api/places' && method === 'POST') {
      const b = await this.parsePlaceBody(request);
      if (!b) return json({ error: 'invalid_place' }, 400);
      if (!inBBox(b.lon, b.lat, area.bbox)) return json({ error: 'outside_area' }, 400);
      if (this.listPlaces().length >= MAX_PLACES) return json({ error: 'too_many_places' }, 409);
      this.ctx.storage.sql.exec(
        'INSERT INTO places (name, kind, address, lon, lat, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        b.name,
        b.kind,
        b.address,
        b.lon,
        b.lat,
        Date.now(),
      );
      return json(this.listPlaces());
    }
    const placeWeatherMatch = /^\/api\/places\/(\d+)\/weather$/.exec(path);
    if (placeWeatherMatch && method === 'GET') {
      const id = Number(placeWeatherMatch[1]);
      const row = this.ctx.storage.sql
        .exec('SELECT id, name, lon, lat FROM places WHERE id = ?', id)
        .toArray()[0] as { id: number; name: string; lon: number; lat: number } | undefined;
      if (!row) return json({ error: 'not_found' }, 404);
      try {
        const forecast = await loadPlaceForecast(row, config.userAgent);
        return json(forecast, 200, { 'Cache-Control': 'private, max-age=300' });
      } catch {
        return json({ error: 'weather_unavailable' }, 502);
      }
    }
    const placeMatch = /^\/api\/places\/(\d+)$/.exec(path);
    if (placeMatch) {
      const id = Number(placeMatch[1]);
      if (method === 'PUT') {
        const b = await this.parsePlaceBody(request);
        if (!b) return json({ error: 'invalid_place' }, 400);
        if (!inBBox(b.lon, b.lat, area.bbox)) return json({ error: 'outside_area' }, 400);
        const cur = this.ctx.storage.sql.exec(
          'UPDATE places SET approx = CASE WHEN lon = ? AND lat = ? THEN approx ELSE 0 END, name = ?, kind = ?, address = ?, lon = ?, lat = ? WHERE id = ?',
          b.lon,
          b.lat,
          b.name,
          b.kind,
          b.address,
          b.lon,
          b.lat,
          id,
        );
        return cur.rowsWritten ? json(this.listPlaces()) : json({ error: 'not_found' }, 404);
      }
      if (method === 'DELETE') {
        const cur = this.ctx.storage.sql.exec('DELETE FROM places WHERE id = ?', id);
        return cur.rowsWritten ? json(this.listPlaces()) : json({ error: 'not_found' }, 404);
      }
    }

    // ---- phone alerts & brief
    if (path === '/api/notify' && method === 'GET') return json(this.notifier.getState());
    if (path === '/api/notify' && method === 'PUT') {
      const parsed = await readJsonLimited(request, MAX_JSON_BODY);
      if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
      if (!isValidNotifySettings(parsed.data)) return json({ error: 'invalid_settings' }, 400);
      return json(this.notifier.updateSettings(parsed.data));
    }
    if (path === '/api/notify/brief' && method === 'GET') {
      if (!this.notifier.hasPlaces()) return json({ error: 'Add a place first: the brief is about your places.' }, 409);
      return json(await this.notifier.previewBrief(Date.now()));
    }
    if (path === '/api/notify/brief' && method === 'POST') {
      const res = await this.notifier.sendBriefNow(Date.now());
      return res.ok ? json(res.state) : json({ error: res.error }, res.status);
    }
    if (path === '/api/notify/test' && method === 'POST') {
      const parsed = await readJsonLimited(request, MAX_JSON_BODY);
      if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
      const body = parsed.data as { urgent?: unknown } | null;
      if (!body || typeof body.urgent !== 'boolean') return json({ error: 'invalid_request' }, 400);
      const res = await this.notifier.sendTest(body.urgent);
      return res.ok ? json(res.state) : json({ error: res.error }, res.status);
    }

    // ---- proxies
    const camImg = /^\/api\/cameras\/([^/]+)\/image$/.exec(path);
    if (camImg && method === 'GET') return this.proxyCameraImage(camImg[1]);

    const camVid = /^\/api\/cameras\/([^/]+)\/video\/([^/]+)$/.exec(path);
    if (camVid && method === 'GET') return this.proxyCameraVideo(camVid[1], camVid[2]);

    const webImg = /^\/api\/webcams\/([^/]+)\/image$/.exec(path);
    if (webImg && method === 'GET') {
      return fetchWebcamImage(webImg[1], config.userAgentPlain, AbortSignal.timeout(20_000));
    }

    const traffic = /^\/api\/traffic\/(\d+)\/(\d+)\/([^/]+)$/.exec(path);
    if (traffic && method === 'GET') {
      const out = await fetchTrafficTile(traffic[1], traffic[2], traffic[3]);
      return new Response(typeof out.body === 'string' ? out.body : new Uint8Array(out.body), {
        status: out.status,
        headers: {
          'Content-Type': out.contentType,
          ...(out.cacheControl ? { 'Cache-Control': out.cacheControl } : {}),
        },
      });
    }

    const riverHist = /^\/api\/rivers\/([^/]+)\/history$/.exec(path);
    if (riverHist && method === 'GET') {
      try {
        const data = await getRiverHistory(riverHist[1], config.userAgentPlain);
        return data ? json(data) : json({ error: 'unknown gauge' }, 404);
      } catch {
        return json({ error: 'history unavailable' }, 502);
      }
    }

    // ---- radar + zero-CPU HRRR raw slice proxy
    if (path === '/api/radar' && method === 'GET') return json({ box: RAIN_BOX, mode: 'client-hrrr' });

    const radarFile = /^\/api\/radar\/([^/]+)\.png$/.exec(path);
    if (radarFile && method === 'GET') {
      const frame = getRadarFrame(radarFile[1]);
      if (!frame || frame.forecast) return json({ error: 'no such image' }, 404);
      return fetchPastRadarResponse(frame.time, config.userAgentPlain);
    }

    if (path === '/api/hrrr/slice' && method === 'GET') return this.proxyHrrrSlice(url);

    // ---- zero-CPU raw closure stream proxy (for oversized LA LCS JSON)
    const rawClosure = /^\/api\/closures-raw\/([a-z0-9]+)$/.exec(path);
    if (rawClosure && method === 'GET') return this.proxyRawClosure(rawClosure[1], request);

    return json({ error: 'not_found' }, 404);
  }

  private async parsePlaceBody(req: Request): Promise<{ name: string; kind: string; address: string | null; lon: number; lat: number } | null> {
    const parsed = await readJsonLimited(req, MAX_JSON_BODY);
    if (!parsed.ok) return null;
    const b = parsed.data as Record<string, unknown> | null;
    if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
    const allowed = new Set(['name', 'kind', 'address', 'lon', 'lat']);
    if (Object.keys(b).some((k) => !allowed.has(k))) return null;
    if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 60) return null;
    if (typeof b.kind !== 'string' || !PLACE_KINDS.has(b.kind)) return null;
    if (typeof b.lon !== 'number' || typeof b.lat !== 'number' || !Number.isFinite(b.lon) || !Number.isFinite(b.lat)) return null;
    const addr = b.address === undefined || b.address === null ? null : typeof b.address === 'string' && b.address.length <= 200 ? b.address.trim() || null : false;
    if (addr === false) return null;
    return { name: b.name.trim(), kind: b.kind, address: addr, lon: b.lon, lat: b.lat };
  }

  private async proxyCameraImage(id: string): Promise<Response> {
    const cam = CAM_ID_RE.test(id) ? cameraLinks.get(id) : undefined;
    if (!cam) return json({ error: 'unknown camera' }, 404);
    try {
      const res = await withFetchSlot(() =>
        fetch(cam.image, { headers: { 'User-Agent': config.userAgentPlain }, signal: AbortSignal.timeout(20_000), redirect: 'error' }),
      );
      const type = res.headers.get('content-type') ?? '';
      const len = Number(res.headers.get('content-length') ?? 0);
      if (!res.ok || !type.startsWith('image/') || !res.body || len > 4 * 1024 * 1024) {
        await res.body?.cancel().catch(() => {});
        return json({ error: `camera image unavailable (${res.status})` }, 502);
      }
      const headers = new Headers({ 'Content-Type': type, 'Cache-Control': 'no-store' });
      if (len) headers.set('Content-Length', String(len));
      return new Response(res.body, { status: 200, headers });
    } catch {
      return json({ error: 'camera unreachable' }, 502);
    }
  }

  private async proxyCameraVideo(id: string, file: string): Promise<Response> {
    const cam = CAM_ID_RE.test(id) ? cameraLinks.get(id) : undefined;
    if (!cam?.streamBase || !CAM_FILE_RE.test(file)) return json({ error: 'unknown stream' }, 404);
    const ext = file.split('.').at(-1)!;
    const target = new URL(file, cam.streamBase);
    if (target.origin !== cam.streamBase.origin || new URL('./', target).pathname !== cam.streamBase.pathname) {
      return json({ error: 'forbidden' }, 403);
    }
    try {
      const res = await withFetchSlot(() =>
        fetch(target, { headers: { 'User-Agent': config.userAgentPlain }, signal: AbortSignal.timeout(30_000), redirect: 'error' }),
      );
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => {});
        return json({ error: `stream unavailable (${res.status})` }, res.status === 404 ? 404 : 502);
      }
      if (ext === 'm3u8') {
        const len = Number(res.headers.get('content-length') ?? 0);
        if (len > MAX_PLAYLIST_BYTES) return json({ error: 'playlist too large' }, 502);
        const text = await res.text();
        if (text.length > MAX_PLAYLIST_BYTES) return json({ error: 'playlist too large' }, 502);
        const checked = checkPlaylist(text, cam.streamBase);
        if (!checked) return json({ error: 'unexpected playlist' }, 502);
        return new Response(checked, { status: 200, headers: { 'Content-Type': VIDEO_TYPES.m3u8, 'Cache-Control': 'no-store' } });
      }
      const len = Number(res.headers.get('content-length') ?? 0);
      if (len > 32 * 1024 * 1024) return json({ error: 'segment too large' }, 502);
      const headers = new Headers({ 'Content-Type': VIDEO_TYPES[ext], 'Cache-Control': 'no-store' });
      if (len) headers.set('Content-Length', String(len));
      return new Response(res.body, { status: 200, headers });
    } catch {
      return json({ error: 'stream unreachable' }, 502);
    }
  }

  private async proxyHrrrSlice(url: URL): Promise<Response> {
    const run = Number(url.searchParams.get('run'));
    const hour = Number(url.searchParams.get('hour'));
    const field = url.searchParams.get('field') as HrrrField | null;
    if (!field || !(field in HRRR_FIELDS)) return json({ error: 'bad field' }, 400);
    if (!Number.isInteger(run) || run % 3_600_000 !== 0 || Math.abs(Date.now() - run) > 24 * 3_600_000 || !Number.isInteger(hour) || hour < 0 || hour > HRRR_LAST_HOUR) {
      return json({ error: 'bad params' }, 400);
    }
    const gribUrl = hrrrFileUrl(run, hour);
    try {
      const idxRes = await withFetchSlot(() =>
        fetch(`${gribUrl}.idx`, { headers: { 'User-Agent': config.userAgentPlain }, signal: AbortSignal.timeout(15_000), redirect: 'error' }),
      );
      if (!idxRes.ok) return json({ error: `idx HTTP ${idxRes.status}` }, 502);
      const lines = (await idxRes.text()).trim().split('\n').map((l) => l.split(':'));
      const want = HRRR_FIELDS[field];
      const i = lines.findIndex((l) => l[3] === want.name && l[4] === want.level && l[5] === want.when(hour));
      if (i < 0) return json({ error: 'field not found' }, 404);
      const start = Number(lines[i][1]);
      const endRaw = lines[i + 1] ? Number(lines[i + 1][1]) - 1 : null;
      if (!Number.isInteger(start) || start < 0) return json({ error: 'bad index' }, 502);
      if (endRaw !== null && (!Number.isInteger(endRaw) || endRaw < start || endRaw - start > MAX_HRRR_SLICE)) {
        return json({ error: 'slice too large' }, 502);
      }
      const end = endRaw === null ? '' : String(endRaw);
      const sliceRes = await withFetchSlot(() =>
        fetch(gribUrl, {
          headers: { 'User-Agent': config.userAgentPlain, Range: `bytes=${start}-${end}` },
          signal: AbortSignal.timeout(30_000),
          redirect: 'error',
        }),
      );
      const len = Number(sliceRes.headers.get('content-length') ?? 0);
      if (sliceRes.status !== 206 || !sliceRes.body || len > MAX_HRRR_SLICE) {
        await sliceRes.body?.cancel().catch(() => {});
        return json({ error: `slice HTTP ${sliceRes.status}` }, 502);
      }
      return new Response(sliceRes.body, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, max-age=7200, immutable' },
      });
    } catch {
      return json({ error: 'hrrr unreachable' }, 502);
    }
  }

  private async proxyRawClosure(key: string, req: Request): Promise<Response> {
    if (!RAW_CLOSURE_KEYS.includes(key)) return json({ error: 'unknown closure key' }, 404);
    const job = closureJobs().find((j) => j.key === key);
    if (!job) return json({ error: 'unknown closure key' }, 404);
    const headers: Record<string, string> = { 'User-Agent': config.userAgentPlain, Accept: 'application/json' };
    const inm = req.headers.get('If-None-Match');
    if (inm && inm.length <= 256) headers['If-None-Match'] = inm;
    try {
      const res = await withFetchSlot(() => fetch(job.url, { headers, signal: AbortSignal.timeout(60_000), redirect: 'error' }));
      if (res.status === 304) return new Response(null, { status: 304, headers: { 'Cache-Control': 'private, max-age=300' } });
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => {});
        return json({ error: `Caltrans HTTP ${res.status}` }, 502);
      }
      const outHeaders = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, max-age=300' });
      const etag = res.headers.get('etag');
      if (etag) outHeaders.set('ETag', etag);
      return new Response(res.body, { status: 200, headers: outHeaders });
    } catch {
      return json({ error: 'Caltrans unreachable' }, 502);
    }
  }

  private async handleSeed(request: Request, url: URL): Promise<Response> {
    const parsed = await readJsonLimited(request, MAX_SEED_BODY);
    if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
    interface SeedPayload {
      username: string;
      passwordHash: string;
      places?: { id: number; name: string; kind: string; address: string | null; lon: number; lat: number; approx: number; created_at: number }[];
      history?: { metric: string; hour: number; total: number; n: number }[];
      notifySettings?: string | null;
      notifyEvents?: { key: string; rank: number; places: string; lon: number | null; lat: number | null; last_seen: number; held: number; title: string; text: string }[];
      notifyLog?: { at: number; title: string; text: string; urgent: number; test: number }[];
      cache?: { key: string; value: string; updated_at: number }[];
    }
    const body = parsed.data as SeedPayload | null;
    if (!body || typeof body !== 'object' || !/^[A-Za-z0-9._-]{3,64}$/.test(body.username ?? '') || !/^(\$sha256\$[0-9a-f]{64})$/.test(body.passwordHash ?? '')) {
      return json({ error: 'invalid_seed' }, 400);
    }
    const sql = this.ctx.storage.sql;
    const existingUsers = (sql.exec('SELECT COUNT(*) AS n FROM users').toArray()[0] as { n: number }).n;
    if (existingUsers > 0 && url.searchParams.get('reset') !== 'true') {
      return json({ error: 'already_seeded' }, 409);
    }
    if (typeof body.notifySettings === 'string') {
      try {
        if (!isValidNotifySettings(JSON.parse(body.notifySettings))) return json({ error: 'invalid_notify_settings' }, 400);
      } catch {
        return json({ error: 'invalid_notify_settings' }, 400);
      }
    }
    sql.exec('DELETE FROM sessions');
    sql.exec(
      'INSERT INTO users (id, username, password_hash, created_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET username = excluded.username, password_hash = excluded.password_hash',
      body.username,
      body.passwordHash,
      Date.now(),
    );
    let placesCount = 0;
    if (Array.isArray(body.places)) {
      sql.exec('DELETE FROM places');
      for (const p of body.places.slice(0, MAX_PLACES)) {
        if (
          !p || !Number.isInteger(p.id) || typeof p.name !== 'string' || !PLACE_KINDS.has(p.kind) ||
          typeof p.lon !== 'number' || typeof p.lat !== 'number' || !inBBox(p.lon, p.lat, area.bbox)
        ) continue;
        sql.exec(
          'INSERT INTO places (id, name, kind, address, lon, lat, approx, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          p.id, p.name.trim().slice(0, 60), p.kind, typeof p.address === 'string' ? p.address.trim().slice(0, 200) || null : null, p.lon, p.lat, p.approx ? 1 : 0, Number(p.created_at) || Date.now(),
        );
        placesCount++;
      }
    }
    let historyCount = 0;
    if (Array.isArray(body.history)) {
      for (const h of body.history.slice(0, 50_000)) {
        if (!h || typeof h.metric !== 'string' || !Number.isFinite(h.hour) || !Number.isFinite(h.total) || !Number.isFinite(h.n)) continue;
        sql.exec(
          'INSERT OR REPLACE INTO history (metric, hour, total, n) VALUES (?, ?, ?, ?)',
          h.metric.slice(0, 32), h.hour, h.total, h.n,
        );
        historyCount++;
      }
    }
    if (typeof body.notifySettings === 'string') {
      sql.exec('INSERT OR REPLACE INTO notify_settings (id, value) VALUES (1, ?)', body.notifySettings);
    }
    if (Array.isArray(body.notifyEvents)) {
      for (const e of body.notifyEvents.slice(0, 2_000)) {
        if (!e || typeof e.key !== 'string' || !Number.isFinite(e.rank) || typeof e.places !== 'string' || typeof e.title !== 'string' || typeof e.text !== 'string') continue;
        sql.exec(
          'INSERT OR REPLACE INTO notify_events (key, rank, places, lon, lat, last_seen, held, title, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          e.key, e.rank, e.places, e.lon ?? null, e.lat ?? null, Number(e.last_seen) || 0, e.held ? 1 : 0, e.title, e.text,
        );
      }
    }
    if (Array.isArray(body.notifyLog)) {
      sql.exec('DELETE FROM notify_log');
      for (const l of body.notifyLog.slice(0, 200)) {
        if (!l || !Number.isFinite(l.at) || typeof l.title !== 'string' || typeof l.text !== 'string') continue;
        sql.exec('INSERT INTO notify_log (at, title, text, urgent, test) VALUES (?, ?, ?, ?, ?)', l.at, l.title, l.text, l.urgent ? 1 : 0, l.test ? 1 : 0);
      }
    }
    let cacheCount = 0;
    if (Array.isArray(body.cache)) {
      for (const c of body.cache) {
        if (!c || typeof c.key !== 'string' || typeof c.value !== 'string') continue;
        if (!/^tomtom-tiles:\d{4}-\d{2}-\d{2}$/.test(c.key) && c.key !== 'brief-sent') continue;
        sql.exec('INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, ?)', c.key, c.value, Number(c.updated_at) || Date.now());
        cacheCount++;
      }
    }
    return json({ ok: true, placesCount, historyCount, cacheCount });
  }
}
