/**
 * Login attempt limiter, in memory.
 * - Per IP: 5 failures within 15 min locks that IP for 15 min.
 * - Global: 50 failures within 1 h locks all logins for 15 min
 *   (guards against attempts spread across many addresses).
 * A successful login clears the IP's failure count.
 */
const WINDOW_MS = 15 * 60_000;
const LOCK_MS = 15 * 60_000;
const MAX_PER_IP = 5;
const GLOBAL_WINDOW_MS = 60 * 60_000;
const MAX_GLOBAL = 50;

interface Entry {
  failures: number[];
  lockedUntil: number;
}

const perIp = new Map<string, Entry>();
let globalFailures: number[] = [];
let globalLockedUntil = 0;

/** Milliseconds until this IP may try again; 0 when allowed now. */
export function retryAfterMs(ip: string, now = Date.now()): number {
  const e = perIp.get(ip);
  const ipWait = e && e.lockedUntil > now ? e.lockedUntil - now : 0;
  const globalWait = globalLockedUntil > now ? globalLockedUntil - now : 0;
  return Math.max(ipWait, globalWait);
}

export function recordFailure(ip: string, now = Date.now()): void {
  const e = perIp.get(ip) ?? { failures: [], lockedUntil: 0 };
  e.failures = e.failures.filter((t) => now - t < WINDOW_MS);
  e.failures.push(now);
  if (e.failures.length >= MAX_PER_IP) {
    e.lockedUntil = now + LOCK_MS;
    e.failures = [];
  }
  perIp.set(ip, e);

  globalFailures = globalFailures.filter((t) => now - t < GLOBAL_WINDOW_MS);
  globalFailures.push(now);
  if (globalFailures.length >= MAX_GLOBAL) {
    globalLockedUntil = now + LOCK_MS;
    globalFailures = [];
  }
}

export function recordSuccess(ip: string): void {
  perIp.delete(ip);
}

/** Drop stale entries so the map cannot grow without bound. */
export function sweep(now = Date.now()): void {
  for (const [ip, e] of perIp) {
    if (e.lockedUntil <= now && e.failures.every((t) => now - t >= WINDOW_MS)) perIp.delete(ip);
  }
}
