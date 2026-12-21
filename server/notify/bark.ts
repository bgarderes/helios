/**
 * Bark delivery (https://bark.day.app, free and open source, iPhone only).
 * With BARK_ENCRYPTION_KEY set, everything but the device key is encrypted
 * here and only the phone can read it.
 */
import crypto from 'node:crypto';
import { config } from '../config.ts';

const ENDPOINT = process.env.BARK_URL || 'https://api.day.app/push';
// The app offers a whole test address to copy: the key is its first part.
const key = (process.env.BARK_KEY ?? '').trim().replace(/^https:\/\/api\.day\.app\//, '').replace(/[/?].*$/, '');
const secret = process.env.BARK_ENCRYPTION_KEY?.trim() ?? '';
/** Loudness of urgent alerts, 0 to 10. They sound even on silent. */
const URGENT_VOLUME = '8';

export const encrypted = secret !== '';

/** What is wrong with the settings, or null when messages can be sent. */
export function setupProblem(): string | null {
  if (!key) return 'Needs BARK_KEY in .env (see README).';
  if (!/^[\w-]{8,64}$/.test(key)) return 'BARK_KEY does not look right: copy it from the Bark app (see README).';
  // Never fall back to readable messages because of a typo.
  if (secret && !/^[A-Za-z0-9]{32}$/.test(secret)) return 'BARK_ENCRYPTION_KEY must be 32 letters and digits.';
  return null;
}

/** AES-256-GCM as the app expects it: key and 12-character IV used as plain text, tag at the end, base64. */
export function encrypt(text: string, textKey: string): { ciphertext: string; iv: string } {
  const iv = crypto.randomBytes(9).toString('base64url');
  const cipher = crypto.createCipheriv('aes-256-gcm', textKey, iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { ciphertext: body.toString('base64'), iv };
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
  /** How long to leave Bark alone: many refused requests can get this address blocked for a day. */
  waitMs: number;
  constructor(message: string, waitMs: number) {
    super(message);
    this.waitMs = waitMs;
  }
}

export async function send(title: string, text: string, urgent: boolean): Promise<void> {
  const problem = setupProblem();
  if (problem) throw new SendError(problem, 15 * 60_000);
  // Apple allows 4,096 bytes for the whole notification; encrypting adds a third.
  const message = {
    title: fit(title, 250),
    body: fit(text, 1500),
    group: 'BASINWATCH',
    ...(urgent ? { level: 'critical', volume: URGENT_VOLUME } : { level: 'active' }),
  };
  const body = JSON.stringify({ device_key: key, ...(encrypted ? encrypt(JSON.stringify(message), secret) : message) });
  let res: Response;
  try {
    res = await fetch(ENDPOINT, {
      method: 'POST',
      body,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'User-Agent': config.userAgentPlain },
      signal: AbortSignal.timeout(20_000),
      redirect: 'error',
    });
  } catch {
    throw new SendError('Bark could not be reached', 60_000);
  }
  const reply = (await res.json().catch(() => null)) as { code?: number; message?: string } | null;
  if (res.ok && reply?.code === 200) return;
  if (res.status === 429) throw new SendError('Bark: too many messages', 60 * 60_000);
  if (res.status >= 500) throw new SendError(`Bark is having trouble (${res.status})`, 60_000);
  // Its reply repeats the device key, so it is not passed on to the log or the panel.
  if (/device token/i.test(reply?.message ?? '')) throw new SendError('Bark does not know this BARK_KEY: open the app on the phone and copy the key again', 15 * 60_000);
  throw new SendError(`Bark refused the message (${res.status})`, 15 * 60_000);
}
