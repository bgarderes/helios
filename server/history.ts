/**
 * "Unusual for this hour": hourly averages of a few counts, compared with the
 * same time of day on earlier days of the same type (weekday or weekend).
 * Only totals are stored, no events and no positions.
 */
import { getDb } from './runtime.ts';

export function initHistorySchema(): void {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS history (
      metric TEXT    NOT NULL,
      hour   INTEGER NOT NULL, -- epoch hours
      total  REAL    NOT NULL,
      n      INTEGER NOT NULL,
      PRIMARY KEY (metric, hour)
    );
  `);
}

const HOUR_MS = 3_600_000;
const KEEP_DAYS = 60;
/** Earlier days of the same type needed before anything is called unusual. */
export const DAYS_NEEDED = 5;

export interface MetricDef {
  id: string;
  label: string;
  /** Smallest rise over normal worth reporting, so 1 vs 3 is not "three times normal". */
  minRise: number;
}
export const METRICS: MetricDef[] = [
  { id: 'collisions', label: 'Open crashes', minRise: 10 },
  { id: 'incidents', label: 'Open CHP incidents', minRise: 30 },
  { id: 'powerOut', label: 'Customers without power', minRise: 5000 },
];

export interface Baseline {
  id: string;
  label: string;
  now: number;
  /** Median of earlier days, or null while still learning. */
  normal: number | null;
  days: number;
  daysNeeded: number;
  unusual: boolean;
}

const ptFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', hour: 'numeric', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit' });
function pacific(t: number): { day: string; hour: number; weekend: boolean } {
  const p = Object.fromEntries(ptFmt.formatToParts(t).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), weekend: p.weekday === 'Sat' || p.weekday === 'Sun' };
}

/** Pure comparison, kept apart from the database so it can be tested. */
export function compare(def: MetricDef, now: number, at: number, rows: { hour: number; value: number }[]): Baseline {
  const here = pacific(at);
  const byDay = new Map<string, number[]>();
  for (const r of rows) {
    const p = pacific(r.hour * HOUR_MS);
    const gap = Math.abs(p.hour - here.hour);
    if (p.day === here.day || p.weekend !== here.weekend || Math.min(gap, 24 - gap) > 1) continue;
    (byDay.get(p.day) ?? byDay.set(p.day, []).get(p.day)!).push(r.value);
  }
  const days = [...byDay.values()].map((v) => v.reduce((a, b) => a + b, 0) / v.length).sort((a, b) => a - b);
  const base = { id: def.id, label: def.label, now, days: days.length, daysNeeded: DAYS_NEEDED };
  if (days.length < DAYS_NEEDED) return { ...base, normal: null, unusual: false };
  const mid = days.length >> 1;
  const normal = days.length % 2 ? days[mid] : (days[mid - 1] + days[mid]) / 2;
  const unusual = now >= normal * 1.5 && now - normal >= def.minRise && now > days[days.length - 1];
  return { ...base, normal, unusual };
}

const latest = new Map<string, number>();

export function record(metric: string, value: number): void {
  latest.set(metric, value);
  getDb()
    .prepare('INSERT INTO history (metric, hour, total, n) VALUES (?, ?, ?, 1) ON CONFLICT(metric, hour) DO UPDATE SET total = total + excluded.total, n = n + 1')
    .run(metric, Math.floor(Date.now() / HOUR_MS), value);
}

export function baselines(): Baseline[] {
  const stmt = getDb().prepare('SELECT hour, total / n AS value FROM history WHERE metric = ?');
  return METRICS.flatMap((m) => {
    const now = latest.get(m.id);
    return now === undefined ? [] : [compare(m, now, Date.now(), stmt.all(m.id) as { hour: number; value: number }[])];
  });
}

export function pruneHistory(): void {
  getDb().prepare('DELETE FROM history WHERE hour < ?').run(Math.floor(Date.now() / HOUR_MS) - KEEP_DAYS * 24);
}
