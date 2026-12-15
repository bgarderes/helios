/**
 * Official California fire incidents: the list behind fire.ca.gov/incidents,
 * public, no key. It has CAL FIRE's own fires and large ones run by others.
 * Fires under about 10 acres are usually not listed, and one is often added
 * well after it started, so "not listed" never means "no fire".
 *
 * Positions are where the fire started, not its edge.
 */
import { inArea } from '../geo.ts';
import { fetchJson, type FeatureCollection, type SourceOptions } from './source.ts';

const URL_BASE = process.env.CALFIRE_URL || 'https://incidents.fire.ca.gov/umbraco/api/IncidentApi/List';
const LINK_HOSTS = ['www.fire.ca.gov', 'incidents.fire.ca.gov'];

interface Raw {
  Name: string;
  Updated: string | null;
  Started: string | null;
  AdminUnit: string | null;
  County: string | null;
  Location: string | null;
  AcresBurned: number | null;
  PercentContained: number | null;
  Longitude: number;
  Latitude: number;
  Type: string | null;
  UniqueId: string;
  Url: string | null;
  ExtinguishedDate: string | null;
  IsActive: boolean;
}

export interface Incident {
  id: string;
  name: string;
  lon: number;
  lat: number;
  started: number;
  updated: number | null;
  /** When it was declared out; null while active. */
  ended: number | null;
  active: boolean;
  acres: number | null;
  contained: number | null;
  county: string | null;
  location: string | null;
  unit: string | null;
  url: string | null;
}

const time = (s: string | null | undefined) => {
  const t = s ? Date.parse(s) : NaN;
  return Number.isFinite(t) ? t : null;
};
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function link(s: string | null): string | null {
  try {
    const u = new URL(s ?? '');
    return u.protocol === 'https:' && LINK_HOSTS.includes(u.hostname) ? u.href : null;
  } catch {
    return null;
  }
}

export function parseIncidents(rows: Raw[]): Incident[] {
  if (!Array.isArray(rows)) throw new Error('unexpected format from CAL FIRE');
  const out: Incident[] = [];
  for (const r of rows) {
    const started = time(r.Started);
    if (started === null || !/fire/i.test(r.Type ?? 'fire')) continue; // floods and quakes are listed too
    if (!Number.isFinite(r.Latitude) || !Number.isFinite(r.Longitude) || !inArea(r.Longitude, r.Latitude)) continue;
    out.push({
      id: r.UniqueId,
      name: r.Name?.trim() || 'Unnamed fire',
      lon: r.Longitude,
      lat: r.Latitude,
      started,
      updated: time(r.Updated),
      ended: r.IsActive ? null : (time(r.ExtinguishedDate) ?? time(r.Updated)),
      active: r.IsActive === true,
      acres: num(r.AcresBurned),
      contained: num(r.PercentContained),
      county: r.County || null,
      location: r.Location?.trim() || null,
      unit: r.AdminUnit?.replaceAll(';', ', ') || null,
      url: link(r.Url),
    });
  }
  return out;
}

const DAY_MS = 24 * 3_600_000;
const ACTIVE_MS = 4 * 60_000;
/** The year's closed fires: a large file that only matters for fires that just ended. */
const CLOSED_MS = 3_600_000;
const cache = new Map<boolean, { at: number; list: Incident[] }>();

async function loadList(closed: boolean, userAgent: string, signal: AbortSignal): Promise<Incident[]> {
  const hit = cache.get(closed);
  if (hit && Date.now() - hit.at < (closed ? CLOSED_MS : ACTIVE_MS)) return hit.list;
  const rows = await fetchJson<Raw[]>(`${URL_BASE}?inactive=${closed}`, { signal, headers: { 'User-Agent': userAgent, Accept: 'application/json' } });
  const list = parseIncidents(rows);
  cache.set(closed, { at: Date.now(), list });
  return list;
}

/** Active fires, plus those that ended in the last 24 h (satellite detections stay on the map that long). */
export async function loadIncidents(userAgent: string, signal: AbortSignal): Promise<Incident[]> {
  const [active, closed] = await Promise.all([
    loadList(false, userAgent, signal),
    loadList(true, userAgent, signal).catch(() => cache.get(true)?.list ?? []),
  ]);
  const byId = new Map<string, Incident>();
  for (const i of closed) if (i.active || Date.now() - (i.ended ?? 0) < DAY_MS) byId.set(i.id, i);
  for (const i of active) byId.set(i.id, i);
  return [...byId.values()];
}

export function calfireSource(userAgent: string): Omit<SourceOptions, 'id'> {
  return {
    intervalMs: 5 * 60_000,
    async fetch(signal): Promise<FeatureCollection> {
      const list = await loadIncidents(userAgent, signal);
      const active = list.filter((i) => i.active).length;
      return {
        type: 'FeatureCollection',
        features: list.map(({ lon, lat, ...p }) => ({ type: 'Feature', id: p.id, geometry: { type: 'Point', coordinates: [lon, lat] }, properties: p })),
        count: active,
        detail: active
          ? `${active} active, ${list.length - active} ended in the last 24 h`
          : 'No active incident listed in the area. Fires under about 10 acres are usually not listed.',
      };
    },
  };
}
