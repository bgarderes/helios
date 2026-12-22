/**
 * Generates Helios Home Screen / PWA PNG icons matching `web/public/favicon.svg`
 * using only Node.js built-ins (no extra dependencies).
 *
 * Usage: node scripts/generate-icons.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c >>> 0;
}
function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  const combined = Buffer.concat([t, data]);
  crc.writeUInt32BE(crc32(combined), 0);
  return Buffer.concat([len, combined, crc]);
}
function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width * 4)] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (1 + width * 4) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Segment distance squared on 64x64 viewBox.
function distToSeg(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2)) : 0;
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function quadPoint(x0: number, y0: number, cx: number, cy: number, x1: number, y1: number, t: number): [number, number] {
  const u = 1 - t;
  return [u * u * x0 + 2 * u * t * cx + t * t * x1, u * u * y0 + 2 * u * t * cy + t * t * y1];
}

const horizonSegs: [number, number, number, number][] = [];
for (let i = 0; i < 40; i++) {
  const a = quadPoint(12, 46.5, 32, 37.5, 52, 46.5, i / 40);
  const b = quadPoint(12, 46.5, 32, 37.5, 52, 46.5, (i + 1) / 40);
  horizonSegs.push([a[0], a[1], b[0], b[1]]);
}

const rays: [number, number, number, number][] = [
  [32, 11, 32, 16],
  [15.7, 17.7, 19.2, 21.2],
  [48.3, 17.7, 44.8, 21.2],
  [9.5, 34, 14, 34],
  [50, 34, 54.5, 34],
];

function sampleIcon(x: number, y: number, rounded: boolean): [number, number, number, number] {
  if (rounded) {
    const r = 15;
    const cx = Math.max(r, Math.min(64 - r, x));
    const cy = Math.max(r, Math.min(64 - r, y));
    if (Math.hypot(x - cx, y - cy) > r) return [0, 0, 0, 0];
  }
  const t = Math.max(0, Math.min(1, y / 64));
  // #ffb52e -> #f57200
  let cr = 255 + (245 - 255) * t;
  let cg = 181 + (114 - 181) * t;
  let cb = 46 + (0 - 46) * t;

  let white = false;
  // Rays and horizon (stroke-width 4 => radius 2)
  for (const [x1, y1, x2, y2] of rays) {
    if (distToSeg(x, y, x1, y1, x2, y2) <= 2) {
      white = true;
      break;
    }
  }
  if (!white) {
    for (const [x1, y1, x2, y2] of horizonSegs) {
      if (distToSeg(x, y, x1, y1, x2, y2) <= 2) {
        white = true;
        break;
      }
    }
  }
  // Rising sun dome matching favicon.svg: centered at (32, 35.6), radius 12, clipped above quadratic base.
  if (!white) {
    const sunR = 12;
    const sunCy = 35.6;
    if (Math.hypot(x - 32, y - sunCy) <= sunR) {
      const u = (x - 20.5) / 23;
      if (u >= 0 && u <= 1) {
        const baseY = 38.5 - 5 * u * (1 - u); // q-11.5 -2.5 => peak 1.25 above 38.5
        if (y <= baseY) white = true;
      }
    }
  }
  if (white) {
    cr = 255;
    cg = 255;
    cb = 255;
  }
  return [cr, cg, cb, 255];
}

function render(size: number, rounded: boolean): Buffer {
  const rgba = new Uint8Array(size * size * 4);
  const sub = 3; // 3x3 supersampling
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < sub; sy++) {
        for (let sx = 0; sx < sub; sx++) {
          const ux = ((px + (sx + 0.5) / sub) / size) * 64;
          const uy = ((py + (sy + 0.5) / sub) / size) * 64;
          const [sr, sg, sb, sa] = sampleIcon(ux, uy, rounded);
          r += sr * (sa / 255);
          g += sg * (sa / 255);
          b += sb * (sa / 255);
          a += sa;
        }
      }
      const n = sub * sub;
      const o = (py * size + px) * 4;
      const avgA = a / n;
      if (avgA > 0) {
        rgba[o] = Math.round((r / n) / (avgA / 255));
        rgba[o + 1] = Math.round((g / n) / (avgA / 255));
        rgba[o + 2] = Math.round((b / n) / (avgA / 255));
      }
      rgba[o + 3] = Math.round(avgA);
    }
  }
  return encodePng(size, size, rgba);
}

const outDir = path.resolve(import.meta.dirname, '..', 'web', 'public');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'apple-touch-icon.png'), render(180, false));
fs.writeFileSync(path.join(outDir, 'icon-192.png'), render(192, true));
fs.writeFileSync(path.join(outDir, 'icon-512.png'), render(512, false));
console.log('Generated apple-touch-icon.png, icon-192.png, icon-512.png in', outDir);
