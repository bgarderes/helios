/**
 * A polled data source. Each source runs its own loop, so one failing
 * source never affects the others. On failure the last good data stays
 * on screen and the status turns "failed" with the last good time.
 *
 * Sources poll only while a browser is connected or phone alerts need them.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyBaseLogger } from 'fastify';

export type LayerId = 'flights' | 'cameras' | 'quakes' | 'fires' | 'alerts' | 'incidents' | 'closures' | 'traffic' | 'buses' | 'rail' | 'trains' | 'outages' | 'internet' | 'smoke' | 'air' | 'calfire' | 'webcams' | 'rivers' | 'buoys' | 'wind' | 'radar' | 'evac' | 'perimeters';

export interface SourceStatus {
  /** nokey: the source needs a key in .env that is not set; it does not poll. */
  state: 'pending' | 'ok' | 'failed' | 'nokey';
  count?: number;
  lastOk?: number;
  lastAttempt?: number;
  error?: string;
  /** Partial problem while the source still works (e.g. one district down). */
  note?: string;
  /** Extra information for the panel tooltip (e.g. API credits left). */
  detail?: string;
}

export interface FeatureCollection {
  type: 'FeatureCollection';
  features: unknown[];
  /** Set by a fetch to report a partial problem; moved into the status, not sent as data. */
  note?: string;
  /** Set by a fetch for the panel tooltip; moved into the status. */
  detail?: string;
  /** Set by a fetch when the panel count is not the number of features; moved into the status. */
  count?: number;
}

export interface LayerMessage {
  type: 'layer';
  id: LayerId;
  status: SourceStatus;
  /** Omitted when only the status changed (e.g. a failed poll). */
  data?: FeatureCollection;
}

export interface SourceOptions {
  id: LayerId;
  intervalMs: number;
  fetch: (signal: AbortSignal) => Promise<FeatureCollection>;
  /** Per-attempt time limit. */
  timeoutMs?: number;
  /** Returns a message when a required key is missing; the source then never polls. */
  missingKey?: () => string | null;
  /** Lets a fetch ask for a longer wait before the next poll (rate limits, credit budget). */
  nextDelay?: () => number | null;
  /** Data saved by an earlier run, shown until the first poll of this run finishes. */
  restore?: () => { data: FeatureCollection; at: number } | null;
}

export class PolledSource {
  readonly id: LayerId;
  status: SourceStatus = { state: 'pending' };
  data: FeatureCollection | null = null;

  private opts: SourceOptions;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private inFlight = false;
  private failures = 0;
  private lastJson = '';
  private emit: (m: LayerMessage) => void;
  private log: FastifyBaseLogger;

  constructor(opts: SourceOptions, emit: (m: LayerMessage) => void, log: FastifyBaseLogger) {
    this.id = opts.id;
    this.opts = opts;
    this.emit = emit;
    this.log = log.child({ source: opts.id });
    const saved = opts.restore?.();
    if (saved) {
      this.data = saved.data;
      this.status = { state: 'pending', count: saved.data.features.length, lastOk: saved.at };
    }
  }

  /** Message describing the current state, for a newly connected browser. */
  snapshot(): LayerMessage {
    return { type: 'layer', id: this.id, status: this.status, ...(this.data ? { data: this.data } : {}) };
  }

  start(): void {
    if (this.running) return;
    const missing = this.opts.missingKey?.();
    if (missing) {
      if (this.status.state !== 'nokey') {
        this.status = { state: 'nokey', error: missing };
        this.emit({ type: 'layer', id: this.id, status: this.status });
        this.log.warn(missing);
      }
      return;
    }
    this.running = true;
    // Data restored from disk counts as stale: poll right away.
    const age = this.status.lastOk && this.status.state !== 'pending' ? Date.now() - this.status.lastOk : Infinity;
    // Resume: poll now if the data is stale, otherwise when it would be due.
    this.schedule(Math.max(0, this.opts.intervalMs - age));
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
  }

  /** One poll while nobody is watching (used for the hourly history). */
  async sample(): Promise<void> {
    if (!this.running && !this.opts.missingKey?.()) await this.poll();
  }

  private schedule(ms: number) {
    clearTimeout(this.timer);
    if (this.running) this.timer = setTimeout(() => void this.poll(), ms);
  }

  private async poll(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    const started = Date.now();
    try {
      const { note, detail, count = undefined, ...data } = await this.opts.fetch(AbortSignal.timeout(this.opts.timeoutMs ?? 30_000));
      // Only resend the data when it changed; otherwise a small status update is enough.
      const json = JSON.stringify(data);
      const changed = json !== this.lastJson;
      this.lastJson = json;
      this.data = data;
      this.failures = 0;
      this.status = { state: 'ok', count: count ?? data.features.length, lastOk: Date.now(), lastAttempt: started, ...(note ? { note } : {}), ...(detail ? { detail } : {}) };
      this.emit({ type: 'layer', id: this.id, status: this.status, ...(changed ? { data } : {}) });
      this.log.debug({ count: data.features.length, ms: Date.now() - started }, 'updated');
    } catch (err) {
      this.failures++;
      const message = err instanceof Error ? err.message : String(err);
      this.status = { ...this.status, state: 'failed', lastAttempt: started, error: message };
      this.emit({ type: 'layer', id: this.id, status: this.status });
      this.log.warn({ err: message, failures: this.failures }, 'poll failed');
    } finally {
      this.inFlight = false;
    }
    // After failures, retry sooner than the normal interval at first, then back off up to it.
    const base =
      this.failures === 0
        ? this.opts.intervalMs
        : Math.min(this.opts.intervalMs, 15_000 * 2 ** (this.failures - 1));
    const next = Math.max(base, this.opts.nextDelay?.() ?? 0);
    this.schedule(next);
  }
}

/** fetch() that tries a dropped connection or a server error up to three times. For feeds where waiting for the next poll costs too much. */
export async function fetchPatiently(url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      const limit = AbortSignal.timeout(timeoutMs);
      const res = await fetch(url, { ...init, signal: signal ? AbortSignal.any([signal, limit]) : limit });
      if (res.status < 500 || attempt === 3) return res;
      await res.body?.cancel();
    } catch (err) {
      if (attempt === 3 || signal?.aborted) throw new Error(`${new URL(url).host} could not be reached`, { cause: err });
    }
    await sleep(attempt * 1000);
  }
}

/** fetch() that throws on non-2xx and returns parsed JSON. */
export async function fetchJson<T>(url: string, init: RequestInit & { signal: AbortSignal }): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`HTTP ${res.status} from ${new URL(url).host}${body ? `: ${body}` : ''}`);
  }
  return (await res.json()) as T;
}
