/**
 * Internet health for the big home and mobile networks in California, from
 * IODA (Georgia Tech), https://api.ioda.inetintel.cc.gatech.edu/v2/ (no key).
 *
 * Two signals per network, each compared with its own 3-day median:
 * - bgp: address blocks (/24s) announced to the rest of the internet (routing)
 * - ping-slash24: blocks that answer IODA's probes
 *
 * IODA has no county signals, so nothing here can be placed on the map.
 *
 * Levels were set from 14 days of real data (2026-12-14): routes never fell
 * below 99% of normal and probe answers never below 96.5%.
 */
import type { FastifyBaseLogger } from 'fastify';
import { fetchJson, type FeatureCollection, type SourceOptions } from './source.ts';

const API = process.env.IODA_API_URL || 'https://api.ioda.inetintel.cc.gatech.edu/v2';
const CALIFORNIA = '4416';

const NETWORKS: { code: string; name: string; entity: string; /** Too few answering blocks to judge (phones sit behind shared addresses). */ routesOnly?: boolean }[] = [
  { code: 'ca', name: 'All of California', entity: `region/${CALIFORNIA}` },
  { code: 'spectrum', name: 'Spectrum', entity: `geoasn/20001-${CALIFORNIA}` },
  { code: 'charter', name: 'Spectrum (ex-Charter)', entity: `geoasn/20115-${CALIFORNIA}` },
  { code: 'att', name: 'AT&T', entity: `geoasn/7018-${CALIFORNIA}` },
  { code: 'cox', name: 'Cox', entity: `geoasn/22773-${CALIFORNIA}` },
  { code: 'frontier', name: 'Frontier', entity: `geoasn/5650-${CALIFORNIA}` },
  { code: 'verizon', name: 'Verizon Wireless', entity: `geoasn/6167-${CALIFORNIA}` },
  { code: 'tmobile', name: 'T-Mobile', entity: `geoasn/21928-${CALIFORNIA}`, routesOnly: true },
];

const DAY = 86_400;
const BASELINE_S = 3 * DAY;
/** Below these shares of normal: a dip, or an outage. */
const DIP = { bgp: 0.98, ping: 0.94 };
const OUTAGE = 0.8;
/** A signal whose newest value is older than this is not judged. */
const MAX_AGE_S = 2 * 3600;

type Datasource = 'bgp' | 'ping-slash24';
interface Series {
  from: number;
  step: number;
  values: (number | null)[];
}
export interface Signal {
  /** Current level as a share of normal (1 = normal); null when there is no recent data. */
  ratio: number | null;
  normal: number | null;
  /** Last 24 h, in tenths of a percent of normal. */
  history: (number | null)[];
  historyFrom: number;
  historyStep: number;
}

const median = (v: number[]): number | null => {
  if (!v.length) return null;
  const s = [...v].sort((a, b) => a - b);
  return s[s.length >> 1];
};
const isNum = (x: number | null): x is number => typeof x === 'number' && Number.isFinite(x);

export function summarize(s: Series, nowS: number): Signal {
  const normal = median(s.values.filter(isNum));
  const recent: number[] = [];
  for (let i = s.values.length - 1; i >= 0 && recent.length < 3; i--) {
    if (nowS - (s.from + i * s.step) > MAX_AGE_S) break;
    const v = s.values[i];
    if (isNum(v)) recent.push(v);
  }
  const current = median(recent);
  // One point per 10 min is plenty for a 24 h sparkline.
  const every = Math.max(1, Math.round(600 / s.step));
  const first = Math.max(0, s.values.length - Math.round(DAY / s.step));
  const history: (number | null)[] = [];
  for (let i = first; i < s.values.length; i += every) {
    const v = s.values[i];
    history.push(isNum(v) && normal ? Math.round((v / normal) * 1000) : null);
  }
  while (history.length && history.at(-1) === null) history.pop();
  return {
    ratio: current !== null && normal ? Math.round((current / normal) * 1000) / 1000 : null,
    normal,
    history,
    historyFrom: s.from + first * s.step,
    historyStep: s.step * every,
  };
}

export type Health = 'ok' | 'dip' | 'outage' | 'unknown';

export function healthOf(bgp: Signal | null, ping: Signal | null): Health {
  const b = bgp?.ratio ?? null;
  const p = ping?.ratio ?? null;
  if (b === null && p === null) return 'unknown';
  if ((b !== null && b < OUTAGE) || (p !== null && p < OUTAGE)) return 'outage';
  if ((b !== null && b < DIP.bgp) || (p !== null && p < DIP.ping)) return 'dip';
  return 'ok';
}

interface IodaAlert {
  datasource: string;
  entity: { code: string; name: string; attrs?: { org?: string } };
  time: number;
  level: string;
  value: number;
  historyValue: number;
}
export interface SmallNetwork {
  name: string;
  signal: 'routes' | 'probes';
  since: number;
  percent: number;
}

/** Networks whose newest IODA alert is still "critical" or "warning". */
export function openAlerts(alerts: IodaAlert[]): SmallNetwork[] {
  const byKey = new Map<string, { latest: IodaAlert; since: number }>();
  for (const a of [...alerts].sort((x, y) => x.time - y.time)) {
    if (a.datasource !== 'bgp' && a.datasource !== 'ping-slash24') continue;
    const key = `${a.entity.code}|${a.datasource}`;
    const prev = byKey.get(key);
    const ongoing = prev && prev.latest.level !== 'normal';
    byKey.set(key, { latest: a, since: ongoing ? prev.since : a.time });
  }
  return [...byKey.values()]
    .filter(({ latest: a }) => a.level !== 'normal' && a.historyValue >= 20)
    .sort((a, b) => b.latest.historyValue - a.latest.historyValue)
    .map(({ latest: a, since }) => ({
      name: a.entity.attrs?.org || a.entity.name.replace(/ -- .*$/, ''),
      signal: a.datasource === 'bgp' ? 'routes' : 'probes',
      since: since * 1000,
      percent: Math.round((a.value / a.historyValue) * 100),
    }));
}

export function internetSource(userAgent: string, log: FastifyBaseLogger): Omit<SourceOptions, 'id'> {
  const headers = { 'User-Agent': userAgent, Accept: 'application/json' };

  /** IODA usually answers in under a second but sometimes stalls: give up after 12 s and try once more. */
  async function get<T>(url: string, signal: AbortSignal): Promise<{ data: T | null }> {
    for (let attempt = 1; ; attempt++) {
      try {
        const j = await fetchJson<{ error: string | null; data: T | null }>(url, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
          headers,
        });
        if (j.error) throw new Error(`IODA: ${j.error}`);
        return j;
      } catch (err) {
        if (signal.aborted || attempt === 2) throw err;
      }
    }
  }

  async function series(entity: string, ds: Datasource, nowS: number, signal: AbortSignal): Promise<Series | null> {
    const url = `${API}/signals/raw/${entity}?from=${nowS - BASELINE_S}&until=${nowS}&datasource=${ds}`;
    const j = await get<Series[][]>(url, signal);
    const s = (j.data ?? []).flat()[0];
    return s && Array.isArray(s.values) && s.step > 0 ? s : null;
  }

  return {
    intervalMs: 10 * 60_000,
    timeoutMs: 120_000,
    async fetch(signal): Promise<FeatureCollection> {
      const nowS = Math.floor(Date.now() / 1000);
      const problems: string[] = [];
      let lastError: unknown;
      const features: unknown[] = [];
      let abnormal = 0;
      let readable = 0;

      const check = async (n: (typeof NETWORKS)[number]) => {
        const load = async (ds: Datasource) => {
          try {
            const s = await series(n.entity, ds, nowS, signal);
            return s ? summarize(s, nowS) : null;
          } catch (err) {
            if (signal.aborted) throw err;
            lastError = err;
            log.warn({ source: 'internet', network: n.code, ds, err: String((err as Error)?.message ?? err) }, 'signal failed');
            return null;
          }
        };
        const [routes, probes] = await Promise.all([load('bgp'), n.routesOnly ? null : load('ping-slash24')]);
        const health = healthOf(routes, probes);
        if (health === 'unknown') problems.push(n.name);
        else readable++;
        if (health === 'dip' || health === 'outage') abnormal++;
        return {
          type: 'Feature',
          id: n.code,
          geometry: null,
          properties: { id: n.code, name: n.name, health, routes, probes, routesOnly: !!n.routesOnly },
        };
      };
      // Three networks at a time, to stay light on a free research service.
      for (let i = 0; i < NETWORKS.length; i += 3) {
        features.push(...(await Promise.all(NETWORKS.slice(i, i + 3).map(check))));
      }
      if (readable === 0) throw lastError instanceof Error ? lastError : new Error('IODA returned no recent signals');

      let small: SmallNetwork[] | null = null;
      try {
        const url = `${API}/outages/alerts?from=${nowS - DAY}&until=${nowS}&entityType=geoasn&relatedTo=region/${CALIFORNIA}&limit=2000`;
        const j = await get<IodaAlert[]>(url, signal);
        small = openAlerts(j.data ?? []).slice(0, 12);
      } catch (err) {
        if (signal.aborted) throw err;
        problems.push('smaller networks');
        log.warn({ source: 'internet', err: String((err as Error)?.message ?? err) }, 'alerts failed');
      }
      features.push({ type: 'Feature', id: 'small', geometry: null, properties: { id: 'small', networks: small } });

      const fc: FeatureCollection = { type: 'FeatureCollection', features, count: abnormal, detail: 'Count: major networks below normal' };
      if (problems.length) fc.note = `No recent data: ${problems.join(', ')}`;
      return fc;
    },
  };
}
