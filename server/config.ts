import fs from 'node:fs';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..');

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
export const area: Area = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'config', 'area.json'), 'utf8'),
);

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} must be an integer, got "${raw}"`);
  return n;
}

export const config = {
  host: process.env.HOST || '127.0.0.1',
  port: int('PORT', 8787),
  dataDir: path.resolve(ROOT, process.env.DATA_DIR || 'data'),
  webDir: path.join(ROOT, 'dist', 'web'),
  cookieSecure: process.env.COOKIE_SECURE === 'true',
  trustProxy: process.env.TRUST_PROXY === 'true',
  sessionTtlMs: int('SESSION_TTL_HOURS', 12) * 3_600_000,
  logLevel: process.env.LOG_LEVEL || 'info',
  /** Sent to public APIs. api.weather.gov asks for a way to contact the operator. */
  /** Sent to api.weather.gov and USGS, which ask for contact details. */
  userAgent: `BASINWATCH/0.5 (${process.env.NWS_CONTACT || 'personal non-commercial dashboard'})`,
  /** Sent to every other provider: no contact details. */
  userAgentPlain: 'BASINWATCH/0.5 (personal non-commercial dashboard)',
  hasNwsContact: Boolean(process.env.NWS_CONTACT),
};
