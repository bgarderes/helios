/**
 * Builds a temporary git-ignored JSON secrets file (`data/cf.secrets.json`)
 * from `.env` containing only the secret keys declared in `cloudflare.config.ts`,
 * plus an optional fresh `SETUP_TOKEN` (`--with-setup-token`). Never prints any
 * secret values. Delete `data/cf.secrets.json` right after `cf deploy`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SECRET_KEYS = [
  'NWS_CONTACT',
  'OPENSKY_CLIENT_ID',
  'OPENSKY_CLIENT_SECRET',
  'ADSB_LOL_API_KEY',
  'FIRMS_MAP_KEY',
  'TOMTOM_API_KEY',
  'METROLINK_API_KEY',
  'MTS_API_KEY',
  'WINDY_WEBCAMS_KEY',
  'BARK_KEY',
  'BARK_ENCRYPTION_KEY',
];

const root = path.resolve(import.meta.dirname, '..');
const envPath = path.join(root, '.env');
const dataDir = path.join(root, 'data');
const outPath = path.join(dataDir, 'cf.secrets.json');
const withSetup = process.argv.includes('--with-setup-token');

const parsed: Record<string, string> = {};
if (fs.existsSync(envPath)) {
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    parsed[k] = v;
  }
}

const out: Record<string, string> = {};
for (const k of SECRET_KEYS) {
  if (parsed[k]) out[k] = parsed[k];
}
if (withSetup) {
  const token = crypto.randomBytes(24).toString('base64url');
  out.SETUP_TOKEN = token;
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'cf-setup-token.txt'), token, { encoding: 'utf8', mode: 0o600 });
}

fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(out, null, 2), { encoding: 'utf8', mode: 0o600 });
console.log(`Wrote ${Object.keys(out).length} secret keys to ${outPath}: ${Object.keys(out).join(', ')}`);
