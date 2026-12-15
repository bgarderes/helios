/**
 * NOAA Hazard Mapping System (HMS), public files, no key:
 * - smoke plumes drawn by analysts from satellite images, light/medium/heavy
 * - fire points, including the GOES satellites, which look every 5 minutes
 * https://www.ospo.noaa.gov/products/land/hms.html
 *
 * One file per UTC day, rewritten through the day. Smoke is seen from above:
 * a plume overhead does not mean smoke at ground level, or a fire below it.
 * NOAA is ending routine manual checks of the fire points, so they count here
 * as a second satellite's view, not as verified fires.
 */
import { area } from '../config.ts';
import { bboxIntersects, bboxOf, inBBox, simplifyGeom, type PolygonGeom, type Ring } from '../geo.ts';
import type { FeatureCollection, SourceOptions } from './source.ts';

const BASE = process.env.HMS_URL || 'https://satepsanone.nesdis.noaa.gov/pub/FIRE/web/HMS';
const DAY_MS = 86_400_000;

export type Density = 'light' | 'medium' | 'heavy';
export interface Plume {
  geometry: PolygonGeom;
  density: Density;
  start: number;
  end: number;
  satellite: string | null;
}
/** One GOES fire pixel. */
export interface GoesPoint {
  lon: number;
  lat: number;
  time: number;
}

/** "2026348", "1300" (year + day of year, UTC) to ms. */
export function hmsTime(yearDay: string, hhmm: string): number {
  const t = hhmm.padStart(4, '0');
  return Date.UTC(Number(yearDay.slice(0, 4)), 0, Number(yearDay.slice(4)), Number(t.slice(0, 2)), Number(t.slice(2)));
}

export function parseSmoke(kml: string): Plume[] {
  const out: Plume[] = [];
  for (const pm of kml.split('<Placemark').slice(1)) {
    const start = /Start Time:\s*(\d{7})\s+(\d{3,4})/.exec(pm);
    const end = /End Time:\s*(\d{7})\s+(\d{3,4})/.exec(pm);
    const density = /Density:\s*(light|medium|heavy)/i.exec(pm)?.[1].toLowerCase() as Density | undefined;
    if (!start || !end || !density) continue;
    const satellite = /Satellite:\s*([^<\]]+)/.exec(pm)?.[1].trim() || null;
    for (const poly of pm.split('<Polygon').slice(1)) {
      const rings: Ring[] = [...poly.matchAll(/<coordinates>([\s\S]*?)<\/coordinates>/g)].map((m) =>
        m[1].trim().split(/\s+/).map((c) => c.split(',').slice(0, 2).map(Number)),
      );
      if (!rings.length || rings[0].length < 4 || rings.flat(2).some((n) => !Number.isFinite(n))) continue;
      out.push({
        geometry: { type: 'Polygon', coordinates: rings },
        density,
        start: hmsTime(start[1], start[2]),
        end: hmsTime(end[1], end[2]),
        satellite,
      });
    }
  }
  return out;
}

/** GOES rows inside the box (with a margin: GOES pixels are 2 km or more). */
export function parseGoes(text: string): GoesPoint[] {
  const b = area.bbox;
  const box = { south: b.south - 0.05, north: b.north + 0.05, west: b.west - 0.05, east: b.east + 0.05 };
  const out: GoesPoint[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes('GOES')) continue;
    const c = line.split(',');
    const lon = Number(c[0]);
    const lat = Number(c[1]);
    if (!inBBox(lon, lat, box)) continue;
    const time = hmsTime(c[2].trim(), c[3].trim());
    if (Number.isFinite(time)) out.push({ lon, lat, time });
  }
  return out;
}

const files = new Map<string, { etag: string | null; data: unknown[] }>();

/** Loads today's and yesterday's file; unchanged files cost one small request. */
async function lastTwoDays<T>(userAgent: string, signal: AbortSignal, path: (ymd: string) => string, parse: (t: string) => T[]): Promise<T[]> {
  const now = Date.now();
  const days = [now - DAY_MS, now].map((t) => new Date(t).toISOString().slice(0, 10).replaceAll('-', ''));
  const urls = days.map((d) => `${BASE}/${path(d)}`);
  const parts = await Promise.all(
    urls.map(async (url, i) => {
      const prev = files.get(url) as { etag: string | null; data: T[] } | undefined;
      const headers: Record<string, string> = { 'User-Agent': userAgent };
      if (prev?.etag) headers['If-None-Match'] = prev.etag;
      const res = await fetch(url, { signal, headers });
      if (res.status === 304 && prev) return prev.data;
      // Today's file does not exist yet just after midnight UTC.
      if (res.status === 404 && i === 1) return [];
      if (!res.ok) throw new Error(`HTTP ${res.status} from NOAA HMS`);
      const data = parse(await res.text());
      files.set(url, { etag: res.headers.get('etag'), data });
      return data;
    }),
  );
  const keep = new Set(days);
  for (const url of files.keys()) if (![...keep].some((d) => url.includes(d))) files.delete(url);
  return parts.flat();
}

export async function loadPlumes(userAgent: string, signal: AbortSignal): Promise<Plume[]> {
  const all = await lastTwoDays(userAgent, signal, (d) => `Smoke_Polygons/KML/${d.slice(0, 4)}/${d.slice(4, 6)}/hms_smoke${d}.kml`, parseSmoke);
  const since = Date.now() - DAY_MS;
  return all.filter((p) => p.end >= since && bboxIntersects(bboxOf(p.geometry), area.bbox));
}

export async function loadGoes(userAgent: string, signal: AbortSignal): Promise<GoesPoint[]> {
  const all = await lastTwoDays(userAgent, signal, (d) => `Fire_Points/Text/${d.slice(0, 4)}/${d.slice(4, 6)}/hms_fire${d}.txt`, parseGoes);
  const since = Date.now() - DAY_MS;
  return all.filter((p) => p.time >= since);
}

const RANK: Record<Density, number> = { light: 1, medium: 2, heavy: 3 };
export const densityRank = (d: Density) => RANK[d];

export function smokeSource(userAgent: string): Omit<SourceOptions, 'id'> {
  return {
    intervalMs: 15 * 60_000,
    timeoutMs: 45_000,
    async fetch(signal): Promise<FeatureCollection> {
      const plumes = await loadPlumes(userAgent, signal);
      return {
        type: 'FeatureCollection',
        features: plumes.map((p) => {
          const [x, y] = p.geometry.coordinates[0][0];
          const id = `${p.start}-${p.end}-${p.density}-${x.toFixed(3)}-${y.toFixed(3)}`;
          return {
            type: 'Feature',
            id,
            geometry: simplifyGeom(p.geometry, 0.005),
            properties: { id, density: p.density, rank: RANK[p.density], start: p.start, end: p.end, satellite: p.satellite },
          };
        }),
        detail: 'Plumes from the last 24 h. NOAA maps smoke in daylight only.',
      };
    },
  };
}
