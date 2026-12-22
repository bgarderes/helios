/**
 * Flights: OpenSky Network /states/all with the area's bounding box.
 * https://openskynetwork.github.io/opensky-api/rest.html
 *
 * Auth is the OAuth2 client-credentials flow (basic auth is no longer
 * accepted). The token lasts 30 minutes and is cached in memory, renewed a
 * minute before it expires or after a 401.
 *
 * Credits: the box is about 20 square degrees, so each call costs 1 credit.
 * One call every 30 s is 2,880 a day, under the 4,000 a free account gets.
 * The remaining balance comes back in X-Rate-Limit-Remaining; when it runs
 * low the poll interval stretches so the rest of the day's credits last.
 * On 429 the source waits X-Rate-Limit-Retry-After-Seconds.
 */
import type { Logger } from '../runtime.ts';
import { getEnv } from '../runtime.ts';
import { area } from '../config.ts';
import { inArea } from '../geo.ts';
import type { FeatureCollection, SourceOptions } from './source.ts';

const TOKEN_URL =
  process.env.OPENSKY_AUTH_URL ||
  'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
const API_URL = process.env.OPENSKY_API_URL || 'https://opensky-network.org/api';

const INTERVAL_MS = 30_000;
/** Keep this many credits back; below it, polls spread out over the rest of the UTC day. */
const RESERVE = 100;
/** Positions older than this (relative to the response time) are dropped. */
const MAX_POSITION_AGE_S = 120;

const M_TO_FT = 3.28084;
const MS_TO_KT = 1.943844;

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

  let token: { value: string; expiresAt: number } | null = null;
  let creditsLeft: number | null = null;
  let waitMs: number | null = null;

  async function getToken(signal: AbortSignal, force = false): Promise<string> {
    if (!force && token && Date.now() < token.expiresAt - 60_000) return token.value;
    const res = await fetch(TOKEN_URL, {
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
    return fetch(`${API_URL}/states/all?${params}`, {
      signal,
      headers: { Authorization: `Bearer ${bearer}`, 'User-Agent': userAgent, Accept: 'application/json' },
    });
  }

  /** Spread the remaining credits over what is left of the UTC day (OpenSky's daily refill). */
  function budgetDelay(): number | null {
    if (creditsLeft === null || creditsLeft > RESERVE * 2) return null;
    const now = new Date();
    const msToMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime();
    const usable = Math.max(1, creditsLeft - RESERVE);
    return creditsLeft <= RESERVE ? msToMidnight + 60_000 : Math.max(INTERVAL_MS, msToMidnight / usable);
  }

  return {
    intervalMs: INTERVAL_MS,
    timeoutMs: 25_000,
    missingKey: () =>
      getClientId() && getClientSecret()
        ? null
        : 'Flights need OPENSKY_CLIENT_ID and OPENSKY_CLIENT_SECRET in .env (free OpenSky API client, see README).',
    nextDelay: () => {
      const w = waitMs;
      waitMs = null;
      return Math.max(w ?? 0, budgetDelay() ?? 0) || null;
    },
    async fetch(signal) {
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
        waitMs = Number.isFinite(retry) && retry > 0 ? retry * 1000 : 3_600_000;
        creditsLeft = 0;
        throw new Error(`OpenSky credits used up; next try in ${Math.round(waitMs / 60_000)} min`);
      }
      if (!res.ok) {
        const body = (await res.text().catch(() => '')).slice(0, 200);
        throw new Error(`HTTP ${res.status} from OpenSky${body ? `: ${body}` : ''}`);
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
    },
  };
}
