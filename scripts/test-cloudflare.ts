/**
 * Unit checks for the Cloudflare deployment modules using Node 24's built-in test runner.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { buildRingTester, makeAreaChecker, parseCcFeatures, parseLcsFeatures, type CcRecord, type LcsRecord } from '../shared/closures-parse.ts';
import { cropGrid, radarBoxHeight, RADAR_PALETTE, RADAR_PALETTE_U32, renderForecastPalette, renderForecastRgba32, samplePatch } from '../shared/grib.ts';
import { createConsoleLogger } from '../server/runtime.ts';
import { PolledSource, type LayerMessage } from '../server/sources/source.ts';
import { encrypt } from '../server/notify/bark.ts';
import { parseNwsForecast } from '../server/notify/nws-brief.ts';
import { formatDeepLink, parseDeepLink, sanitizeHashForLogin } from '../web/src/ui/deeplink.ts';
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

test('parseNwsForecast summarizes rain timing, temps, gusts, and dry case', () => {
  const base = Date.UTC(2026, 11, 22, 16, 0, 0); // 8:00 AM PT
  const tIso = (offsetH: number) => `${new Date(base + offsetH * 3_600_000).toISOString()}/PT1H`;
  const wet = parseNwsForecast(
    {
      properties: {
        temperature: { uom: 'wmoUnit:degC', values: [{ validTime: `${new Date(base).toISOString()}/PT12H`, value: 15 }] },
        windGust: { uom: 'wmoUnit:km_h-1', values: [{ validTime: tIso(2), value: 32.1869 }] },
        probabilityOfPrecipitation: { values: [{ validTime: tIso(3), value: 70 }] },
        quantitativePrecipitation: { uom: 'wmoUnit:mm', values: [{ validTime: tIso(3), value: 5.08 }] },
      },
    },
    base,
  );
  assert.equal(wet.hours.length, 12);
  assert.equal(wet.lowF, 59);
  assert.equal(wet.highF, 59);
  assert.equal(wet.maxGustMph, 20);
  assert.equal(wet.maxPopPct, 70);
  assert.equal(wet.rainTotalIn, 0.2);
  assert.match(wet.summary, /^Rain likely around 11:00 AM/);

  const dry = parseNwsForecast({ properties: {} }, base);
  assert.equal(dry.summary, 'Dry next 12 h');
  assert.equal(dry.rainTotalIn, 0);
});

test('deeplink parse, format, validation, and login hash sanitization', () => {
  const bbox = { south: 32.5, north: 35.45, west: -121.0, east: -114.1 };
  const h = formatDeepLink({ view: 'fire', lat: 34.0522, lon: -118.2437, z: 11.2, sel: { layer: 'quakes', id: 'ci12345' } });
  const p = parseDeepLink(h, bbox);
  assert.equal(p.view, 'fire');
  assert.equal(p.lat, 34.052);
  assert.equal(p.lon, -118.244);
  assert.equal(p.z, 11.2);
  assert.deepEqual(p.sel, { layer: 'quakes', id: 'ci12345' });

  const placeOnly = parseDeepLink('#place=7', bbox);
  assert.equal(placeOnly.place, 7);

  const bad = parseDeepLink('#view=evil&lat=999&lon=999&z=99&sel=bad:<script>&place=-1', bbox);
  assert.deepEqual(bad, {});

  assert.equal(sanitizeHashForLogin('#place=2'), '#place=2');
  assert.equal(sanitizeHashForLogin('#javascript:alert(1)'), '');
  assert.equal(sanitizeHashForLogin('#<script>'), '');
});

test('Bark WebCrypto encrypts tap-through url inside AES-256-GCM payload', async () => {
  const key = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
  const plaintext = JSON.stringify({ title: 'Alert', body: 'Nearby', url: 'https://helios.bgarderes.workers.dev/#place=2' });
  const sealed = await encrypt(plaintext, key);
  const raw = Buffer.from(sealed.ciphertext, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, sealed.iv);
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  const decrypted = JSON.parse(Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString('utf8'));
  assert.equal(decrypted.url, 'https://helios.bgarderes.workers.dev/#place=2');
});

test('buildRingTester matches ray-casting across concave polygon and hole', () => {
  const concave: [number, number][] = [
    [-120, 33], [-116, 33], [-116, 35], [-118, 35], [-118, 34], [-119, 34], [-119, 35], [-120, 35], [-120, 33],
  ];
  const ray = (lon: number, lat: number, ring: [number, number][]) => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  const fast = buildRingTester(concave, 16);
  for (let lat = 32.5; lat <= 35.5; lat += 0.13) {
    for (let lon = -120.5; lon <= -115.5; lon += 0.17) {
      assert.equal(fast(lon, lat), ray(lon, lat, concave), `mismatch at ${lon},${lat}`);
    }
  }
});

test('RADAR_PALETTE_U32 and renderForecastRgba32 match RADAR_PALETTE exactly', () => {
  assert.equal(RADAR_PALETTE_U32.length, RADAR_PALETTE.length);
  for (let i = 0; i < RADAR_PALETTE.length; i++) {
    const [r, g, b, a] = RADAR_PALETTE[i];
    assert.equal(RADAR_PALETTE_U32[i], ((a << 24) | (b << 16) | (g << 8) | r) >>> 0);
  }
  const grid = {
    nx: 4,
    ny: 4,
    locate: (lon: number, lat: number): [number, number] => [(lon + 125) / 4, (lat - 31) / 2],
    values: new Float32Array([0, 10, 20, 30, 5, 15, 25, 35, 12, 22, 32, 42, 0, 8, 48, 65]),
  };
  const patch = cropGrid(grid);
  const pal = renderForecastPalette(patch, 40);
  const rgba = renderForecastRgba32(patch, 40);
  assert.equal(rgba.width, pal.width);
  assert.equal(rgba.height, pal.height);
  for (let i = 0; i < pal.pixels.length; i++) {
    assert.equal(rgba.rgba32[i], RADAR_PALETTE_U32[pal.pixels[i]]);
  }

  // Exercise the Lambert CSR RasterPlan path against the fallback reference path.
  const deg = Math.PI / 180;
  const R = 6_371_229;
  const p1 = 38.5 * deg;
  const t = (lat: number) => Math.tan(Math.PI / 4 + lat / 2);
  const n = Math.sin(p1);
  const f = (Math.cos(p1) * t(p1) ** n) / n;
  const lonV = -97.5 * deg;
  const project = (lon: number, lat: number): [number, number] => {
    const rho = (R * f) / t(lat) ** n;
    let d = lon - lonV;
    d -= 2 * Math.PI * Math.round(d / (2 * Math.PI));
    return [rho * Math.sin(n * d), -rho * Math.cos(n * d)];
  };
  const [x0, y0] = project(-126 * deg, 30 * deg);
  const dx = 150_000;
  const dy = 150_000;
  const meta = { sig: 'syn-test', R, n, f, lonV, x0, y0, dx, dy, fullNx: 10, fullNy: 10, cropX0: 0, cropY0: 0 };
  const locate = (lon: number, lat: number): [number, number] => {
    const [px, py] = project(lon * deg, lat * deg);
    return [(px - x0) / dx, (py - y0) / dy];
  };
  const vals = new Float32Array(100);
  for (let i = 0; i < 100; i++) vals[i] = i % 3 === 0 ? 0 : (i * 7) % 68;
  const csrPal = renderForecastPalette({ nx: 10, ny: 10, locate, values: vals, meta }, 60);
  const csrRgba = renderForecastRgba32({ nx: 10, ny: 10, locate, values: vals, meta }, 60);
  const refPal = renderForecastPalette({ nx: 10, ny: 10, locate, values: vals }, 60);
  // Copy csrPal.pixels before any other call reuses the scratch buffer.
  assert.deepEqual(Array.from(csrPal.pixels), Array.from(refPal.pixels));
  assert.ok(csrPal.pixels.some((p) => p > 0));
  for (let i = 0; i < refPal.pixels.length; i++) {
    assert.equal(csrRgba.rgba32[i], RADAR_PALETTE_U32[refPal.pixels[i]]);
  }
});

test('PolledSource snapshotJson and rawJson match JSON.stringify(snapshot())', async () => {
  const emitted: { msg: LayerMessage; raw?: string }[] = [];
  let seq = 0;
  let shouldFail = false;
  const src = new PolledSource(
    {
      id: 'quakes',
      intervalMs: 60_000,
      async fetch() {
        if (shouldFail) throw new Error('boom');
        return { type: 'FeatureCollection', features: [{ type: 'Feature', id: `q${seq}`, geometry: null, properties: {} }] };
      },
    },
    (msg, raw) => emitted.push({ msg, raw }),
    createConsoleLogger('error'),
  );
  await src.pollOnce();
  assert.equal(emitted.length, 1);
  assert.ok(emitted[0].raw);
  assert.equal(emitted[0].raw, JSON.stringify(emitted[0].msg));
  assert.equal(src.snapshotJson(), JSON.stringify(src.snapshot()));

  // Unchanged payload omits data and invalidates cached snapshotJson with new status.
  await src.pollOnce();
  assert.equal(emitted[1].raw, undefined);
  assert.equal(emitted[1].msg.data, undefined);
  assert.equal(src.snapshotJson(), JSON.stringify(src.snapshot()));

  // Error invalidates cache cleanly.
  shouldFail = true;
  await src.pollOnce();
  assert.equal(emitted[2].msg.status.state, 'failed');
  assert.equal(src.snapshotJson(), JSON.stringify(src.snapshot()));
});
