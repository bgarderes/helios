import crypto from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import { db } from './db.ts';
import { config } from './config.ts';

// Argon2id (the library default) with OWASP-recommended minimum parameters.
const ARGON_OPTS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };

export const SESSION_COOKIE = 'bw_sid';

export function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON_OPTS);
}

interface UserRow {
  id: number;
  username: string;
  password_hash: string;
}

// Verifying against a throwaway hash when the user does not exist keeps
// response timing the same for unknown usernames and wrong passwords.
let dummyHash: Promise<string> | undefined;
function getDummyHash(): Promise<string> {
  dummyHash ??= hash(crypto.randomBytes(24).toString('hex'), ARGON_OPTS);
  return dummyHash;
}

export async function checkCredentials(username: string, password: string): Promise<UserRow | null> {
  const row = db
    .prepare('SELECT id, username, password_hash FROM users WHERE username = ?')
    .get(username) as UserRow | undefined;
  if (!row) {
    await verify(await getDummyHash(), password).catch(() => false);
    return null;
  }
  const ok = await verify(row.password_hash, password).catch(() => false);
  return ok ? row : null;
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export function createSession(userId: number): string {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(sha256(token), userId, now, now + config.sessionTtlMs);
  return token;
}

export interface Session {
  userId: number;
  username: string;
  expiresAt: number;
}

export function getSession(token: string | undefined): Session | null {
  if (!token || token.length > 128) return null;
  const row = db
    .prepare(
      `SELECT s.user_id AS userId, u.username AS username, s.expires_at AS expiresAt
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?`,
    )
    .get(sha256(token)) as Session | undefined;
  if (!row) return null;
  if (row.expiresAt <= Date.now()) {
    destroySession(token);
    return null;
  }
  return { userId: row.userId, username: row.username, expiresAt: row.expiresAt };
}

export function destroySession(token: string | undefined): void {
  if (!token) return;
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

export function purgeExpiredSessions(): void {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
}
