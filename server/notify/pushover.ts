/**
 * Pushover delivery (https://pushover.net/api). With PUSHOVER_ENCRYPTION_KEY
 * set, title and text are encrypted here and only the phone can read them.
 */
import crypto from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { config } from '../config.ts';

const ENDPOINT = process.env.PUSHOVER_URL || 'https://api.pushover.net/1/messages.json';
const token = process.env.PUSHOVER_APP_TOKEN?.trim() ?? '';
const user = process.env.PUSHOVER_USER_KEY?.trim() ?? '';
const secret = process.env.PUSHOVER_ENCRYPTION_KEY?.trim() ?? '';

export const encrypted = secret !== '';

/** What is wrong with the settings, or null when messages can be sent. */
export function setupProblem(): string | null {
  if (!token || !user) return 'Needs PUSHOVER_APP_TOKEN and PUSHOVER_USER_KEY in .env (see README).';
  // Never fall back to readable messages because of a typo.
  if (secret && !/^[0-9a-f]{64}$/i.test(secret)) return 'PUSHOVER_ENCRYPTION_KEY must be 64 characters, 0-9 and a-f.';
  return null;
}

/** gzip, AES-256-CBC with a random IV, then HMAC-SHA256 over IV and ciphertext, all in base64. */
export function encrypt(text: string, hexKey: string): string {
  const key = Buffer.from(hexKey, 'hex');
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const body = Buffer.concat([iv, cipher.update(gzipSync(text, { level: 9 })), cipher.final()]);
  return Buffer.concat([body, crypto.createHmac('sha256', key).update(body).digest()]).toString('base64');
}

/** Cut to the byte limit without splitting a character. */
function fit(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) return text;
  let out = '';
  for (const ch of text) {
    if (Buffer.byteLength(out + ch) > max - 3) break;
    out += ch;
  }
  return `${out}…`;
}

export class SendError extends Error {
  /** How long to leave Pushover alone: repeating a refused request can get this address blocked. */
  waitMs: number;
  constructor(message: string, waitMs: number) {
    super(message);
    this.waitMs = waitMs;
  }
}

export async function send(title: string, text: string, urgent: boolean): Promise<void> {
  const problem = setupProblem();
  if (problem) throw new SendError(problem, 15 * 60_000);
  // Limits are 250 and 1,024 bytes; encrypting adds about a third plus 100 bytes.
  const seal = (s: string, max: number) => (encrypted ? encrypt(fit(s, Math.floor(max * 0.6)), secret) : fit(s, max));
  const body = new URLSearchParams({
    token,
    user,
    title: seal(title, encrypted ? 160 : 250),
    message: seal(text, 1024),
    priority: urgent ? '1' : '0',
    ...(encrypted ? { encrypted: '1' } : {}),
  });
  let res: Response;
  try {
    res = await fetch(ENDPOINT, { method: 'POST', body, headers: { 'User-Agent': config.userAgentPlain }, signal: AbortSignal.timeout(20_000), redirect: 'error' });
  } catch {
    throw new SendError('Pushover could not be reached', 60_000);
  }
  const reply = (await res.json().catch(() => null)) as { status?: number; errors?: string[] } | null;
  if (res.ok && reply?.status === 1) return;
  if (res.status === 429) throw new SendError('Pushover: monthly message limit reached', 60 * 60_000);
  if (res.status >= 500) throw new SendError(`Pushover is having trouble (${res.status})`, 60_000);
  throw new SendError(`Pushover refused the message: ${reply?.errors?.join(', ').slice(0, 160) || `HTTP ${res.status}`}`, 15 * 60_000);
}
