/** JSON values in the `cache` table, so slow lists survive a restart. */
import { getDb } from './runtime.ts';

export function saveCache(key: string, value: unknown): void {
  getDb()
    .prepare(
      'INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    )
    .run(key, JSON.stringify(value), Date.now());
}

/** The saved value and when it was saved, or null when missing, unreadable or older than maxAgeMs. */
export function loadCache<T>(key: string, maxAgeMs: number): { value: T; at: number } | null {
  const row = getDb().prepare('SELECT value, updated_at FROM cache WHERE key = ?').get(key) as { value: string; updated_at: number } | undefined;
  if (!row || Date.now() - row.updated_at > maxAgeMs) return null;
  try {
    return { value: JSON.parse(row.value) as T, at: row.updated_at };
  } catch {
    return null;
  }
}
