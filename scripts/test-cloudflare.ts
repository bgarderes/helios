/**
 * Unit checks for the Cloudflare deployment modules using Node 24's built-in test runner.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { makeAreaChecker, parseCcFeatures, parseLcsFeatures, type CcRecord, type LcsRecord } from '../shared/closures-parse.ts';
import { cropGrid, radarBoxHeight, RADAR_PALETTE, renderForecastPalette, samplePatch } from '../shared/grib.ts';
import { encrypt } from '../server/notify/bark.ts';
import { hashAccessKey, parseCookie, timingSafeEqualBytes, verifyAccessKey } from '../worker/auth.ts';

test('Bark WebCrypto AES-256-GCM decrypts identically with Node crypto', async () => {
  const key = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
  const plaintext = JSON.stringify({ title: 'Test', body: 'Hello Helios' });
  const sealed = await encrypt(plaintext, key);
  assert.equal(sealed.iv.length, 12);

  const raw = Buffer.from(sealed.ciphertext, 'base64');
  const tag = raw.subarray(raw.length - 16);
  const ct = raw.subarray(0, raw.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, sealed.iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  assert.equal(decrypted, plaintext);
});

test('worker/auth SHA-256 access key hash and constant-time verify', async () => {
  const k = crypto.randomBytes(32).toString('base64url');
  const h = await hashAccessKey(k);
  assert.match(h, /^\$sha256\$[0-9a-f]{64}$/);
  assert.equal(await verifyAccessKey(k, h), true);
  assert.equal(await verifyAccessKey(k + 'x', h), false);
  assert.equal(await verifyAccessKey(k, '$argon2id$invalid'), false);
  assert.equal(timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])), true);
  assert.equal(timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])), false);
  assert.equal(parseCookie('a=1; bw_sid=tok123; b=2', 'bw_sid'), 'tok123');
  assert.equal(parseCookie('bw_sid=%E0%A4%A', 'bw_sid'), undefined);
});

test('shared/closures-parse parses active LCS and R-2 chain controls', () => {
  const check = makeAreaChecker({ south: 32.5, north: 35.45, west: -121.0, east: -114.1 });
  const lcs: LcsRecord[] = [
    {
      lcs: {
        index: '1',
        location: {
          travelFlowDirection: 'N',
          begin: { beginLatitude: '34.05', beginLongitude: '-118.25', beginRoute: 'I-5', beginLocationName: 'Main', beginNearbyPlace: 'LA', beginCounty: 'LA' },
          end: { endLatitude: '34.06', endLongitude: '-118.25', endLocationName: 'Oak', endNearbyPlace: 'LA' },
        },
        closure: {
          closureID: 'C1',
          logNumber: '1',
          closureTimestamp: { closureStartEpoch: String(Math.floor(Date.now() / 1000)), closureEndEpoch: String(Math.floor(Date.now() / 1000) + 3600), isClosureEndIndefinite: 'false' },
          facility: 'Freeway',
          typeOfClosure: 'Full Closure',
          typeOfWork: 'Paving',
          durationOfClosure: '2h',
          estimatedDelay: '15 min',
          lanesClosed: '4',
          totalExistingLanes: '4',
          code1097: { isCode1097: 'true', code1097Timestamp: { code1097Epoch: String(Math.floor(Date.now() / 1000)) } },
          code1098: { isCode1098: 'false' },
          code1022: { isCode1022: 'false' },
        },
      },
    },
  ];
  const lcsOut = parseLcsFeatures(7, lcs, check) as { properties: { kind: string; route: string } }[];
  assert.equal(lcsOut.length, 1);
  assert.equal(lcsOut[0].properties.kind, 'full');
  assert.equal(lcsOut[0].properties.route, 'I-5');

  const cc: CcRecord[] = [
    {
      cc: {
        index: '9',
        inService: 'true',
        location: { locationName: 'Summit', nearbyPlace: 'Big Bear', longitude: '-116.9', latitude: '34.25', direction: 'E', route: 'SR-18', county: 'SBD' },
        statusData: { status: 'R-2', statusDescription: 'Chains required', statusTimestamp: { statusDate: '2026-12-21', statusTime: '08:00' } },
      },
    },
  ];
  const ccOut = parseCcFeatures(8, cc, check) as { properties: { kind: string; level: string } }[];
  assert.equal(ccOut.length, 1);
  assert.equal(ccOut[0].properties.kind, 'chains');
  assert.equal(ccOut[0].properties.level, 'R-2');
});

test('shared/grib crop, bilinear sample, and palette rendering', () => {
  const grid = {
    nx: 4,
    ny: 4,
    locate: (lon: number, lat: number): [number, number] => [(lon + 125) / 4, (lat - 31) / 2],
    values: new Float32Array(16).fill(25),
  };
  const patch = cropGrid(grid);
  const val = samplePatch(patch, -118, 34);
  assert.ok(val !== null && Math.abs(val - 25) < 0.01);
  const rendered = renderForecastPalette(patch, 40);
  assert.equal(rendered.width, 40);
  assert.equal(rendered.height, radarBoxHeight(40));
  assert.ok(rendered.pixels.some((p) => p > 0 && p < RADAR_PALETTE.length));
});
