/**
 * Road closures from Caltrans CWWP2, one file per district:
 * - Lane Closure System (LCS): active closures (1097 set up, not 1098/1022).
 * - Chain controls (CC): checkpoints with chains required (R-1, R-2, R-3).
 *
 * The LA LCS file (~13 MB uncompressed) can exceed Workers Free's 10 ms CPU cap,
 * so callers can pass `skipKeys: ['lcs7']` to stream raw JSON directly to the
 * browser for parsing with shared/closures-parse.ts.
 */
import { parseCcFeatures, parseLcsFeatures, type CcRecord, type LcsRecord } from '../../shared/closures-parse.ts';
import { loadCache, saveCache } from '../cache.ts';
import { inArea } from '../geo.ts';
import { getEnv, withFetchSlot, type Logger } from '../runtime.ts';
import type { FeatureCollection, SourceOptions } from './source.ts';

const caltransBase = () => getEnv('CALTRANS_CCTV_URL') || 'https://cwwp2.dot.ca.gov/data';

export const LCS_DISTRICTS = [5, 6, 7, 8, 9, 11, 12];
export const CC_DISTRICTS = [6, 7, 8, 9, 11];

interface Cached {
  etag: string | null;
  features: unknown[];
}

export function closureJobs() {
  const base = caltransBase();
  return [
    ...LCS_DISTRICTS.map((d) => {
      const dd = String(d).padStart(2, '0');
      return { key: `lcs${d}`, district: d, kind: 'lcs' as const, label: `closures D${d}`, url: `${base}/d${d}/lcs/lcsStatusD${dd}.json` };
    }),
    ...CC_DISTRICTS.map((d) => {
      const dd = String(d).padStart(2, '0');
      return { key: `cc${d}`, district: d, kind: 'cc' as const, label: `chains D${d}`, url: `${base}/d${d}/cc/ccStatusD${dd}.json` };
    }),
  ];
}

export interface ClosuresOptions {
  skipKeys?: string[];
  /** Poll one job per tick (gentle on Workers Free CPU and subrequest limits). */
  incremental?: boolean;
}

export function closuresSource(userAgent: string, log: Logger, opts: ClosuresOptions = {}): Omit<SourceOptions, 'id'> {
  const skip = new Set(opts.skipKeys ?? []);
  const cache = new Map<string, Cached>();
  let restoredAt = 0;

  const jobs = closureJobs().filter((j) => !skip.has(j.key));
  const rawKeys = [...skip];

  const collect = (): FeatureCollection => {
    const now = Date.now();
    return {
      type: 'FeatureCollection',
      features: jobs
        .flatMap((j) => cache.get(j.key)?.features ?? [])
        .filter((f) => {
          const ends = (f as { properties: { ends?: number | null } }).properties.ends;
          return !ends || now - ends <= 6 * 3_600_000;
        }),
      ...(rawKeys.length ? { rawKeys } : {}),
    };
  };

  async function load(
    job: (typeof jobs)[number],
    signal: AbortSignal,
  ): Promise<void> {
    const prev = cache.get(job.key);
    const headers: Record<string, string> = { 'User-Agent': userAgent, Accept: 'application/json' };
    if (prev?.etag) headers['If-None-Match'] = prev.etag;
    const res = await withFetchSlot(() => fetch(job.url, { signal, headers }));
    if (res.status === 304 && prev) return;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as { data?: unknown[] };
    if (!Array.isArray(json?.data)) throw new Error('unexpected format');
    const features =
      job.kind === 'lcs'
        ? parseLcsFeatures(job.district, json.data as LcsRecord[], inArea)
        : parseCcFeatures(job.district, json.data as CcRecord[], inArea);
    const entry = { etag: res.headers.get('etag'), features };
    cache.set(job.key, entry);
    saveCache(`closures:${job.key}`, entry);
  }

  for (const j of jobs) {
    const saved = loadCache<Cached>(`closures:${j.key}`, 6 * 3_600_000);
    if (!saved) continue;
    cache.set(j.key, saved.value);
    restoredAt = restoredAt ? Math.min(restoredAt, saved.at) : saved.at;
  }

  let nextIdx = 0;

  return {
    intervalMs: opts.incremental ? 2 * 60_000 : 10 * 60_000,
    timeoutMs: 6 * 60_000,
    restore: () => (cache.size ? { data: collect(), at: restoredAt } : null),
    async fetch(signal): Promise<FeatureCollection> {
      const targets = opts.incremental ? [jobs[nextIdx++ % jobs.length]] : jobs;
      const failed: string[] = [];
      for (const j of targets) {
        try {
          await load(j, signal);
        } catch (err) {
          if (signal.aborted && cache.size === 0) throw err;
          failed.push(j.label);
          log.warn({ source: 'closures', file: j.label, err: String((err as Error)?.message ?? err) }, 'file failed');
        }
      }
      if (failed.length === targets.length && cache.size === 0) throw new Error('no Caltrans closure file could be read');
      const fc = collect();
      if (failed.length) fc.note = `Not updating: ${failed.join(', ')}`;
      else if (rawKeys.length) fc.detail = `LA (${rawKeys.join(', ')}) parsed in browser to stay on Workers Free`;
      return fc;
    },
  };
}
