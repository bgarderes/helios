import path from 'node:path';
import areaJson from '../config/area.json' with { type: 'json' };
import { getEnv } from './runtime.ts';

export const ROOT = typeof import.meta.dirname === 'string' ? path.resolve(import.meta.dirname, '..') : '';

export interface BBox {
  south: number;
  north: number;
  west: number;
  east: number;
}

export interface Area {
  name: string;
  bbox: BBox;
  clipToCalifornia: boolean;
}

/** The one place the area of interest is defined: config/area.json */
export const area: Area = areaJson as Area;

function int(name: string, fallback: number): number {
  const raw = getEnv(name);
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} must be an integer, got "${raw}"`);
  return n;
}

export const config = {
  get host() {
    return getEnv('HOST') || '127.0.0.1';
  },
  get port() {
    return int('PORT', 8787);
  },
  get dataDir() {
    return ROOT ? path.resolve(ROOT, getEnv('DATA_DIR') || 'data') : 'data';
  },
  get webDir() {
    return ROOT ? path.join(ROOT, 'dist', 'web') : 'dist/web';
  },
  get cookieSecure() {
    return getEnv('COOKIE_SECURE') === 'true';
  },
  get trustProxy() {
    return getEnv('TRUST_PROXY') === 'true';
  },
  get sessionTtlMs() {
    return int('SESSION_TTL_HOURS', 12) * 3_600_000;
  },
  get logLevel() {
    return getEnv('LOG_LEVEL') || 'info';
  },
  /** Sent to api.weather.gov and USGS, which ask for contact details. */
  get userAgent() {
    return `Helios/0.5 (${getEnv('NWS_CONTACT') || 'personal non-commercial dashboard'})`;
  },
  /** Sent to every other provider: no contact details. */
  userAgentPlain: 'Helios/0.5 (personal non-commercial dashboard)',
  get hasNwsContact() {
    return Boolean(getEnv('NWS_CONTACT'));
  },
};
