/**
 * Workers-safe, sub-millisecond authentication for Helios Free plan.
 *
 * Uses a high-entropy random Access Key (256 bits) verified via SHA-256 +
 * constant-time comparison (< 0.1 ms CPU, well below Workers Free's 10 ms cap).
 * Stored password_hash format: `$sha256$<64 hex chars>`
 *
 * Sessions remain identical to local mode: 256-bit random token in an
 * HttpOnly, SameSite=Strict, Secure cookie (`bw_sid`), with only SHA-256 stored
 * in Durable Object SQLite.
 */
import { config } from '../server/config.ts';
import { getDb } from '../server/runtime.ts';

export const SESSION_COOKIE = 'bw_sid';

const utf8 = new TextEncoder();

export function toHex(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}

export function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', utf8.encode(text));
  return toHex(new Uint8Array(digest));
}

export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function hashAccessKey(key: string): Promise<string> {
  return `$sha256$${await sha256Hex(key)}`;
}

export async function verifyAccessKey(key: string, storedHash: string): Promise<boolean> {
  if (!storedHash.startsWith('$sha256$')) return false;
  const expectedHex = storedHash.slice('$sha256$'.length);
  if (!/^[0-9a-f]{64}$/.test(expectedHex)) return false;
  const actual = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(key)));
  return timingSafeEqualBytes(actual, fromHex(expectedHex));
}

export async function checkSecretToken(provided: string | null, expected: string | undefined): Promise<boolean> {
  if (!expected || !provided || expected.length < 16) return false;
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', utf8.encode(provided)),
    crypto.subtle.digest('SHA-256', utf8.encode(expected)),
  ]);
  return timingSafeEqualBytes(new Uint8Array(a), new Uint8Array(b));
}

interface UserRow {
  id: number;
  username: string;
  password_hash: string;
}

const DUMMY_HASH = `$sha256$${'0'.repeat(64)}`;

export async function checkCredentials(username: string, password: string): Promise<UserRow | null> {
  const row = getDb()
    .prepare('SELECT id, username, password_hash FROM users WHERE username = ?')
    .get(username) as UserRow | undefined;
  if (!row) {
    await verifyAccessKey(password, DUMMY_HASH);
    return null;
  }
  const ok = await verifyAccessKey(password, row.password_hash);
  return ok ? row : null;
}

export function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let bin = '';
  for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function createSession(userId: number): Promise<string> {
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  getDb()
    .prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(tokenHash, userId, now, now + config.sessionTtlMs);
  return token;
}

export interface Session {
  userId: number;
  username: string;
  expiresAt: number;
  tokenHash: string;
}

export async function getSession(token: string | undefined): Promise<Session | null> {
  if (!token || token.length > 128) return null;
  const tokenHash = await sha256Hex(token);
  return getSessionByHash(tokenHash);
}

export function getSessionByHash(tokenHash: string | undefined): Session | null {
  if (!tokenHash || !/^[0-9a-f]{64}$/.test(tokenHash)) return null;
  const row = getDb()
    .prepare(
      `SELECT s.user_id AS userId, u.username AS username, s.expires_at AS expiresAt
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?`,
    )
    .get(tokenHash) as { userId: number; username: string; expiresAt: number } | undefined;
  if (!row) return null;
  if (row.expiresAt <= Date.now()) {
    getDb().prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  return { ...row, tokenHash };
}

export async function destroySession(token: string | undefined): Promise<void> {
  if (!token) return;
  const tokenHash = await sha256Hex(token);
  getDb().prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
}

export function purgeExpiredSessions(): void {
  getDb().prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
}

export function parseCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() !== name) continue;
    const raw = part.slice(idx + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return undefined;
    }
  }
  return undefined;
}
