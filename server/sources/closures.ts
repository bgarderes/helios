/**
 * Road closures from Caltrans CWWP2, one file per district:
 * - Lane Closure System (LCS): https://cwwp2.dot.ca.gov/documentation/lcs/lcs.htm
 *   Every planned closure, most in the future. A closure is in effect once
 *   its crew reports it set up (code 1097) and until it is picked up (1098);
 *   1022 means cancelled. Only those in effect are shown.
 * - Chain controls (CC): https://cwwp2.dot.ca.gov/documentation/cc/cc.htm
 *   Only checkpoints with chains required (R-1, R-2, R-3) are shown.
 *
 * The LCS files are large (LA alone is ~13 MB, uncompressed), so they are
 * polled every 10 minutes with ETags: an unchanged file costs one small reply.
 */
import type { FastifyBaseLogger } from 'fastify';
import { loadCache, saveCache } from '../cache.ts';
import { inArea } from '../geo.ts';
import type { FeatureCollection, SourceOptions } from './source.ts';

const BASE = process.env.CALTRANS_CCTV_URL || 'https://cwwp2.dot.ca.gov/data';

/** Districts touching the area (same as cameras). */
const LCS_DISTRICTS = [5, 6, 7, 8, 9, 11, 12];
/** Districts that publish chain control files (5 and 12 have none). */
const CC_DISTRICTS = [6, 7, 8, 9, 11];

interface LcsEnd {
  [k: string]: string;
}
interface LcsRecord {
  lcs: {
    index: string;
    location: { travelFlowDirection: string; begin: LcsEnd; end: LcsEnd };
    closure: {
      closureID: string;
      logNumber: string;
      closureTimestamp: {
        closureStartEpoch: string;
        closureEndEpoch: string;
        isClosureEndIndefinite: string;
      };
      facility: string;
      typeOfClosure: string;
      typeOfWork: string;
      durationOfClosure: string;
      estimatedDelay: string;
      lanesClosed: string;
      totalExistingLanes: string;
      code1097: { isCode1097: string; code1097Timestamp: { code1097Epoch: string } };
      code1098: { isCode1098: string };
      code1022: { isCode1022: string };
    };
  };
}
interface CcRecord {
  cc: {
    index: string;
    location: {
      locationName: string;
      nearbyPlace: string;
      longitude: string;
      latitude: string;
      direction: string;
      route: string;
      county: string;
    };
    inService: string;
    statusData: { status: string; statusDescription: string; statusTimestamp: { statusDate: string; statusTime: string } };
  };
}

const epochMs = (s: string | undefined) => (s && Number(s) > 0 ? Number(s) * 1000 : null);
const round = (n: number) => Math.round(n * 1e5) / 1e5;

function lcsFeatures(d: number, data: LcsRecord[]): unknown[] {
  const out: unknown[] = [];
  const now = Date.now();
  for (const rec of data) {
    const l = rec?.lcs;
    const c = l?.closure;
    if (!c) continue;
    if (c.code1097?.isCode1097 !== 'true' || c.code1098?.isCode1098 === 'true' || c.code1022?.isCode1022 === 'true') continue;
    const b = l.location.begin;
    const e = l.location.end;
    const lat = Number(b.beginLatitude);
    const lon = Number(b.beginLongitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat === 0 || !inArea(lon, lat)) continue;
    const endLat = Number(e.endLatitude);
    const endLon = Number(e.endLongitude);
    const ends = c.closureTimestamp.isClosureEndIndefinite === 'true' ? null : epochMs(c.closureTimestamp.closureEndEpoch);
    // A crew that forgot to report pick-up leaves a closure "in effect" for days: drop those well past their end.
    if (ends && now - ends > 6 * 3_600_000) continue;
    const full = /full/i.test(c.typeOfClosure);
    const id = `lcs-d${d}-${c.closureID}-${c.logNumber}`;
    out.push({
      type: 'Feature',
      id,
      geometry: { type: 'Point', coordinates: [round(lon), round(lat)] },
      properties: {
        id,
        kind: full ? 'full' : 'lane',
        route: b.beginRoute || null,
        direction: l.location.travelFlowDirection || null,
        facility: c.facility || null,
        closureType: c.typeOfClosure || null,
        work: c.typeOfWork || null,
        lanesClosed: Number(c.lanesClosed) || null,
        lanesTotal: Number(c.totalExistingLanes) || null,
        delay: c.estimatedDelay && c.estimatedDelay !== 'Not Reported' ? c.estimatedDelay : null,
        from: [b.beginLocationName, b.beginNearbyPlace].filter(Boolean).join(', ') || null,
        to: [e.endLocationName, e.endNearbyPlace].filter(Boolean).join(', ') || null,
        endCoord: Number.isFinite(endLat) && endLat !== 0 ? [round(endLon), round(endLat)] : null,
        county: b.beginCounty || null,
        setUp: epochMs(c.code1097.code1097Timestamp?.code1097Epoch) ?? epochMs(c.closureTimestamp.closureStartEpoch),
        ends,
        district: d,
      },
    });
  }
  return out;
}

function ccFeatures(d: number, data: CcRecord[]): unknown[] {
  const out: unknown[] = [];
  for (const rec of data) {
    const c = rec?.cc;
    if (!c || c.inService !== 'true') continue;
    const status = c.statusData?.status?.trim() ?? '';
    if (!/^R-[123]$/.test(status)) continue; // R-0: no chains required
    const lat = Number(c.location.latitude);
    const lon = Number(c.location.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat === 0 || !inArea(lon, lat)) continue;
    const id = `cc-${c.index}`;
    out.push({
      type: 'Feature',
      id,
      geometry: { type: 'Point', coordinates: [round(lon), round(lat)] },
      properties: {
        id,
        kind: 'chains',
        level: status,
        route: c.location.route || null,
        direction: c.location.direction || null,
        from: [c.location.locationName, c.location.nearbyPlace].filter(Boolean).join(', ') || null,
        county: c.location.county || null,
        statusText: c.statusData.statusDescription || null,
        since: `${c.statusData.statusTimestamp?.statusDate ?? ''} ${c.statusData.statusTimestamp?.statusTime ?? ''}`.trim() || null,
        district: d,
      },
    });
  }
  return out;
}

interface Cached {
  etag: string | null;
  features: unknown[];
}

export function closuresSource(userAgent: string, log: FastifyBaseLogger): Omit<SourceOptions, 'id'> {
  const cache = new Map<string, Cached>();
  let restoredAt = 0;
  const collect = (): FeatureCollection => {
    const now = Date.now();
    return {
      type: 'FeatureCollection',
      // Saved and unchanged files are not parsed again, so forgotten pick-ups are dropped here too.
      features: jobs
        .flatMap((j) => cache.get(j.key)?.features ?? [])
        .filter((f) => {
          const ends = (f as { properties: { ends?: number | null } }).properties.ends;
          return !ends || now - ends <= 6 * 3_600_000;
        }),
    };
  };

  async function load(
    key: string,
    url: string,
    parse: (data: never[]) => unknown[],
    signal: AbortSignal,
  ): Promise<void> {
    const prev = cache.get(key);
    const headers: Record<string, string> = { 'User-Agent': userAgent, Accept: 'application/json' };
    if (prev?.etag) headers['If-None-Match'] = prev.etag;
    const res = await fetch(url, { signal, headers });
    if (res.status === 304 && prev) return;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as { data?: never[] };
    if (!Array.isArray(json?.data)) throw new Error('unexpected format');
    const entry = { etag: res.headers.get('etag'), features: parse(json.data) };
    cache.set(key, entry);
    saveCache(`closures:${key}`, entry);
  }

  const jobs = [
    ...LCS_DISTRICTS.map((d) => {
      const dd = String(d).padStart(2, '0');
      return { key: `lcs${d}`, label: `closures D${d}`, url: `${BASE}/d${d}/lcs/lcsStatusD${dd}.json`, parse: (x: LcsRecord[]) => lcsFeatures(d, x) };
    }),
    ...CC_DISTRICTS.map((d) => {
      const dd = String(d).padStart(2, '0');
      return { key: `cc${d}`, label: `chains D${d}`, url: `${BASE}/d${d}/cc/ccStatusD${dd}.json`, parse: (x: CcRecord[]) => ccFeatures(d, x) };
    }),
  ];

  // Files saved by an earlier run. Closures change through the day, so only recent ones.
  for (const j of jobs) {
    const saved = loadCache<Cached>(`closures:${j.key}`, 6 * 3_600_000);
    if (!saved) continue;
    cache.set(j.key, saved.value);
    restoredAt = restoredAt ? Math.min(restoredAt, saved.at) : saved.at;
  }

  return {
    intervalMs: 10 * 60_000,
    timeoutMs: 6 * 60_000, // the Los Angeles file alone can take over a minute
    restore: () => (cache.size ? { data: collect(), at: restoredAt } : null),
    async fetch(signal): Promise<FeatureCollection> {
      // One at a time: the LCS files are big, and this keeps memory use flat.
      const failed: string[] = [];
      for (const j of jobs) {
        try {
          await load(j.key, j.url, j.parse as (data: never[]) => unknown[], signal);
        } catch (err) {
          // Out of time: show what did arrive. The next try is quicker (unchanged files are skipped).
          if (signal.aborted && cache.size === 0) throw err;
          failed.push(j.label);
          log.warn({ source: 'closures', file: j.label, err: String((err as Error)?.message ?? err) }, 'file failed');
        }
      }
      if (failed.length === jobs.length) throw new Error('no Caltrans closure file could be read');
      const fc = collect();
      if (failed.length) fc.note = `Not updating: ${failed.join(', ')}`;
      return fc;
    },
  };
}
