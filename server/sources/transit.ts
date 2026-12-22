/**
 * Buses, Metro rail and trains.
 *
 * - LA Metro bus and rail: Metro's public WebSocket (no key), a pass-through
 *   of Swiftly. https://lacmta.github.io/metro-api-v2/docs/websockets
 *   It streams every vehicle every few seconds (~700 KB per bus cycle), so the
 *   server connects, keeps the first full cycle and disconnects.
 *   Line names, colors and directions come from Metro's route_overview, cached a day.
 * - Amtrak: Amtraker v3 (no key, unofficial mirror of Amtrak's train map).
 *   https://github.com/piemadd/amtrak  ~1.2 MB nationwide, fetched every 2 min.
 * - Metrolink (METROLINK_API_KEY) and San Diego MTS (MTS_API_KEY): GTFS-RT
 *   vehicle positions (protobuf). Optional: without a key they are skipped and
 *   the row says so.
 */
import { getEnv, isWorkerRuntime, withFetchSlot, type Logger } from '../runtime.ts';
import { inArea } from '../geo.ts';
import { decodeVehiclePositions, type RtVehicle } from './gtfsrt.ts';
import { fetchJson, type FeatureCollection, type SourceOptions } from './source.ts';

const METRO_API = () => getEnv('METRO_API_URL') || 'https://api.metro.net';
const METRO_WS = () => METRO_API().replace(/^http/, 'ws');
const AMTRAKER_URL = () => getEnv('AMTRAKER_URL') || 'https://api-v3.amtraker.com/v3/trains';
const METROLINK_URL = () => getEnv('METROLINK_URL') || 'https://metrolink-gtfsrt.gbsdigital.us/feed/gtfsrt-vehicles';
const MTS_URL = () => getEnv('MTS_URL') || 'https://realtime.sdmts.com/api/api/gtfs_realtime/vehicle-positions-for-agency/MTS.pb';
const metrolinkKey = () => getEnv('METROLINK_API_KEY') || '';
const mtsKey = () => getEnv('MTS_API_KEY') || '';

/** Positions older than this are dropped (vehicle off duty or lost signal). */
const STALE_S = 10 * 60;
const MPS_TO_MPH = 2.23694;

const round = (n: number) => Math.round(n * 1e5) / 1e5;
const point = (lon: number, lat: number) => ({ type: 'Point', coordinates: [round(lon), round(lat)] });
const mph = (mps: number | null | undefined) => (typeof mps === 'number' && mps >= 0 ? Math.round(mps * MPS_TO_MPH) : null);
const fresh = (ts: number | null) => !ts || Date.now() / 1000 - ts < STALE_S;

// ---------------------------------------------------------------- LA Metro

interface MetroRoute {
  route_code: string;
  line_id: number;
  route_color: string | null;
  route_long_name?: string | null;
  long_name?: string | null;
  description?: string | null;
  description_0?: string | null;
  description_1?: string | null;
  travel_direction_0?: string | null;
  travel_direction_1?: string | null;
}

interface MetroMsg {
  id: string;
  route_code?: string;
  vehicle?: {
    trip?: { routeId?: string; directionId?: number };
    position?: { latitude?: number; longitude?: number; bearing?: number; speed?: number };
    timestamp?: string;
    vehicle?: { label?: string };
  };
}

type Agency = 'LACMTA' | 'LACMTA_Rail';

/** Route info by key (bus: route_code, rail: line_id), refreshed daily. */
const routes: Record<Agency, { at: number; byKey: Map<string, MetroRoute> }> = {
  LACMTA: { at: 0, byKey: new Map() },
  LACMTA_Rail: { at: 0, byKey: new Map() },
};

async function metroRoutes(agency: Agency, userAgent: string, log: Logger) {
  const r = routes[agency];
  if (Date.now() - r.at < 24 * 3_600_000 && r.byKey.size) return r.byKey;
  try {
    const list = await fetchJson<MetroRoute[]>(`${METRO_API()}/${agency}/route_overview`, {
      signal: AbortSignal.timeout(20_000),
      headers: { 'User-Agent': userAgent, Accept: 'application/json' },
    });
    r.byKey = new Map(list.map((x) => [agency === 'LACMTA_Rail' ? String(x.line_id) : String(x.route_code), x]));
    r.at = Date.now();
  } catch (err) {
    // Names are a nicety: vehicles still show without them. Retry in 10 min.
    r.at = Date.now() - 24 * 3_600_000 + 10 * 60_000;
    log.warn({ source: 'transit', agency, err: String((err as Error)?.message ?? err) }, 'route list failed');
  }
  return r.byKey;
}

/**
 * Connect, collect one full cycle of vehicle messages, disconnect. Uses
 * `fetch(..., { headers: { Upgrade: 'websocket' } })` on Cloudflare Workers
 * and standard `WebSocket` on Node.js.
 */
async function metroSnapshot(agency: Agency, signal: AbortSignal, quietMs = 800): Promise<Map<string, MetroMsg>> {
  let ws: WebSocket;
  if (isWorkerRuntime()) {
    const res = await withFetchSlot(() =>
      fetch(`${METRO_API()}/ws/${agency}/vehicle_positions`, {
        headers: { Upgrade: 'websocket' },
        signal,
      }),
    );
    const sock = (res as Response & { webSocket?: (WebSocket & { accept(): void }) | null }).webSocket;
    if (!sock) throw new Error(`Metro WebSocket upgrade failed (HTTP ${res.status})`);
    sock.accept();
    ws = sock;
  } else {
    ws = new WebSocket(`${METRO_WS()}/ws/${agency}/vehicle_positions`);
  }
  return new Promise((resolve, reject) => {
    const out = new Map<string, MetroMsg>();
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(quiet);
      clearTimeout(limit);
      signal.removeEventListener('abort', onAbort);
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      if (err && out.size === 0) reject(err);
      else resolve(out);
    };
    const onAbort = () => finish(new Error('timed out'));
    const limit = setTimeout(() => finish(new Error('no vehicles received from Metro')), 25_000);
    signal.addEventListener('abort', onAbort);
    const onMsg = (e: MessageEvent) => {
      try {
        const m = JSON.parse(String(e.data)) as MetroMsg;
        if (m?.id) out.set(m.id, m);
      } catch {
        return;
      }
      clearTimeout(quiet);
      quiet = setTimeout(() => finish(), quietMs);
    };
    if (isWorkerRuntime()) {
      ws.addEventListener('message', onMsg);
      ws.addEventListener('error', () => finish(new Error('Metro WebSocket error')));
      ws.addEventListener('close', (e) => finish(new Error(`Metro WebSocket closed (${(e as CloseEvent).code})`)));
    } else {
      ws.onmessage = onMsg;
      ws.onerror = () => finish(new Error('Metro WebSocket error'));
      ws.onclose = (e) => finish(new Error(`Metro WebSocket closed (${e.code})`));
    }
  });
}

function metroFeatures(agency: Agency, msgs: Map<string, MetroMsg>, byKey: Map<string, MetroRoute>, rail: boolean): unknown[] {
  const out: unknown[] = [];
  for (const m of msgs.values()) {
    const v = m.vehicle;
    const lat = v?.position?.latitude;
    const lon = v?.position?.longitude;
    if (typeof lat !== 'number' || typeof lon !== 'number' || !inArea(lon, lat)) continue;
    const ts = Number(v?.timestamp) || null;
    if (!fresh(ts)) continue;
    const code = m.route_code ?? v?.trip?.routeId?.split('-')[0] ?? '';
    const r = byKey.get(code);
    const dir = v?.trip?.directionId;
    const toward = dir === 0 ? r?.description_0 : dir === 1 ? r?.description_1 : null;
    const id = `${agency}-${m.id}`;
    out.push({
      type: 'Feature',
      id,
      geometry: point(lon, lat),
      properties: {
        id,
        agency: 'LA Metro',
        mode: rail ? 'rail' : 'bus',
        // Metro sends many trains (and some buses) with no trip: the line is not known.
        line: !code ? (rail ? 'Metro Rail train' : 'Metro bus') : rail ? (r?.long_name ?? `Line ${code}`) : `Line ${code}`,
        noLine: !code,
        lineCode: code,
        name: rail ? null : (r?.description ?? r?.route_long_name ?? null),
        color: r?.route_color ? `#${r.route_color}` : null,
        rapid: !rail && /^7\d\d$/.test(code),
        heading: dir === 0 ? (r?.travel_direction_0 ?? null) : dir === 1 ? (r?.travel_direction_1 ?? null) : null,
        toward: toward ?? null,
        vehicle: v?.vehicle?.label ?? m.id,
        bearing: typeof v?.position?.bearing === 'number' ? Math.round(v.position.bearing) : null,
        mph: mph(v?.position?.speed),
        time: ts ? ts * 1000 : null,
      },
    });
  }
  return out;
}

// ---------------------------------------------------------------- GTFS-RT (Metrolink, MTS)

async function gtfsRt(url: string, init: RequestInit & { signal: AbortSignal }): Promise<RtVehicle[]> {
  const res = await withFetchSlot(() => fetch(url, init));
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 120);
    throw new Error(`HTTP ${res.status}${body ? `: ${body}` : ''}`);
  }
  return decodeVehiclePositions(new Uint8Array(await res.arrayBuffer())).vehicles;
}

/** MTS feeds buses and trolleys together: one fetch, shared by both layers for 25 s. */
let mtsCache: { at: number; p: Promise<RtVehicle[]> } | null = null;
function mtsVehicles(userAgent: string): Promise<RtVehicle[]> {
  if (mtsCache && Date.now() - mtsCache.at < 25_000) return mtsCache.p;
  const p = gtfsRt(`${MTS_URL()}?key=${encodeURIComponent(mtsKey())}`, {
    signal: AbortSignal.timeout(20_000),
    headers: { 'User-Agent': userAgent },
  });
  mtsCache = { at: Date.now(), p };
  p.catch(() => (mtsCache = null));
  return p;
}

/** MTS Trolley lines (route ids); everything else in the MTS feed is a bus. */
const MTS_TROLLEY: Record<string, [string, string]> = {
  '510': ['Blue Line', '#0072BC'],
  '520': ['Orange Line', '#F7941D'],
  '530': ['Green Line', '#3BB54A'],
  '535': ['Copper Line', '#B87333'],
};

function mtsFeatures(list: RtVehicle[], rail: boolean): unknown[] {
  const out: unknown[] = [];
  for (const v of list) {
    const route = v.routeId ?? '';
    const trolley = MTS_TROLLEY[route];
    if (Boolean(trolley) !== rail || !inArea(v.lon, v.lat) || !fresh(v.timestamp)) continue;
    const id = `MTS-${v.vehicleId ?? v.entityId}`;
    out.push({
      type: 'Feature',
      id,
      geometry: point(v.lon, v.lat),
      properties: {
        id,
        agency: 'San Diego MTS',
        mode: rail ? 'rail' : 'bus',
        line: trolley ? trolley[0] : `Route ${route}`,
        lineCode: route,
        name: null,
        color: trolley ? trolley[1] : null,
        rapid: false,
        heading: null,
        toward: null,
        vehicle: v.label ?? v.vehicleId ?? v.entityId,
        bearing: v.bearing === null ? null : Math.round(v.bearing),
        mph: mph(v.speed),
        time: v.timestamp ? v.timestamp * 1000 : null,
      },
    });
  }
  return out;
}

// ---------------------------------------------------------------- sources

function joinNotes(notes: string[]): string | undefined {
  return notes.length ? notes.join(' · ') : undefined;
}

function vehicleSource(rail: boolean, userAgent: string, log: Logger): Omit<SourceOptions, 'id'> {
  const agency: Agency = rail ? 'LACMTA_Rail' : 'LACMTA';
  let lastMetro: unknown[] = [];
  let lastMts: unknown[] = [];
  return {
    intervalMs: rail ? 20_000 : 45_000,
    timeoutMs: 40_000,
    async fetch(signal): Promise<FeatureCollection> {
      const notes: string[] = [];
      const hasMts = mtsKey() !== '';
      const [metro, mts] = await Promise.allSettled([
        (async () => {
          const byKey = await metroRoutes(agency, userAgent, log);
          return metroFeatures(agency, await metroSnapshot(agency, signal), byKey, rail);
        })(),
        hasMts ? mtsVehicles(userAgent).then((l) => mtsFeatures(l, rail)) : Promise.resolve(null),
      ]);
      if (metro.status === 'fulfilled') lastMetro = metro.value;
      else notes.push(`LA Metro: ${(metro.reason as Error)?.message ?? metro.reason}`);
      if (mts.status === 'fulfilled') lastMts = mts.value ?? [];
      else notes.push(`MTS: ${(mts.reason as Error)?.message ?? mts.reason}`);
      if (metro.status === 'rejected' && (!hasMts || mts.status === 'rejected')) {
        throw metro.reason instanceof Error ? metro.reason : new Error(String(metro.reason));
      }
      const fc: FeatureCollection = { type: 'FeatureCollection', features: [...lastMetro, ...lastMts] };
      const note = joinNotes(notes);
      if (note) fc.note = note;
      fc.detail = hasMts ? 'LA Metro + San Diego MTS' : 'LA Metro only · San Diego MTS needs MTS_API_KEY (see README)';
      return fc;
    },
  };
}

export function busesSource(userAgent: string, log: Logger) {
  return vehicleSource(false, userAgent, log);
}

export function railSource(userAgent: string, log: Logger) {
  return vehicleSource(true, userAgent, log);
}

// ---------------------------------------------------------------- trains

interface AmtrakStation {
  name: string;
  code: string;
  schArr: string | null;
  arr: string | null;
  schDep: string | null;
  dep: string | null;
  status: string;
}
interface AmtrakTrain {
  routeName: string;
  trainNum: string;
  trainID: string;
  lat: number;
  lon: number;
  heading: string;
  velocity: number;
  trainState: string;
  origName: string;
  destName: string;
  lastValTS: string;
  provider: string;
  stations: AmtrakStation[];
}

function amtrakFeatures(json: Record<string, AmtrakTrain[]>): unknown[] {
  const out: unknown[] = [];
  for (const t of Object.values(json).flat()) {
    if (!t || t.trainState !== 'Active' || !inArea(t.lon, t.lat)) continue;
    const next = t.stations?.find((s) => s.status === 'Enroute');
    let delayMin: number | null = null;
    if (next?.arr && next.schArr) delayMin = Math.round((Date.parse(next.arr) - Date.parse(next.schArr)) / 60_000);
    const id = `amtrak-${t.trainID}`;
    out.push({
      type: 'Feature',
      id,
      geometry: point(t.lon, t.lat),
      properties: {
        id,
        operator: t.provider || 'Amtrak',
        route: t.routeName,
        number: t.trainNum,
        from: t.origName,
        to: t.destName,
        heading: t.heading || null,
        mph: Number.isFinite(t.velocity) ? Math.round(t.velocity) : null,
        nextStop: next?.name ?? null,
        nextEta: next?.arr ? Date.parse(next.arr) : null,
        delayMin,
        time: Date.parse(t.lastValTS) || null,
      },
    });
  }
  return out;
}

/** Metrolink route ids are line names; colors approximate Metrolink's line colors. */
function metrolinkLine(routeId: string | null): [string, string] {
  const r = (routeId ?? '').toUpperCase();
  if (r.includes('AV') || r.includes('ANTELOPE')) return ['Antelope Valley Line', '#1f9d55'];
  if (r.includes('IEOC') || r.includes('INLAND')) return ['Inland Empire–Orange County Line', '#d6337a'];
  if (r.includes('OC') || r.includes('ORANGE')) return ['Orange County Line', '#f26522'];
  if (r.includes('RIV')) return ['Riverside Line', '#7b3f98'];
  if (r.includes('SB') || r.includes('BERNARDINO')) return ['San Bernardino Line', '#a6192e'];
  if (r.includes('VC') || r.includes('VENTURA')) return ['Ventura County Line', '#e8a317'];
  if (r.includes('91') || r.includes('PERRIS')) return ['91/Perris Valley Line', '#0072ce'];
  if (r.includes('ARROW')) return ['Arrow', '#7fc241'];
  return [routeId ? `${routeId}` : 'Metrolink', '#2fb6c9'];
}

function metrolinkFeatures(list: RtVehicle[]): unknown[] {
  const out: unknown[] = [];
  for (const v of list) {
    if (!inArea(v.lon, v.lat) || !fresh(v.timestamp)) continue;
    const [line, color] = metrolinkLine(v.routeId);
    const id = `metrolink-${v.vehicleId ?? v.entityId}`;
    out.push({
      type: 'Feature',
      id,
      geometry: point(v.lon, v.lat),
      properties: {
        id,
        operator: 'Metrolink',
        route: line,
        lineColor: color,
        number: v.label ?? v.tripId ?? '',
        from: null,
        to: null,
        heading: null,
        mph: mph(v.speed),
        nextStop: null,
        nextEta: null,
        delayMin: null,
        time: v.timestamp ? v.timestamp * 1000 : null,
      },
    });
  }
  return out;
}

export function trainsSource(userAgent: string): Omit<SourceOptions, 'id'> {
  let amtrak: { at: number; features: unknown[] } = { at: 0, features: [] };
  let metrolink: unknown[] = [];
  return {
    intervalMs: 30_000,
    timeoutMs: 40_000,
    async fetch(signal): Promise<FeatureCollection> {
      const notes: string[] = [];
      // Amtraker is ~1.2 MB for the whole country: every 2 minutes is plenty for long-distance trains.
      const amtrakDue = Date.now() - amtrak.at > 110_000;
      const mlKey = metrolinkKey();
      const [a, m] = await Promise.allSettled([
        amtrakDue
          ? fetchJson<Record<string, AmtrakTrain[]>>(AMTRAKER_URL(), {
              signal,
              headers: { 'User-Agent': userAgent, Accept: 'application/json' },
            }).then(amtrakFeatures)
          : Promise.resolve(null),
        mlKey
          ? gtfsRt(METROLINK_URL(), { signal, headers: { 'X-Api-Key': mlKey, 'User-Agent': userAgent } }).then(metrolinkFeatures)
          : Promise.resolve(null),
      ]);
      if (a.status === 'fulfilled') {
        if (a.value) amtrak = { at: Date.now(), features: a.value };
      } else notes.push(`Amtrak: ${(a.reason as Error)?.message ?? a.reason}`);
      if (m.status === 'fulfilled') {
        if (m.value) metrolink = m.value;
      } else notes.push(`Metrolink: ${(m.reason as Error)?.message ?? m.reason}`);
      if (a.status === 'rejected' && amtrak.at === 0 && (!mlKey || m.status === 'rejected')) {
        throw a.reason instanceof Error ? a.reason : new Error(String(a.reason));
      }
      const fc: FeatureCollection = { type: 'FeatureCollection', features: [...amtrak.features, ...metrolink] };
      const note = joinNotes(notes);
      if (note) fc.note = note;
      fc.detail = mlKey ? 'Amtrak + Metrolink' : 'Amtrak only · Metrolink needs METROLINK_API_KEY (see README)';
      return fc;
    },
  };
}
