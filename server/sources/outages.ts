/**
 * Power and water outages, from public ArcGIS layers (no key):
 * - Cal OES "Power Outages" (PG&E, SCE, SDG&E), refreshed about every 15 min.
 *   https://catalog.data.gov/dataset/power-outage-incidents
 * - LADWP, the layers behind its own power and water outage maps
 *   (ladwp.com/outages). LADWP is not in the Cal OES feed.
 *
 * Two clock quirks, found by comparing feeds (2026-12-14):
 * - SCE start times in the Cal OES layer are Pacific clock time stored as UTC,
 *   so they read 7-8 h early. Restore times, and the other utilities, are right.
 * - LADWP restore times have the same problem.
 */
import type { FastifyBaseLogger } from 'fastify';
import { area } from '../config.ts';
import { inArea } from '../geo.ts';
import { pacificOffsetMs, pacificWallToInstant } from '../time.ts';
import { fetchJson, type FeatureCollection, type SourceOptions } from './source.ts';

const CALOES_URL =
  process.env.CALOES_OUTAGES_URL ||
  'https://services.arcgis.com/BLN4oKB0N1YSgvY8/arcgis/rest/services/Power_Outages_(View)/FeatureServer/0';
const LADWP_POWER_URL =
  process.env.LADWP_POWER_URL || 'https://services2.arcgis.com/v0bIBBLIiGigCimX/ArcGIS/rest/services/PowerOutages_Data/FeatureServer/0';
const LADWP_WATER_URL =
  process.env.LADWP_WATER_URL ||
  'https://services7.arcgis.com/Z89o6uh7LaCe9h2P/arcgis/rest/services/OutageSymbolizationActive_FileGeoDB/FeatureServer/0';

const PAGE = 1000;
const MAX_PAGES = 10;
/** A feed whose own last edit is older than this is reported as stale. */
const STALE_MS = 3 * 3_600_000;

type Kind = 'unplanned' | 'planned' | 'water';

interface OutageProps {
  id: string;
  kind: Kind;
  utility: string;
  customers: number | null;
  cause: string | null;
  place: string | null;
  county: string | null;
  status: string | null;
  start: number | null;
  restore: number | null;
  /** Restore time as the utility worded it, when it is not a date. */
  restoreText: string | null;
}
interface OutageFeature {
  type: 'Feature';
  id: string;
  geometry: { type: 'Point'; coordinates: [number, number] };
  properties: OutageProps;
}
interface ArcFeature {
  geometry: { type: string; coordinates: [number, number] } | null;
  properties: Record<string, unknown>;
}

const str = (v: unknown): string | null => {
  const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  return s || null;
};
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const round = (n: number) => Math.round(n * 1e5) / 1e5;
/** "SAN BERNARDINO" -> "San Bernardino"; leaves mixed case alone. */
const title = (s: string | null) =>
  s && s === s.toUpperCase() ? s.toLowerCase().replace(/(^|[\s\-/(])\p{L}/gu, (m) => m.toUpperCase()) : s;

function feature(f: ArcFeature, props: OutageProps): OutageFeature | null {
  const c = f.geometry?.coordinates;
  if (!c || !Number.isFinite(c[0]) || !Number.isFinite(c[1]) || !inArea(c[0], c[1])) return null;
  return { type: 'Feature', id: props.id, geometry: { type: 'Point', coordinates: [round(c[0]), round(c[1])] }, properties: props };
}

const UTILITIES: Record<string, string> = { SCE: 'Southern California Edison', SDGE: 'San Diego Gas & Electric', PGE: 'PG&E' };

export function parseCalOes(rows: ArcFeature[], now = Date.now()): OutageFeature[] {
  // If any raw SCE start is recent, Cal OES has fixed its SCE clock: stop correcting.
  // With the quirk, even a brand new outage reads a full Pacific offset (7-8 h) old.
  const recent = now + pacificOffsetMs(now) + 30 * 60_000;
  const sceFixed = rows.some((r) => r.properties.UtilityCompany === 'SCE' && (num(r.properties.StartDate) ?? 0) > recent);
  return rows.flatMap((r) => {
    const p = r.properties;
    if (p.OutageStatus === 'Restored') return [];
    const code = str(p.UtilityCompany) ?? 'Unknown utility';
    const rawStart = num(p.StartDate);
    const start = rawStart !== null && code === 'SCE' && !sceFixed ? pacificWallToInstant(rawStart) : rawStart;
    const customers = num(p.ImpactedCustomers);
    const incident = str(p.IncidentId)?.replace(/^SCE\s+/, '') ?? `${r.geometry?.coordinates.join('_')}`;
    const f = feature(r, {
      id: `${code}-${incident}`,
      kind: p.OutageType === 'Planned' ? 'planned' : 'unplanned',
      utility: UTILITIES[code] ?? code,
      customers: customers || null, // 0 means not reported
      cause: str(p.Cause),
      place: null,
      county: title(str(p.County)),
      status: null,
      start,
      restore: num(p.EstimatedRestoreDate),
      restoreText: null,
    });
    return f ?? [];
  });
}

export function parseLadwpPower(rows: ArcFeature[]): OutageFeature[] {
  return rows.flatMap((r) => {
    const p = r.properties;
    const etr = num(p.ETR_DATETIME);
    const f = feature(r, {
      id: `LADWP-${r.geometry?.coordinates.map((n) => n.toFixed(4)).join('_')}`,
      kind: 'unplanned',
      utility: 'LADWP',
      customers: num(p.COUNT_IN_RANK) || null,
      cause: null,
      place: title(str(p.CITY_NAM)),
      county: 'Los Angeles',
      status: title(str(p.FAC_JOB_STATUS_NAM))?.replace(/ladwp/i, 'LADWP') ?? null,
      start: null,
      restore: etr === null ? null : pacificWallToInstant(etr),
      restoreText: null,
    });
    return f ?? [];
  });
}

export function parseLadwpWater(rows: ArcFeature[]): OutageFeature[] {
  return rows.flatMap((r) => {
    const p = r.properties;
    const f = feature(r, {
      id: `LADWP-water-${p.EVENTID ?? r.geometry?.coordinates.join('_')}`,
      kind: 'water',
      utility: 'LADWP',
      customers: num(p.CUSTOMERSAFFECTED) || null,
      cause: null,
      place: [title(str(p.INTERSECTION)), title(str(p.PLACENAME_SHORT))].filter(Boolean).join(', ') || null,
      county: 'Los Angeles',
      status: null,
      // Clock basis unconfirmed (no water outage was active when this was written), so it is not shown.
      start: null,
      restore: null,
      restoreText: str(p.ETR_STRING),
    });
    return f ?? [];
  });
}

export function outagesSource(userAgent: string, log: FastifyBaseLogger): Omit<SourceOptions, 'id'> {
  const headers = { 'User-Agent': userAgent, Accept: 'application/json' };
  const { west, south, east, north } = area.bbox;

  /** ArcGIS reports errors inside an HTTP 200 reply. */
  async function get<T>(url: string, signal: AbortSignal): Promise<T> {
    const j = await fetchJson<T & { error?: { message?: string; code?: number } }>(url, { signal, headers });
    if (j.error) throw new Error(`${new URL(url).host}: ${j.error.message || `error ${j.error.code}`}`);
    return j;
  }

  async function rows(base: string, signal: AbortSignal): Promise<ArcFeature[]> {
    const out: ArcFeature[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const q = new URLSearchParams({
        where: '1=1',
        outFields: '*',
        geometry: `${west},${south},${east},${north}`,
        geometryType: 'esriGeometryEnvelope',
        inSR: '4326',
        outSR: '4326',
        orderByFields: 'OBJECTID',
        resultOffset: String(page * PAGE),
        resultRecordCount: String(PAGE),
        f: 'geojson',
      });
      const j = await get<{ features?: ArcFeature[] }>(`${base}/query?${q}`, signal);
      if (!Array.isArray(j.features)) throw new Error('unexpected format');
      out.push(...j.features);
      if (j.features.length < PAGE) break;
    }
    return out;
  }

  const feeds = [
    { key: 'state', label: 'SCE, SDG&E, PG&E', url: CALOES_URL, parse: (r: ArcFeature[]) => parseCalOes(r) },
    { key: 'ladwp', label: 'LADWP power', url: LADWP_POWER_URL, parse: parseLadwpPower },
    { key: 'water', label: 'LADWP water', url: LADWP_WATER_URL, parse: parseLadwpWater },
  ];
  const last = new Map<string, OutageFeature[]>();

  return {
    intervalMs: 5 * 60_000,
    timeoutMs: 45_000,
    async fetch(signal): Promise<FeatureCollection> {
      const problems: string[] = [];
      let succeeded = 0;
      await Promise.all(
        feeds.map(async (feed) => {
          try {
            const [data, meta] = await Promise.all([
              rows(feed.url, signal),
              get<{ editingInfo?: { dataLastEditDate?: number; lastEditDate?: number } }>(`${feed.url}?f=json`, signal),
            ]);
            last.set(feed.key, feed.parse(data));
            succeeded++;
            const edited = meta.editingInfo?.dataLastEditDate ?? meta.editingInfo?.lastEditDate;
            if (edited && Date.now() - edited > STALE_MS) {
              problems.push(`${feed.label}: feed not refreshed for ${Math.round((Date.now() - edited) / 3_600_000)} h`);
            }
          } catch (err) {
            problems.push(`Not updating: ${feed.label}`);
            log.warn({ source: 'outages', feed: feed.key, err: String((err as Error)?.message ?? err) }, 'feed failed');
          }
        }),
      );
      if (succeeded === 0) throw new Error('no outage feed could be read');

      const features = feeds.flatMap((f) => last.get(f.key) ?? []);
      const power = features.filter((f) => f.properties.kind !== 'water');
      const out = power.reduce((n, f) => n + (f.properties.customers ?? 0), 0);
      const fc: FeatureCollection = {
        type: 'FeatureCollection',
        features,
        detail: `${out.toLocaleString('en-US')} customers without power in ${plural(power.length, 'outage')} · ${plural(features.length - power.length, 'water outage')}`,
      };
      if (problems.length) fc.note = problems.join('\n');
      return fc;
    },
  };
}
