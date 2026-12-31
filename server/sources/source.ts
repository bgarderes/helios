/**
 * A polled data source. Each source runs its own loop (in Node) or is driven
 * one tick at a time by a Durable Object alarm scheduler (in Cloudflare Workers).
 * On failure the last good data stays on screen and the status turns "failed"
 * with the last good time.
 */
import { withFetchSlot, type Logger } from '../runtime.ts';

export type LayerId =
  | 'flights' | 'cameras' | 'quakes' | 'fires' | 'alerts' | 'incidents' | 'closures'
  | 'traffic' | 'buses' | 'rail' | 'trains' | 'outages' | 'internet' | 'smoke'
  | 'air' | 'calfire' | 'webcams' | 'rivers' | 'buoys' | 'wind' | 'radar' | 'evac' | 'perimeters';

export interface SourceStatus {
  state: 'pending' | 'ok' | 'failed' | 'nokey';
  count?: number;
  lastOk?: number;
  lastAttempt?: number;
  error?: string;
  note?: string;
  detail?: string;
}

export interface FeatureCollection {
  type: 'FeatureCollection';
  features: unknown[];
  note?: string;
  detail?: string;
  count?: number;
  /** Optional raw district keys fetched/parsed client-side (e.g. LA closures on Workers Free). */
  rawKeys?: string[];
  /** Optional extra metadata forwarded with the layer message. */
  meta?: Record<string, unknown>;
}

export interface LayerMessage {
  type: 'layer';
  id: LayerId;
  status: SourceStatus;
  data?: FeatureCollection;
}

export interface SourceOptions {
  id: LayerId;
  intervalMs: number;
  fetch: (signal: AbortSignal) => Promise<FeatureCollection>;
  timeoutMs?: number;
  missingKey?: () => string | null;
  nextDelay?: () => number | null;
  restore?: () => { data: FeatureCollection; at: number } | null;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class PolledSource {
  readonly id: LayerId;
  readonly intervalMs: number;
  status: SourceStatus = { state: 'pending' };
  data: FeatureCollection | null = null;
  nextDueAt = 0;

  private opts: SourceOptions;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private inFlight = false;
  private failures = 0;
  private lastJson = '';
  private cachedSnapshotJson = '';
  private cachedEmitJson = '';
  private emit: (m: LayerMessage, rawJson?: string) => void;
  private log: Logger;

  constructor(opts: SourceOptions, emit: (m: LayerMessage, rawJson?: string) => void, log: Logger) {
    this.id = opts.id;
    this.intervalMs = opts.intervalMs;
    this.opts = opts;
    this.emit = emit;
    this.log = log.child({ source: opts.id });
    const saved = opts.restore?.();
    if (saved) {
      this.data = saved.data;
      this.status = { state: 'pending', count: saved.data.features.length, lastOk: saved.at };
    }
  }

  snapshot(): LayerMessage {
    return { type: 'layer', id: this.id, status: this.status, ...(this.data ? { data: this.data } : {}) };
  }

  /** Pre-serialized snapshot JSON, cached until the next poll updates state/data. */
  snapshotJson(): string {
    if (!this.cachedSnapshotJson) {
      this.cachedSnapshotJson = JSON.stringify(this.snapshot());
    }
    return this.cachedSnapshotJson;
  }

  /** Lazily returns the serialized JSON of the most recent emitted message. */
  emitJson(msg: LayerMessage): string {
    if (this.cachedEmitJson) return this.cachedEmitJson;
    if (msg.data) {
      this.cachedEmitJson = this.snapshotJson();
      return this.cachedEmitJson;
    }
    this.cachedEmitJson = JSON.stringify(msg);
    return this.cachedEmitJson;
  }

  checkMissingKey(): boolean {
    const missing = this.opts.missingKey?.();
    if (!missing) return false;
    if (this.status.state !== 'nokey') {
      this.status = { state: 'nokey', error: missing };
      this.cachedSnapshotJson = '';
      this.cachedEmitJson = '';
      const msg: LayerMessage = { type: 'layer', id: this.id, status: this.status };
      this.emit(msg);
      this.log.warn(missing);
    }
    this.nextDueAt = Infinity;
    return true;
  }

  start(): void {
    if (this.running) return;
    if (this.checkMissingKey()) return;
    this.running = true;
    const age = this.status.lastOk && this.status.state !== 'pending' ? Date.now() - this.status.lastOk : Infinity;
    this.schedule(Math.max(0, this.opts.intervalMs - age));
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
  }

  isDue(now = Date.now()): boolean {
    if (this.inFlight || this.status.state === 'nokey') return false;
    if (this.checkMissingKey()) return false;
    return now >= this.nextDueAt;
  }

  /** Run exactly one poll (used by Worker/DO staggered alarm scheduler). */
  async pollOnce(): Promise<void> {
    if (this.checkMissingKey()) return;
    await this.poll(false);
  }

  /** One poll while nobody is watching (used for the hourly history). */
  async sample(): Promise<void> {
    if (!this.running && !this.opts.missingKey?.()) await this.poll(false);
  }

  private schedule(ms: number) {
    this.nextDueAt = Date.now() + ms;
    clearTimeout(this.timer);
    if (this.running) this.timer = setTimeout(() => void this.poll(true), ms);
  }

  private async poll(reschedule: boolean): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    const started = Date.now();
    try {
      const { note, detail, count = undefined, ...data } = await this.opts.fetch(
        AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
      );
      const dataJson = JSON.stringify(data);
      const changed = dataJson !== this.lastJson;
      this.lastJson = dataJson;
      this.data = data;
      this.failures = 0;
      this.status = {
        state: 'ok',
        count: count ?? data.features.length,
        lastOk: Date.now(),
        lastAttempt: started,
        ...(note ? { note } : {}),
        ...(detail ? { detail } : {}),
      };
      this.cachedSnapshotJson = '';
      this.cachedEmitJson = '';
      const msg: LayerMessage = { type: 'layer', id: this.id, status: this.status, ...(changed ? { data } : {}) };
      if (changed) {
        // Embed already-serialized data string to avoid double JSON.stringify.
        const raw = `{"type":"layer","id":${JSON.stringify(this.id)},"status":${JSON.stringify(this.status)},"data":${dataJson}}`;
        this.cachedSnapshotJson = raw;
        this.cachedEmitJson = raw;
        this.emit(msg, raw);
      } else {
        this.emit(msg);
      }
      this.log.debug({ count: data.features.length, ms: Date.now() - started }, 'updated');
    } catch (err) {
      this.failures++;
      const message = err instanceof Error ? err.message : String(err);
      this.status = { ...this.status, state: 'failed', lastAttempt: started, error: message };
      this.cachedSnapshotJson = '';
      this.cachedEmitJson = '';
      this.emit({ type: 'layer', id: this.id, status: this.status });
      this.log.warn({ err: message, failures: this.failures }, 'poll failed');
    } finally {
      this.inFlight = false;
    }
    const base =
      this.failures === 0
        ? this.opts.intervalMs
        : Math.min(this.opts.intervalMs, 15_000 * 2 ** (this.failures - 1));
    const next = Math.max(base, this.opts.nextDelay?.() ?? 0);
    this.nextDueAt = Date.now() + next;
    if (reschedule) this.schedule(next);
  }
}

/** fetch() that tries a dropped connection or a server error up to three times. */
export async function fetchPatiently(url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      const limit = AbortSignal.timeout(timeoutMs);
      const res = await withFetchSlot(() =>
        fetch(url, { ...init, signal: signal ? AbortSignal.any([signal, limit]) : limit }),
      );
      if (res.status < 500 || attempt === 3) return res;
      await res.body?.cancel();
    } catch (err) {
      if (attempt === 3 || signal?.aborted) throw new Error(`${new URL(url).host} could not be reached`, { cause: err });
    }
    await delay(attempt * 1000);
  }
}

/** fetch() that throws on non-2xx and returns parsed JSON. */
export async function fetchJson<T>(url: string, init: RequestInit & { signal: AbortSignal }): Promise<T> {
  const res = await withFetchSlot(() => fetch(url, init));
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`HTTP ${res.status} from ${new URL(url).host}${body ? `: ${body}` : ''}`);
  }
  return (await res.json()) as T;
}
