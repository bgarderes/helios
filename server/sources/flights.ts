/**
 * Flights: OpenSky Network /states/all with automatic fallback to adsb.lol
 * (ODbL 1.0, optional free API key via ADSB_LOL_API_KEY for dedicated quota)
 * and adsb.fi (personal/non-commercial, 1 req/s).
 *
 * https://openskynetwork.github.io/opensky-api/rest.html
 * https://api.adsb.lol/docs
 * https://opendata.adsb.fi/
 *
 * OpenSky auth is OAuth2 client-credentials (token lasts 30 min, cached in
 * memory). From Cloudflare Workers egress IPs, OpenSky can time out (522) and
 * adsb.fi can return 403, while keyless adsb.lol shares a 500/day IP bucket.
 * Setting ADSB_LOL_API_KEY gives a dedicated 500–1,000/day quota via x-api-key.
 */
import type { Logger } from '../runtime.ts';
import { getEnv } from '../runtime.ts';
import { area } from '../config.ts';
import { inArea } from '../geo.ts';
import type { FeatureCollection, SourceOptions } from './source.ts';

const tokenUrl = () =>
  getEnv('OPENSKY_AUTH_URL') ||
  'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
const apiUrl = () => getEnv('OPENSKY_API_URL') || 'https://opensky-network.org/api';
const adsbLolBase = () => getEnv('ADSB_LOL_URL') || 'https://api.adsb.lol/v2';
const adsbFiBase = () => getEnv('ADSB_FI_URL') || 'https://opendata.adsb.fi/api/v2';

const INTERVAL_MS = 30_000;
const ADSB_LOL_INTERVAL_MS = 60_000;
/** Keep this many credits back; below it, polls spread out over the rest of the UTC day. */
const RESERVE = 100;
/** Positions older than this (relative to the response time) are dropped. */
const MAX_POSITION_AGE_S = 120;
/** Skip failed providers briefly so polls stay fast without stalling on timeouts. */
const COOLDOWN_MS = 15 * 60_000;
const MAX_RETRY_MS = 6 * 3_600_000;

const M_TO_FT = 3.28084;
const MS_TO_KT = 1.943844;

const ADSB_CATEGORY: Record<string, number> = {
  A1: 2, A2: 3, A3: 4, A4: 5, A5: 6, A6: 7, A7: 8,
  B1: 9, B2: 10, B3: 11, B4: 12, B6: 14, B7: 15,
  C1: 16, C2: 17, C3: 18,
};

interface AdsbFiAircraft {
  hex?: string;
  type?: string;
  flight?: string;
  r?: string;
  t?: string;
  desc?: string;
  ownOp?: string;
  alt_baro?: number | 'ground';
  alt_geom?: number;
  gs?: number;
  track?: number;
  baro_rate?: number;
  geom_rate?: number;
  squawk?: string;
  category?: string;
  lat?: number;
  lon?: number;
  seen_pos?: number;
  seen?: number;
}

type StateVector = [
  icao24: string,
  callsign: string | null,
  originCountry: string,
  timePosition: number | null,
  lastContact: number,
  longitude: number | null,
  latitude: number | null,
  baroAltitude: number | null,
  onGround: boolean,
  velocity: number | null,
  trueTrack: number | null,
  verticalRate: number | null,
  sensors: number[] | null,
  geoAltitude: number | null,
  squawk: string | null,
  spi: boolean,
  positionSource: number,
  category?: number,
];

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function flightsSource(userAgent: string, log: Logger): Omit<SourceOptions, 'id'> {
  const getClientId = () => getEnv('OPENSKY_CLIENT_ID')?.trim() ?? '';
  const getClientSecret = () => getEnv('OPENSKY_CLIENT_SECRET')?.trim() ?? '';
  const getAdsbLolKey = () => getEnv('ADSB_LOL_API_KEY')?.trim() ?? '';

  let token: { value: string; expiresAt: number } | null = null;
  let creditsLeft: number | null = null;
  let waitMs: number | null = null;
  let openSkyRetryAt = 0;
  let adsbLolRetryAt = 0;
  let adsbFiRetryAt = 0;

  async function getToken(signal: AbortSignal, force = false): Promise<string> {
    if (!force && token && Date.now() < token.expiresAt - 60_000) return token.value;
    const res = await fetch(tokenUrl(), {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': userAgent },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: getClientId(), client_secret: getClientSecret() }),
    });
    if (!res.ok) {
      token = null;
      const hint = res.status === 400 || res.status === 401 ? ' (check OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET)' : '';
      throw new HttpError(res.status, `OpenSky sign-in failed: HTTP ${res.status}${hint}`);
    }
    const json = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!json.access_token) throw new Error('OpenSky sign-in returned no token');
    token = { value: json.access_token, expiresAt: Date.now() + (json.expires_in ?? 1800) * 1000 };
    log.info({ source: 'flights', expiresInS: json.expires_in ?? 1800 }, 'OpenSky token renewed');
    return token.value;
  }

  async function getStates(signal: AbortSignal, bearer: string): Promise<Response> {
    const { south, north, west, east } = area.bbox;
    const params = new URLSearchParams({
      lamin: String(south),
      lomin: String(west),
      lamax: String(north),
      lomax: String(east),
      extended: '1', // adds the aircraft category
    });
    return fetch(`${apiUrl()}/states/all?${params}`, {
      signal,
      headers: { Authorization: `Bearer ${bearer}`, 'User-Agent': userAgent, Accept: 'application/json' },
    });
  }

  async function fetchOpenSky(signal: AbortSignal): Promise<FeatureCollection> {
    let res = await getStates(signal, await getToken(signal));
    if (res.status === 401) {
      await res.body?.cancel();
      res = await getStates(signal, await getToken(signal, true));
    }

    const remaining = Number(res.headers.get('x-rate-limit-remaining'));
    if (res.headers.has('x-rate-limit-remaining') && Number.isFinite(remaining)) creditsLeft = remaining;

    if (res.status === 429) {
      await res.body?.cancel();
      const retry = Number(res.headers.get('x-rate-limit-retry-after-seconds'));
      const cooldown = Number.isFinite(retry) && retry > 0 ? retry * 1000 : 3_600_000;
      openSkyRetryAt = Date.now() + cooldown;
      creditsLeft = 0;
      throw new HttpError(429, `OpenSky credits used up; next try in ${Math.round(cooldown / 60_000)} min`);
    }
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).slice(0, 200);
      throw new HttpError(res.status, `HTTP ${res.status} from OpenSky${body ? `: ${body}` : ''}`);
    }

    const json = (await res.json()) as { time: number; states: StateVector[] | null };
    const features = [];
    for (const s of json.states ?? []) {
      const [icao24, callsign, country, timePos, lastContact, lon, lat, baro, onGround, vel, track, vrate] = s;
      if (lon === null || lat === null || !inArea(lon, lat)) continue;
      if (timePos !== null && json.time - timePos > MAX_POSITION_AGE_S) continue;
      const altM = s[13] ?? baro; // geometric altitude when available
      features.push({
        type: 'Feature',
        id: icao24,
        geometry: { type: 'Point', coordinates: [Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5] },
        properties: {
          id: icao24,
          source: 'opensky',
          callsign: callsign?.trim() || null,
          country,
          altFt: altM === null ? null : Math.round(altM * M_TO_FT),
          baroFt: baro === null ? null : Math.round(baro * M_TO_FT),
          onGround,
          speedKt: vel === null ? null : Math.round(vel * MS_TO_KT),
          track: track ?? 0,
          hasTrack: track !== null,
          vrateFpm: vrate === null ? null : Math.round((vrate * M_TO_FT * 60) / 10) * 10,
          squawk: s[14],
          posSource: s[16],
          category: s[17] ?? 0,
          seen: (timePos ?? lastContact) * 1000,
        },
      });
    }
    const fc: FeatureCollection = { type: 'FeatureCollection', features };
    if (creditsLeft !== null) {
      fc.detail = `OpenSky credits left today: ${creditsLeft.toLocaleString('en-US')}`;
      if (creditsLeft <= RESERVE * 2) fc.note = `Low on OpenSky credits (${creditsLeft} left): updating less often`;
    }
    return fc;
  }

  function areaQuery(): { lat: string; lon: string; dist: number } {
    const centerLat = (area.bbox.south + area.bbox.north) / 2;
    const centerLon = (area.bbox.west + area.bbox.east) / 2;
    const dLatNm = ((area.bbox.north - area.bbox.south) / 2) * 60;
    const dLonNm = ((area.bbox.east - area.bbox.west) / 2) * Math.cos((centerLat * Math.PI) / 180) * 60;
    return {
      lat: centerLat.toFixed(3),
      lon: centerLon.toFixed(3),
      dist: Math.min(250, Math.ceil(Math.hypot(dLatNm, dLonNm) + 5)),
    };
  }

  function parseReadsbAircraft(
    aircraft: AdsbFiAircraft[],
    rawNow: number | undefined,
    source: 'adsb.lol' | 'adsb.fi',
    detail: string,
  ): FeatureCollection {
    // adsb.lol returns epoch ms; adsb.fi returns epoch seconds.
    const nowMs = typeof rawNow === 'number' && Number.isFinite(rawNow) ? (rawNow > 1e12 ? rawNow : rawNow * 1000) : Date.now();
    const features = [];
    for (const a of aircraft) {
      const icao = a.hex?.trim().toLowerCase();
      if (!icao || typeof a.lon !== 'number' || typeof a.lat !== 'number' || !inArea(a.lon, a.lat)) continue;
      const ageS = Math.max(0, Number(a.seen_pos ?? a.seen ?? 0));
      if (!Number.isFinite(ageS) || ageS > MAX_POSITION_AGE_S) continue;
      const onGround = a.alt_baro === 'ground';
      const baroFt = typeof a.alt_baro === 'number' && Number.isFinite(a.alt_baro) ? Math.round(a.alt_baro) : null;
      const altFt = onGround ? null : typeof a.alt_geom === 'number' && Number.isFinite(a.alt_geom) ? Math.round(a.alt_geom) : baroFt;
      const vr = typeof a.baro_rate === 'number' ? a.baro_rate : typeof a.geom_rate === 'number' ? a.geom_rate : null;
      const posSource = a.type === 'mlat' ? 2 : a.type?.startsWith('tisb') ? 1 : 0;
      features.push({
        type: 'Feature',
        id: icao,
        geometry: { type: 'Point', coordinates: [Math.round(a.lon * 1e5) / 1e5, Math.round(a.lat * 1e5) / 1e5] },
        properties: {
          id: icao,
          source,
          callsign: a.flight?.trim() || null,
          country: null,
          registration: a.r?.trim() || null,
          operator: a.ownOp?.trim() || null,
          typeDesc: a.desc?.trim() || a.t?.trim() || null,
          altFt,
          baroFt,
          onGround,
          speedKt: typeof a.gs === 'number' && Number.isFinite(a.gs) ? Math.round(a.gs) : null,
          track: typeof a.track === 'number' && Number.isFinite(a.track) ? a.track : 0,
          hasTrack: typeof a.track === 'number' && Number.isFinite(a.track),
          vrateFpm: vr === null || !Number.isFinite(vr) ? null : Math.round(vr / 10) * 10,
          squawk: a.squawk?.trim() || null,
          posSource,
          category: (a.category && ADSB_CATEGORY[a.category]) || 0,
          seen: Math.round(nowMs - ageS * 1000),
        },
      });
    }
    return { type: 'FeatureCollection', features, detail };
  }

  async function fetchAdsbLol(signal: AbortSignal): Promise<FeatureCollection> {
    const { lat, lon, dist } = areaQuery();
    const key = getAdsbLolKey();
    const headers: Record<string, string> = { 'User-Agent': userAgent, Accept: 'application/json' };
    if (key) headers['x-api-key'] = key;
    const res = await fetch(`${adsbLolBase()}/lat/${lat}/lon/${lon}/dist/${dist}`, {
      signal,
      redirect: 'error',
      headers,
    });
    if (res.status === 429) {
      await res.body?.cancel().catch(() => {});
      const retryS = Number(res.headers.get('retry-after'));
      const wait = Number.isFinite(retryS) && retryS > 0 ? Math.min(MAX_RETRY_MS, retryS * 1000) : COOLDOWN_MS;
      adsbLolRetryAt = Date.now() + wait;
      throw new HttpError(429, key ? 'adsb.lol API key quota exhausted' : 'adsb.lol shared IP quota exhausted (HTTP 429)');
    }
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).slice(0, 120);
      throw new HttpError(res.status, `HTTP ${res.status} from adsb.lol${body ? `: ${body}` : ''}`);
    }
    const json = (await res.json()) as { now?: number; ac?: AdsbFiAircraft[] };
    waitMs = ADSB_LOL_INTERVAL_MS;
    return parseReadsbAircraft(
      json.ac ?? [],
      json.now,
      'adsb.lol',
      key ? 'Live positions via adsb.lol (every 60 s)' : 'Live positions via adsb.lol (shared quota, every 60 s)',
    );
  }

  async function fetchAdsbFi(signal: AbortSignal): Promise<FeatureCollection> {
    const { lat, lon, dist } = areaQuery();
    const res = await fetch(`${adsbFiBase()}/lat/${lat}/lon/${lon}/dist/${dist}`, {
      signal,
      redirect: 'error',
      headers: { 'User-Agent': userAgent, Accept: 'application/json' },
    });
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).slice(0, 120);
      throw new HttpError(res.status, `HTTP ${res.status} from adsb.fi${body ? `: ${body}` : ''}`);
    }
    const json = (await res.json()) as { now?: number; aircraft?: AdsbFiAircraft[] };
    return parseReadsbAircraft(json.aircraft ?? [], json.now, 'adsb.fi', 'Live positions via adsb.fi');
  }

  /** Spread the remaining credits over what is left of the UTC day (OpenSky's daily refill). */
  function budgetDelay(): number | null {
    if (Date.now() < openSkyRetryAt) return null;
    if (creditsLeft === null || creditsLeft > RESERVE * 2) return null;
    const now = new Date();
    const msToMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime();
    const usable = Math.max(1, creditsLeft - RESERVE);
    return creditsLeft <= RESERVE ? msToMidnight + 60_000 : Math.max(INTERVAL_MS, msToMidnight / usable);
  }

  return {
    intervalMs: INTERVAL_MS,
    timeoutMs: 25_000,
    nextDelay: () => {
      const w = waitMs;
      waitMs = null;
      return Math.max(w ?? 0, budgetDelay() ?? 0) || null;
    },
    async fetch(signal) {
      const errors: string[] = [];
      const now = Date.now();
      const hasOpenSky = Boolean(getClientId() && getClientSecret());

      if (hasOpenSky && now >= openSkyRetryAt) {
        try {
          return await fetchOpenSky(signal);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(msg);
          if (!(err instanceof HttpError && err.status === 429)) openSkyRetryAt = Date.now() + COOLDOWN_MS;
          log.warn({ source: 'flights', err: msg }, 'OpenSky unavailable; trying fallback');
        }
      }

      if (Date.now() >= adsbLolRetryAt) {
        try {
          return await fetchAdsbLol(signal);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(msg);
          if (!(err instanceof HttpError && err.status === 429)) adsbLolRetryAt = Date.now() + COOLDOWN_MS;
          log.warn({ source: 'flights', err: msg }, 'adsb.lol unavailable; trying fallback');
        }
      }

      if (Date.now() >= adsbFiRetryAt) {
        try {
          return await fetchAdsbFi(signal);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(msg);
          adsbFiRetryAt = Date.now() + COOLDOWN_MS;
          log.warn({ source: 'flights', err: msg }, 'adsb.fi unavailable');
        }
      }

      const hint = getAdsbLolKey()
        ? 'All flight feeds are currently unavailable or rate-limited.'
        : 'Add a free ADSB_LOL_API_KEY secret from https://www.adsb.lol/mmb to bypass shared Cloudflare IP limits.';
      throw new Error(errors.length ? `${errors[0]} — ${hint}` : hint);
    },
  };
}
