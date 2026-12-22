/**
 * One-time seeder for a deployed Cloudflare Helios Worker.
 *
 * Usage:
 *   node scripts/seed-cloudflare.ts --url https://helios.<subd>.workers.dev [--fresh] [--username <name>]
 *
 * Reads SETUP_TOKEN from process.env.SETUP_TOKEN.
 * Generates a fresh 256-bit Access Key, hashes it as `$sha256$<hex>`, writes
 * the plaintext key ONLY to the git-ignored file `data/cf-login-key.txt`
 * (never printing it to logs/stdout), and migrates places/history/notify/tile
 * budget from `data/basinwatch.db` unless `--fresh` is passed.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const url = flag('--url')?.replace(/\/+$/, '');
const fresh = args.includes('--fresh');
const explicitUser = flag('--username');
const setupToken = process.env.SETUP_TOKEN;

if (!url || !/^https?:\/\//.test(url)) {
  console.error('Missing --url https://helios.<subdomain>.workers.dev');
  process.exit(1);
}
if (!setupToken || setupToken.length < 16) {
  console.error('Set SETUP_TOKEN env var (>= 16 chars) matching the Worker secret.');
  process.exit(1);
}

const dataDir = path.resolve(import.meta.dirname, '..', 'data');
const dbPath = path.join(dataDir, 'basinwatch.db');

let username = explicitUser || 'admin';
let places: unknown[] = [];
let history: unknown[] = [];
let notifySettings: string | null = null;
let notifyEvents: unknown[] = [];
let notifyLog: unknown[] = [];
let cache: unknown[] = [];

if (!fresh && fs.existsSync(dbPath)) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const u = db.prepare('SELECT username FROM users ORDER BY id LIMIT 1').get() as { username?: string } | undefined;
  if (!explicitUser && u?.username) username = u.username;

  const hasTable = (t: string) => Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t));
  if (hasTable('places')) places = db.prepare('SELECT id, name, kind, address, lon, lat, approx, created_at FROM places ORDER BY id').all();
  if (hasTable('history')) history = db.prepare('SELECT metric, hour, total, n FROM history').all();
  if (hasTable('notify_settings')) {
    const row = db.prepare('SELECT value FROM notify_settings WHERE id = 1').get() as { value?: string } | undefined;
    notifySettings = row?.value ?? null;
  }
  if (hasTable('notify_events')) {
    notifyEvents = db.prepare('SELECT key, rank, places, lon, lat, last_seen, held, title, text FROM notify_events').all();
  }
  if (hasTable('notify_log')) {
    notifyLog = db.prepare('SELECT at, title, text, urgent, test FROM notify_log ORDER BY id DESC LIMIT 100').all().reverse();
  }
  if (hasTable('cache')) {
    cache = db.prepare("SELECT key, value, updated_at FROM cache WHERE key LIKE 'tomtom-tiles:%' OR key = 'brief-sent'").all();
  }
  db.close();
}

const accessKey = crypto.randomBytes(32).toString('base64url');
const passwordHash = `$sha256$${crypto.createHash('sha256').update(accessKey, 'utf8').digest('hex')}`;

fs.mkdirSync(dataDir, { recursive: true });
const keyFile = path.join(dataDir, 'cf-login-key.txt');
fs.writeFileSync(
  keyFile,
  `Helios Cloudflare URL: ${url}\nUsername: ${username}\nAccess Key: ${accessKey}\n\nSave these in your password manager and delete this file.\n`,
  { encoding: 'utf8', mode: 0o600 },
);

const res = await fetch(`${url}/api/admin/seed`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Setup-Token': setupToken,
  },
  body: JSON.stringify({
    username,
    passwordHash,
    places,
    history,
    notifySettings,
    notifyEvents,
    notifyLog,
    cache,
  }),
});

if (!res.ok) {
  console.error(`Seed failed: HTTP ${res.status} ${await res.text()}`);
  process.exit(1);
}

console.log(`Seed succeeded for "${username}":`, await res.text());
console.log(`Login credentials written to git-ignored file: ${keyFile}`);
console.log('Remember to delete the SETUP_TOKEN Worker secret now!');
