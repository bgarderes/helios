/**
 * Tiny runtime bridge so shared source/notify modules run cleanly in both
 * Node.js 24 (`node:sqlite` + Fastify) and Cloudflare Workers (Durable Object
 * `ctx.storage.sql` + Web Standards).
 */

export interface SqlStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): { changes: number | bigint };
}

export interface SqlDb {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
}

export interface Logger {
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  child(bindings: Record<string, unknown>): Logger;
}

let activeDb: SqlDb | null = null;
let workerMode = false;
let envMap: Record<string, string | undefined> | null = null;

export function setDb(db: SqlDb): void {
  activeDb = db;
}

export function getDb(): SqlDb {
  if (!activeDb) throw new Error('Database has not been initialized');
  return activeDb;
}

export function hasDb(): boolean {
  return activeDb !== null;
}

export function setWorkerRuntime(env: Record<string, string | undefined>): void {
  workerMode = true;
  envMap = env;
}

export function isWorkerRuntime(): boolean {
  return workerMode;
}

export function getEnv(name: string): string | undefined {
  if (envMap && name in envMap) return envMap[name];
  if (typeof process !== 'undefined' && process.env) return process.env[name];
  return undefined;
}

/**
 * Concurrency gate for outbound fetches. Cloudflare Workers allows at most
 * 6 simultaneous outbound connections per invocation; capping at 4 leaves room
 * for WebSocket upgrades and concurrent incoming proxy streams.
 */
const MAX_CONCURRENT_FETCHES = 4;
let inFlightFetches = 0;
const fetchWaiters: (() => void)[] = [];

export async function withFetchSlot<T>(work: () => Promise<T>): Promise<T> {
  if (!workerMode) return work();
  if (inFlightFetches >= MAX_CONCURRENT_FETCHES) {
    await new Promise<void>((resolve) => fetchWaiters.push(resolve));
  } else {
    inFlightFetches++;
  }
  try {
    return await work();
  } finally {
    const next = fetchWaiters.shift();
    if (next) next();
    else inFlightFetches--;
  }
}

export function createConsoleLogger(level = 'info', bindings: Record<string, unknown> = {}): Logger {
  const rank: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
  const min = rank[level] ?? 20;
  const emit = (lvl: 'debug' | 'info' | 'warn', obj: unknown, msg?: string) => {
    if ((rank[lvl] ?? 20) < min) return;
    const payload =
      typeof obj === 'string'
        ? { level: lvl, ...bindings, msg: obj }
        : { level: lvl, ...bindings, ...(obj && typeof obj === 'object' ? obj : { data: obj }), ...(msg ? { msg } : {}) };
    console[lvl === 'debug' ? 'log' : lvl](JSON.stringify(payload));
  };
  return {
    debug: (obj, msg) => emit('debug', obj, msg),
    info: (obj, msg) => emit('info', obj, msg),
    warn: (obj, msg) => emit('warn', obj, msg),
    child: (extra) => createConsoleLogger(level, { ...bindings, ...extra }),
  };
}
