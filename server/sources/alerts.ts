/**
 * Weather alerts: NWS API, active alerts for California.
 * https://www.weather.gov/documentation/services-web-api
 *
 * Most alerts carry no geometry of their own, only a list of affected zones.
 * Those zone shapes are fetched once, simplified, and cached in SQLite
 * (zone boundaries change about twice a year).
 */
import type { FastifyBaseLogger } from 'fastify';
import { area } from '../config.ts';
import { db } from '../db.ts';
import {
  bboxIntersects,
  bboxOf,
  polygonsOf,
  simplifyGeom,
  type AreaGeom,
  type Ring,
} from '../geo.ts';
import { fetchJson, type FeatureCollection, type SourceOptions } from './source.ts';

const NWS = process.env.NWS_API_URL || 'https://api.weather.gov';
const ZONE_PREFIX = 'https://api.weather.gov/zones/';
const ZONE_TTL_MS = 30 * 86_400_000;
const ZONE_RETRY_MS = 10 * 60_000;
const SIMPLIFY_DEG = 0.003; // ~300 m: plenty for a regional map, ~95% smaller payload

const SEVERITY_RANK: Record<string, number> = { Extreme: 4, Severe: 3, Moderate: 2, Minor: 1, Unknown: 0 };

interface NwsAlert {
  id: string;
  geometry: AreaGeom | null;
  properties: {
    id: string;
    areaDesc: string;
    affectedZones: string[];
    sent: string;
    effective: string;
    onset: string | null;
    expires: string;
    ends: string | null;
    status: string;
    messageType: string;
    severity: string;
    certainty: string;
    urgency: string;
    event: string;
    senderName: string;
    headline: string | null;
    description: string | null;
    instruction: string | null;
    response: string;
  };
}

// ---------------------------------------------------------------- zone cache

const getZone = db.prepare('SELECT value, updated_at AS updatedAt FROM cache WHERE key = ?');
const putZone = db.prepare(
  'INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
);
const zoneMemo = new Map<string, AreaGeom | null>();
const zoneFailedAt = new Map<string, number>();

function cachedZone(url: string): { geom: AreaGeom | null } | undefined {
  if (zoneMemo.has(url)) return { geom: zoneMemo.get(url)! };
  const row = getZone.get(`nwszone:${url}`) as { value: string; updatedAt: number } | undefined;
  if (!row || Date.now() - row.updatedAt > ZONE_TTL_MS) return undefined;
  const geom = JSON.parse(row.value) as AreaGeom | null;
  zoneMemo.set(url, geom);
  return { geom };
}

async function fetchZone(url: string, ua: string, signal: AbortSignal): Promise<AreaGeom | null> {
  const json = await fetchJson<{ geometry: AreaGeom | null }>(url, {
    signal,
    headers: { 'User-Agent': ua, Accept: 'application/geo+json' },
  });
  const geom = json.geometry ? simplifyGeom(json.geometry, SIMPLIFY_DEG) : null;
  putZone.run(`nwszone:${url}`, JSON.stringify(geom), Date.now());
  zoneMemo.set(url, geom);
  return geom;
}

/** Resolves the zones not yet cached, 4 at a time. Failures are retried on a later poll. */
async function resolveZones(urls: string[], ua: string, signal: AbortSignal, log: FastifyBaseLogger) {
  const now = Date.now();
  const todo = urls.filter(
    (u) => u.startsWith(ZONE_PREFIX) && !cachedZone(u) && now - (zoneFailedAt.get(u) ?? 0) > ZONE_RETRY_MS,
  );
  let next = 0;
  const worker = async () => {
    while (next < todo.length && !signal.aborted) {
      const url = todo[next++];
      try {
        await fetchZone(url, ua, signal);
      } catch (err) {
        zoneFailedAt.set(url, Date.now());
        log.warn({ zone: url, err: (err as Error).message }, 'zone fetch failed');
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (todo.length) log.info({ fetched: todo.length }, 'zone shapes fetched');
}

// ---------------------------------------------------------------- source

export function alertsSource(ua: string, log: FastifyBaseLogger): Omit<SourceOptions, 'id'> {
  return {
    intervalMs: 120_000,
    timeoutMs: 90_000, // first run fetches many zone shapes
    async fetch(signal) {
      const json = await fetchJson<{ features: NwsAlert[] }>(`${NWS}/alerts/active?area=CA`, {
        signal,
        headers: { 'User-Agent': ua, Accept: 'application/geo+json' },
      });
      const now = Date.now();
      const live = json.features.filter((f) => {
        const p = f.properties;
        if (p.status !== 'Actual' || p.messageType === 'Cancel') return false;
        const end = Date.parse(p.ends ?? p.expires);
        return !Number.isFinite(end) || end > now;
      });

      const needed = [...new Set(live.filter((f) => !f.geometry).flatMap((f) => f.properties.affectedZones))];
      await resolveZones(needed, ua, signal, log);

      const features = [];
      for (const f of live) {
        const p = f.properties;
        let geometry: AreaGeom | null = f.geometry ? simplifyGeom(f.geometry, SIMPLIFY_DEG) : null;
        let unresolved = 0;
        if (!geometry) {
          const polys: Ring[][] = [];
          for (const z of p.affectedZones) {
            const c = cachedZone(z);
            if (!c) unresolved++;
            // Keep only the zone pieces that reach into the box.
            else if (c.geom)
              for (const poly of polygonsOf(c.geom))
                if (bboxIntersects(bboxOf({ type: 'Polygon', coordinates: poly }), area.bbox)) polys.push(poly);
          }
          if (polys.length) geometry = { type: 'MultiPolygon', coordinates: polys };
        }
        // Filter to the box. An alert whose shapes could not be fetched yet is kept
        // (without geometry) rather than silently dropped.
        if (geometry ? !bboxIntersects(bboxOf(geometry), area.bbox) : unresolved === 0) continue;

        features.push({
          type: 'Feature',
          id: p.id,
          geometry,
          properties: {
            id: p.id,
            event: p.event,
            severity: p.severity,
            severityRank: SEVERITY_RANK[p.severity] ?? 0,
            urgency: p.urgency,
            certainty: p.certainty,
            headline: p.headline,
            description: p.description,
            instruction: p.instruction,
            areaDesc: p.areaDesc,
            senderName: p.senderName,
            sent: p.sent,
            onset: p.onset ?? p.effective,
            expires: p.expires,
            ends: p.ends,
            messageType: p.messageType,
            placed: geometry !== null,
          },
        });
      }
      features.sort((a, b) => a.properties.severityRank - b.properties.severityRank);
      return { type: 'FeatureCollection', features } satisfies FeatureCollection;
    },
  };
}
