import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import type { WebSocket } from 'ws';
import { area, config } from './config.ts';
import { db } from './db.ts';
import {
  SESSION_COOKIE,
  checkCredentials,
  createSession,
  destroySession,
  getSession,
  purgeExpiredSessions,
} from './auth.ts';
import * as limiter from './ratelimit.ts';
import { PolledSource, type LayerMessage } from './sources/source.ts';
import { quakesSource } from './sources/quakes.ts';
import { alertsSource } from './sources/alerts.ts';
import { camerasSource } from './sources/cameras.ts';
import { flightsSource } from './sources/flights.ts';
import { firesSource } from './sources/fires.ts';
import { incidentsSource } from './sources/incidents.ts';
import { closuresSource } from './sources/closures.ts';
import { registerTrafficProxy, trafficSource } from './sources/traffic.ts';
import { busesSource, railSource, trainsSource } from './sources/transit.ts';
import { outagesSource } from './sources/outages.ts';
import { internetSource } from './sources/internet.ts';
import { smokeSource } from './sources/smoke.ts';
import { airSource } from './sources/air.ts';
import { calfireSource } from './sources/calfire.ts';
import { registerWebcamProxy, webcamsSource } from './sources/webcams.ts';
import { registerRiverHistory, riversSource } from './sources/rivers.ts';
import { buoysSource } from './sources/buoys.ts';
import { windSource } from './sources/wind.ts';
import { radarSource, registerRadarImages } from './sources/radar.ts';
import { evacSource } from './sources/evac.ts';
import { perimetersSource } from './sources/perimeters.ts';
import { registerCameraProxy } from './cameras-proxy.ts';
import { registerPlaces } from './places.ts';
import { Notifier } from './notify/index.ts';
import { baselines, pruneHistory, record } from './history.ts';
import { areaClipActive, areaOutline } from './geo.ts';

const app = Fastify({
  logger: { level: config.logLevel },
  trustProxy: config.trustProxy,
  bodyLimit: 16 * 1024,
  // Per-request lines only at LOG_LEVEL=debug; logins, failures and sources still log at info.
  disableRequestLogging: config.logLevel !== 'debug' && config.logLevel !== 'trace',
});

await app.register(cookie);
await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

// ---------------------------------------------------------------- security

app.decorateRequest('session', null);

/** Rejects cross-site requests: the Origin header, when sent, must match Host. */
function sameOrigin(req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients; the session cookie still gates data
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/** Routes that work signed out. Everything else needs a session. '/' sends visitors to the login page itself. */
const PUBLIC_ROUTES = new Set(['/', '/login', '/api/login', '/favicon.svg', '/favicon.ico', '/manifest.webmanifest', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png', '/assets/*']);

app.addHook('onRequest', async (req, reply) => {
  req.session = getSession(req.cookies[SESSION_COOKIE]);
  // Check the route that matched, never the raw URL: the router decodes "/%61pi/places" to "/api/places".
  const route = req.routeOptions.url;
  if (route === undefined || PUBLIC_ROUTES.has(route)) return; // undefined: no such route, a 404

  if ((req.method !== 'GET' || route === '/ws') && !sameOrigin(req)) return reply.code(403).send({ error: 'forbidden' });
  if (!req.session) return reply.code(401).send({ error: 'unauthorized' });
});

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self' blob: https://tiles.openfreemap.org",
  "worker-src 'self' blob:",
  "child-src blob:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

app.addHook('onSend', async (_req, reply, payload) => {
  reply.header('Content-Security-Policy', CSP);
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('Cross-Origin-Opener-Policy', 'same-origin');
  reply.header('Permissions-Policy', 'geolocation=(), camera=(), microphone=()');
  return payload;
});

function cookieOptions(req: FastifyRequest) {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'strict' as const,
    secure: config.cookieSecure || req.protocol === 'https',
    maxAge: Math.floor(config.sessionTtlMs / 1000),
  };
}

// ---------------------------------------------------------------- auth API

/** Logins are checked one at a time, so a burst of parallel guesses cannot get in before the limiter counts them. */
let loginQueue: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const run = loginQueue.then(work);
  loginQueue = run.catch(() => {});
  return run;
}

app.post(
  '/api/login',
  {
    schema: {
      body: {
        type: 'object',
        required: ['username', 'password'],
        additionalProperties: false,
        properties: {
          username: { type: 'string', minLength: 1, maxLength: 64 },
          password: { type: 'string', minLength: 1, maxLength: 256 },
        },
      },
    },
  },
  async (req, reply) => {
    if (!sameOrigin(req)) return reply.code(403).send({ error: 'forbidden' });

    return oneAtATime(async () => {
      const wait = limiter.retryAfterMs(req.ip);
      if (wait > 0) {
        const secs = Math.ceil(wait / 1000);
        reply.header('Retry-After', secs);
        return reply.code(429).send({ error: 'too_many_attempts', retryAfter: secs });
      }

      const { username, password } = req.body as { username: string; password: string };
      const user = await checkCredentials(username.trim(), password);
      if (!user) {
        limiter.recordFailure(req.ip);
        req.log.warn({ ip: req.ip }, 'login failed');
        return reply.code(401).send({ error: 'invalid_credentials' });
      }

      limiter.recordSuccess(req.ip);
      destroySession(req.cookies[SESSION_COOKIE]); // never reuse a pre-login session id
      reply.setCookie(SESSION_COOKIE, createSession(user.id), cookieOptions(req));
      req.log.info({ ip: req.ip, user: user.username }, 'login ok');
      return reply.code(204).send();
    });
  },
);

app.post('/api/logout', async (req, reply) => {
  destroySession(req.cookies[SESSION_COOKIE]);
  closeEndedSessions();
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
  return reply.code(204).send();
});

app.get('/api/session', async (req) => ({
  username: req.session!.username,
  expiresAt: req.session!.expiresAt,
}));

app.get('/api/config', async () => ({ area, outline: areaOutline }));

// ---------------------------------------------------------------- pages

const hasBuild = fs.existsSync(path.join(config.webDir, 'index.html'));

function sendPage(reply: FastifyReply, file: string) {
  if (!hasBuild) {
    return reply
      .code(503)
      .type('text/plain')
      .send('Frontend not built. Run "npm run build", or use "npm run dev" and open http://localhost:5173');
  }
  return reply
    .type('text/html; charset=utf-8')
    .header('Cache-Control', 'no-store')
    .send(fs.readFileSync(path.join(config.webDir, file)));
}

if (hasBuild) {
  await app.register(fastifyStatic, {
    root: path.join(config.webDir, 'assets'),
    prefix: '/assets/',
    index: false,
    immutable: true,
    maxAge: '30d',
  });
}

registerCameraProxy(app, config.userAgentPlain);
registerTrafficProxy(app);
registerWebcamProxy(app, config.userAgentPlain);
registerRiverHistory(app, config.userAgentPlain);
registerRadarImages(app, config.userAgentPlain);
registerPlaces(app);

app.get('/favicon.svg', (_req, reply) => {
  const file = path.join(config.webDir, 'favicon.svg');
  if (!fs.existsSync(file)) return reply.code(404).send();
  return reply.type('image/svg+xml').send(fs.readFileSync(file));
});

app.get('/favicon.ico', (_req, reply) => reply.redirect('/favicon.svg', 301));

app.get('/login', (req, reply) => (req.session ? reply.redirect('/') : sendPage(reply, 'login.html')));
app.get('/', (req, reply) => (req.session ? sendPage(reply, 'index.html') : reply.redirect('/login')));

// ---------------------------------------------------------------- live link

interface Client {
  socket: WebSocket;
  token: string | undefined;
}
const clients = new Set<Client>();

/** Closes live links whose session expired, was signed out, or was dropped by a password reset. */
function closeEndedSessions(): void {
  for (const c of clients) if (!getSession(c.token)) c.socket.close(4401, 'session ended');
}

function broadcastRaw(data: string): void {
  for (const c of clients) if (c.socket.readyState === c.socket.OPEN) c.socket.send(data);
}

function broadcast(message: unknown): void {
  if (clients.size === 0) return;
  broadcastRaw(JSON.stringify(message));
}

/** Every source reports through here: on to the browsers, and a few totals into the history. */
function onLayer(m: LayerMessage, rawJson?: string): void {
  if (clients.size > 0) broadcastRaw(rawJson ?? JSON.stringify(m));
  if (m.data) notifier.changed(m.id);
  // Partial results would look like a quiet hour, so they are left out.
  if (m.status.state !== 'ok' || m.status.note || (m.id !== 'incidents' && m.id !== 'outages')) return;
  const features = (sources.find((s) => s.id === m.id)?.data?.features ?? []) as { properties: { kind: string; customers?: number | null } }[];
  if (m.id === 'incidents') {
    record('incidents', features.length);
    record('collisions', features.filter((f) => f.properties.kind === 'collision').length);
  } else {
    record('powerOut', features.reduce((n, f) => n + (f.properties.kind === 'unplanned' ? (f.properties.customers ?? 0) : 0), 0));
  }
  broadcast({ type: 'baselines', list: baselines() });
}

// ---------------------------------------------------------------- data sources

const sources: PolledSource[] = [
  new PolledSource({ id: 'quakes', ...quakesSource(config.userAgent) }, onLayer, app.log),
  new PolledSource({ id: 'alerts', ...alertsSource(config.userAgent, app.log) }, onLayer, app.log),
  new PolledSource({ id: 'cameras', ...camerasSource(config.userAgentPlain, app.log) }, onLayer, app.log),
  new PolledSource({ id: 'fires', ...firesSource(config.userAgentPlain, app.log) }, onLayer, app.log),
  new PolledSource({ id: 'flights', ...flightsSource(config.userAgentPlain, app.log) }, onLayer, app.log),
  new PolledSource({ id: 'incidents', ...incidentsSource(config.userAgentPlain) }, onLayer, app.log),
  new PolledSource({ id: 'closures', ...closuresSource(config.userAgentPlain, app.log) }, onLayer, app.log),
  new PolledSource({ id: 'traffic', ...trafficSource() }, onLayer, app.log),
  new PolledSource({ id: 'trains', ...trainsSource(config.userAgentPlain) }, onLayer, app.log),
  new PolledSource({ id: 'rail', ...railSource(config.userAgentPlain, app.log) }, onLayer, app.log),
  new PolledSource({ id: 'buses', ...busesSource(config.userAgentPlain, app.log) }, onLayer, app.log),
  new PolledSource({ id: 'outages', ...outagesSource(config.userAgentPlain, app.log) }, onLayer, app.log),
  new PolledSource({ id: 'internet', ...internetSource(config.userAgentPlain, app.log) }, onLayer, app.log),
  new PolledSource({ id: 'smoke', ...smokeSource(config.userAgentPlain) }, onLayer, app.log),
  new PolledSource({ id: 'air', ...airSource(config.userAgentPlain) }, onLayer, app.log),
  new PolledSource({ id: 'calfire', ...calfireSource(config.userAgentPlain) }, onLayer, app.log),
  new PolledSource({ id: 'webcams', ...webcamsSource(config.userAgentPlain, app.log) }, onLayer, app.log),
  new PolledSource({ id: 'rivers', ...riversSource(config.userAgentPlain, app.log) }, onLayer, app.log),
  new PolledSource({ id: 'buoys', ...buoysSource(config.userAgentPlain) }, onLayer, app.log),
  new PolledSource({ id: 'wind', ...windSource(config.userAgentPlain, app.log) }, onLayer, app.log),
  new PolledSource({ id: 'radar', ...radarSource(config.userAgentPlain) }, onLayer, app.log),
  new PolledSource({ id: 'evac', ...evacSource(config.userAgentPlain) }, onLayer, app.log),
  new PolledSource({ id: 'perimeters', ...perimetersSource(config.userAgentPlain) }, onLayer, app.log),
];

const notifier = new Notifier(sources, app.log);
notifier.register(app);

// Poll only while someone is watching; keep going for a minute after the
// last browser leaves so a page reload does not restart everything.
// Feeds that phone alerts rely on keep running, and the morning brief's start shortly before it.
let idleTimer: NodeJS.Timeout | undefined;
let watching = false;
function syncSources() {
  for (const s of sources) {
    if (watching || notifier.needs(s.id)) s.start();
    else s.stop();
  }
}
notifier.onChange = syncSources;
function onClientsChanged() {
  clearTimeout(idleTimer);
  if (clients.size > 0) {
    watching = true;
    syncSources();
  } else {
    idleTimer = setTimeout(() => {
      watching = false;
      syncSources();
    }, 60_000);
  }
}

app.get('/ws', { websocket: true }, (socket, req) => {
  const client: Client = { socket, token: req.cookies[SESSION_COOKIE] };
  clients.add(client);
  socket.send(JSON.stringify({ type: 'hello', serverTime: Date.now(), user: req.session!.username }));
  for (const s of sources) socket.send(s.snapshotJson());
  socket.send(JSON.stringify({ type: 'baselines', list: baselines() }));
  onClientsChanged();
  socket.on('message', () => {
    /* the browser only listens */
  });
  socket.on('close', () => {
    clients.delete(client);
    onClientsChanged();
  });
});

// Heartbeat, and close sockets whose session has ended.
const heartbeat = setInterval(() => {
  closeEndedSessions();
  broadcast({ type: 'heartbeat', serverTime: Date.now() });
}, 15_000);

// The history needs quiet hours too: with no browser open, only these two small feeds are read, twice an hour.
const sampler = setInterval(() => {
  if (clients.size === 0) for (const s of sources) if (s.id === 'incidents' || s.id === 'outages') void s.sample();
}, 30 * 60_000);

const housekeeping = setInterval(() => {
  purgeExpiredSessions();
  pruneHistory();
  limiter.sweep();
}, 10 * 60_000);

// ---------------------------------------------------------------- start

purgeExpiredSessions();
const userCount = (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
if (userCount === 0) app.log.warn('No account exists yet. Create one with: npm run create-user');
if (!config.hasNwsContact) app.log.warn('NWS_CONTACT is not set. api.weather.gov asks for contact info in the User-Agent (see .env.example).');
if (area.clipToCalifornia && !areaClipActive) app.log.warn('config/ca-clip.json missing; using the plain box. Run: npm run build-clip');
if (config.host !== '127.0.0.1' && config.host !== 'localhost' && config.host !== '::1') {
  app.log.warn(`Listening on ${config.host}, not loopback. Do not expose this to the public internet.`);
}

async function shutdown() {
  clearInterval(heartbeat);
  clearInterval(sampler);
  clearInterval(housekeeping);
  notifier.stop();
  for (const s of sources) s.stop();
  await app.close();
  db.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

try {
  await app.listen({ host: config.host, port: config.port });
  syncSources();
} catch (err) {
  if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
    console.error(
      `\nPort ${config.port} on ${config.host} is already in use. Another Helios server is probably still running ` +
        `(check your other terminals and stop it with Ctrl+C), or set PORT in .env.\n`,
    );
    for (const s of sources) s.stop();
    notifier.stop();
    db.close();
    process.exit(1);
  }
  throw err;
}
