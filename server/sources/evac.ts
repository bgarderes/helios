/**
 * Evacuation orders and warnings: Cal OES gathers them from the counties every
 * 5 minutes. Public, no key.
 * https://catalog.data.gov/dataset/california-evacuation-aggregation-layer
 *
 * Not every county or city shares its zones there, so an empty map never means
 * nobody was told to leave. The list also carries drills, and old entries that
 * nobody cleared: drills are left out, old ones are marked `stale`.
 */
const sleep = (ms: number, _value?: unknown, opts?: { signal?: AbortSignal }) =>
  new Promise<void>((resolve, reject) => {
    if (opts?.signal?.aborted) return reject(opts.signal.reason ?? new Error('aborted'));
    const t = setTimeout(() => {
      opts?.signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(opts?.signal?.reason ?? new Error('aborted'));
    };
    opts?.signal?.addEventListener('abort', onAbort, { once: true });
  });
import { area } from '../config.ts';
import type { AreaGeom } from '../geo.ts';
import { fetchJson, type FeatureCollection, type SourceOptions } from './source.ts';

const LAYER = process.env.EVAC_URL || 'https://services.arcgis.com/BLN4oKB0N1YSgvY8/arcgis/rest/services/CA_EVACUATIONS_CalOESHosted_view/FeatureServer/0';
const STALE_MS = 14 * 24 * 3_600_000;

export type EvacLevel = 'order' | 'shelter' | 'warning' | 'other';

interface Raw {
  type: 'Feature';
  geometry: AreaGeom | null;
  properties: Record<string, string | number | null>;
}
interface Reply {
  features?: Raw[];
  exceededTransferLimit?: boolean;
  properties?: { exceededTransferLimit?: boolean };
  error?: { message?: string };
}

export function levelOf(status: string): EvacLevel | null {
  if (/lifted|clear|normal|repopulat|no active/i.test(status)) return null;
  if (/order/i.test(status)) return 'order';
  if (/shelter/i.test(status)) return 'shelter';
  if (/warning/i.test(status)) return 'warning';
  return 'other';
}

/** Only an entry that says outright that it is a drill: a real order must never be dropped for a chance word. */
export function isDrill(texts: (string | null | undefined)[]): boolean {
  return texts.some((t) => /\bthis is (only |just )?an? (test|drill|exercise)\b/i.test(t ?? '') || /^\W*(test|drill|exercise|training)( only)?\W*$/i.test(t ?? ''));
}

export function parseZones(rows: Raw[], now: number): { zones: { geometry: AreaGeom; properties: Record<string, unknown> }[]; drills: number } {
  const zones = [];
  let drills = 0;
  for (const { geometry, properties: p } of rows) {
    const text = (k: string) => (typeof p[k] === 'string' && (p[k] as string).trim() ? (p[k] as string).trim() : null);
    const status = text('STATUS');
    const level = status && levelOf(status);
    if (!geometry || !level) continue;
    if (isDrill([text('NOTES'), text('EVENT_TYPE'), text('CRITICAL_INFO'), text('PUBLIC_INFO'), text('ZONE_NAME')])) {
      drills++;
      continue;
    }
    const edited = typeof p.EDIT_DATE === 'number' ? p.EDIT_DATE : null;
    zones.push({
      geometry,
      properties: {
        // Object ids change every time the list is rebuilt.
        id: `${text('COUNTY') ?? ''}:${text('ZONE_ID') ?? text('ZONE_NAME') ?? geometry.coordinates.flat(3).slice(0, 2).join(',')}`,
        level,
        status,
        zone: text('ZONE_NAME') ?? text('ZONE_ID'),
        county: text('COUNTY')?.toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase()) ?? null,
        event: text('EVENT_TYPE'),
        info: [text('CRITICAL_INFO'), text('PUBLIC_INFO'), text('NOTES')].filter(Boolean).join('\n') || null,
        edited,
        stale: edited !== null && now - edited > STALE_MS,
      },
    });
  }
  return { zones, drills };
}

export function evacSource(userAgent: string): Omit<SourceOptions, 'id'> {
  let before = 0;
  const b = area.bbox;
  const query = new URLSearchParams({
    where: '1=1',
    outFields: 'COUNTY,CITY,ZONE_NAME,ZONE_ID,STATUS,EVENT_TYPE,CRITICAL_INFO,PUBLIC_INFO,NOTES,EDIT_DATE',
    geometry: [b.west, b.south, b.east, b.north].join(','),
    geometryType: 'esriGeometryEnvelope',
    inSR: '4326',
    outSR: '4326',
    geometryPrecision: '5',
    maxAllowableOffset: '0.0001',
    f: 'geojson',
  });
  return {
    intervalMs: 3 * 60_000,
    timeoutMs: 75_000,
    async fetch(signal): Promise<FeatureCollection> {
      const load = async () => {
        const r = await fetchJson<Reply>(`${LAYER}/query?${query}`, { signal, headers: { 'User-Agent': userAgent } });
        if (!Array.isArray(r.features)) throw new Error(`Cal OES evacuations: ${r.error?.message ?? 'unexpected reply'}`);
        return r;
      };
      let reply = await load();
      // The list is empty or incomplete for some 15 s while it is rebuilt: never take a sudden drop at face value.
      if (reply.features!.length < before) {
        await sleep(25_000, undefined, { signal });
        const again = await load();
        if (again.features!.length >= reply.features!.length) reply = again;
      }
      before = reply.features!.length;
      const { zones, drills } = parseZones(reply.features!, Date.now());
      const current = zones.filter((z) => !z.properties.stale).length;
      const more = reply.exceededTransferLimit || reply.properties?.exceededTransferLimit;
      return {
        type: 'FeatureCollection',
        features: zones.map((z) => ({ type: 'Feature', id: z.properties.id, ...z })),
        count: current,
        ...(more ? { note: 'Too many zones to list them all' } : {}),
        detail: [
          current ? '' : 'No current order or warning listed in the area.',
          zones.length > current ? `${zones.length - current} old, not cleared` : '',
          drills ? `${drills} marked as a test, left out` : '',
        ]
          .filter(Boolean)
          .join(' · '),
      };
    },
  };
}
