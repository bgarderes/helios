/**
 * Bark delivery (https://bark.day.app, free and open source, iPhone only).
 * With BARK_ENCRYPTION_KEY set, everything but the device key is encrypted
 * here using WebCrypto AES-256-GCM and only the phone can read it.
 */
import { config } from '../config.ts';
import { getEnv } from '../runtime.ts';

const endpoint = () => getEnv('BARK_URL') || 'https://api.day.app/push';
const barkKey = () =>
  (getEnv('BARK_KEY') ?? '').trim().replace(/^https:\/\/api\.day\.app\//, '').replace(/[/?].*$/, '');
const barkSecret = () => getEnv('BARK_ENCRYPTION_KEY')?.trim() ?? '';
/** Loudness of urgent alerts, 0 to 10. They sound even on silent. */
const URGENT_VOLUME = '8';

export const isEncrypted = () => barkSecret() !== '';
// Backward-compatible getter-like export for local Fastify mode.
export const encrypted = (typeof process !== 'undefined' && process.env?.BARK_ENCRYPTION_KEY?.trim() !== '' && Boolean(process.env?.BARK_ENCRYPTION_KEY?.trim()));

/** What is wrong with the settings, or null when messages can be sent. */
export function setupProblem(): string | null {
  const key = barkKey();
  const secret = barkSecret();
  if (!key) return 'Needs BARK_KEY in environment/secrets (see README).';
  if (!/^[\w-]{8,64}$/.test(key)) return 'BARK_KEY does not look right: copy it from the Bark app (see README).';
  if (secret && !/^[A-Za-z0-9]{32}$/.test(secret)) return 'BARK_ENCRYPTION_KEY must be 32 letters and digits.';
  return null;
}

const utf8 = new TextEncoder();

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** AES-256-GCM as Bark expects it: key and 12-character IV used as plain UTF-8 bytes, tag at the end, base64. */
export async function encrypt(text: string, textKey: string): Promise<{ ciphertext: string; iv: string }> {
  const rand = new Uint8Array(9);
  crypto.getRandomValues(rand);
  const iv = toBase64Url(rand); // 12 ASCII characters
  const key = await crypto.subtle.importKey('raw', utf8.encode(textKey), { name: 'AES-GCM' }, false, ['encrypt']);
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: utf8.encode(iv), tagLength: 128 }, key, utf8.encode(text));
  return { ciphertext: toBase64(new Uint8Array(sealed)), iv };
}

/** Cut to the UTF-8 byte limit without splitting a character. */
function fit(text: string, max: number): string {
  if (utf8.encode(text).length <= max) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const len = utf8.encode(ch).length;
    if (used + len > max - 3) break;
    out += ch;
    used += len;
  }
  return `${out}…`;
}

export class SendError extends Error {
  waitMs: number;
  constructor(message: string, waitMs: number) {
    super(message);
    this.waitMs = waitMs;
  }
}

export async function send(title: string, text: string, urgent: boolean, url?: string): Promise<void> {
  const problem = setupProblem();
  if (problem) throw new SendError(problem, 15 * 60_000);
  const key = barkKey();
  const secret = barkSecret();
  const safeUrl = url && /^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]*)?$/.test(url) ? url : undefined;
  const message = {
    title: fit(title, 250),
    body: fit(text, 1500),
    group: 'Helios',
    ...(safeUrl ? { url: safeUrl } : {}),
    ...(urgent ? { level: 'critical', volume: URGENT_VOLUME } : { level: 'active' }),
  };
  const payload = secret ? await encrypt(JSON.stringify(message), secret) : message;
  const body = JSON.stringify({ device_key: key, ...payload });
  let res: Response;
  try {
    res = await fetch(endpoint(), {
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
  if (/device token/i.test(reply?.message ?? '')) {
    throw new SendError('Bark does not know this BARK_KEY: open the app on the phone and copy the key again', 15 * 60_000);
  }
  throw new SendError(`Bark refused the message (${res.status})`, 15 * 60_000);
}
