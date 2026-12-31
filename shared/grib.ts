/**
 * Runtime-neutral GRIB2 decoder and HRRR rain-radar helpers (zero Node Buffer
 * imports, works identically in Node.js 24, Cloudflare Workers, and browsers).
 *
 * Reads NOAA HRRR Lambert conformal grids with simple or complex packing and
 * spatial differencing (data templates 5.0, 5.2, and 5.3).
 * https://www.nco.ncep.noaa.gov/pmb/docs/grib2/grib2_doc/
 *
 * Optimized for real-time decoding and rendering:
 * - 32-bit inline bit-reader with constant-run fast path (`widths[g] === 0`)
 * - Early-exit row cropping (`readGribAndCrop`) skips northern CONUS rows
 * - Separable Lambert projection + cached flat bilinear LUT across forecast hours
 * - Prepacked Uint32 ABGR palette + dry-pixel skip (< 5 dBZ)
 */

export interface GridMeta {
  sig: string;
  R: number;
  n: number;
  f: number;
  lonV: number;
  x0: number;
  y0: number;
  dx: number;
  dy: number;
  fullNx: number;
  fullNy: number;
  cropX0: number;
  cropY0: number;
}

export interface Grid {
  nx: number;
  ny: number;
  /** Grid position (column, row; may be fractional) of a point. */
  locate: (lon: number, lat: number) => [number, number];
  /** Row by row from the south-west corner. */
  values: Float32Array;
  /** Internal projection metadata for fast separable rasterization. */
  meta?: GridMeta;
}

/** Part of the model grid cropped to RAIN_BOX. */
export interface Patch {
  nx: number;
  ny: number;
  locate: (lon: number, lat: number) => [number, number];
  values: Float32Array;
  meta?: GridMeta;
}

/** Wider than the map area, mostly to the west, where the rain comes from. */
export const RAIN_BOX = { west: -125, south: 31, east: -113, north: 37.2 };

export const HRRR_LAST_HOUR = 18;

export const HRRR_FIELDS = {
  reflectivity: { name: 'REFD', level: '1000 m above ground', when: (f: number) => (f ? `${f} hour fcst` : 'anl') },
  temperature: { name: 'TMP', level: '2 m above ground', when: (f: number) => (f ? `${f} hour fcst` : 'anl') },
  gust: { name: 'GUST', level: 'surface', when: (f: number) => (f ? `${f} hour fcst` : 'anl') },
  /** Millimetres in the hour that ends at this forecast hour. */
  rain: { name: 'APCP', level: 'surface', when: (f: number) => `${f - 1}-${f} hour acc fcst` },
} as const;

export type HrrrField = keyof typeof HRRR_FIELDS;

const latin1 = new TextDecoder('latin1');
const ascii = (bytes: Uint8Array, start: number, end: number) => latin1.decode(bytes.subarray(start, end));
const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** GRIB stores negative numbers as a sign bit and a magnitude. */
const signed16 = (v: number) => (v & 0x8000 ? -(v & 0x7fff) : v);
const signed32 = (v: number) => (v & 0x80000000 ? -(v & 0x7fffffff) : v);

function lambert(s: Uint8Array): Pick<Grid, 'nx' | 'ny' | 'locate'> & { meta: GridMeta } {
  const v = viewOf(s);
  if (v.getUint16(12, false) !== 30) throw new Error('GRIB grid is not Lambert conformal');
  if (s[64] !== 0x40) throw new Error('unexpected GRIB scan order');
  const deg = Math.PI / 180;
  const R = 6_371_229; // shape of the earth 6, the only one HRRR uses
  if (s[14] !== 6) throw new Error('unexpected GRIB earth shape');
  const nx = v.getUint32(30, false);
  const ny = v.getUint32(34, false);
  const lat1Raw = signed32(v.getUint32(38, false));
  const lon1Raw = signed32(v.getUint32(42, false));
  const lonVRaw = signed32(v.getUint32(51, false));
  const dxRaw = v.getUint32(55, false);
  const dyRaw = v.getUint32(59, false);
  const p1Raw = signed32(v.getUint32(65, false));
  const p2Raw = signed32(v.getUint32(69, false));
  const lat1 = (lat1Raw / 1e6) * deg;
  const lon1 = (lon1Raw / 1e6) * deg;
  const lonV = (lonVRaw / 1e6) * deg;
  const dx = dxRaw / 1000;
  const dy = dyRaw / 1000;
  const p1 = (p1Raw / 1e6) * deg;
  const p2 = (p2Raw / 1e6) * deg;
  const t = (lat: number) => Math.tan(Math.PI / 4 + lat / 2);
  const n = Math.abs(p1 - p2) < 1e-9 ? Math.sin(p1) : Math.log(Math.cos(p1) / Math.cos(p2)) / Math.log(t(p2) / t(p1));
  const f = (Math.cos(p1) * t(p1) ** n) / n;
  const project = (lon: number, lat: number): [number, number] => {
    const rho = (R * f) / t(lat) ** n;
    let d = lon - lonV;
    d -= 2 * Math.PI * Math.round(d / (2 * Math.PI));
    return [rho * Math.sin(n * d), -rho * Math.cos(n * d)];
  };
  const [x0, y0] = project(lon1, lat1);
  const meta: GridMeta = {
    sig: `${nx},${ny},${lat1Raw},${lon1Raw},${lonVRaw},${dxRaw},${dyRaw},${p1Raw},${p2Raw}`,
    R,
    n,
    f,
    lonV,
    x0,
    y0,
    dx,
    dy,
    fullNx: nx,
    fullNy: ny,
    cropX0: 0,
    cropY0: 0,
  };
  return {
    nx,
    ny,
    meta,
    locate(lon, lat) {
      const [x, y] = project(lon * deg, lat * deg);
      return [(x - x0) / dx, (y - y0) / dy];
    },
  };
}

interface CropRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  fullNx: number;
}

function unpack(s5: Uint8Array, s7: Uint8Array, crop?: CropRect): Float32Array {
  const v5 = viewOf(s5);
  const count = v5.getUint32(5, false);
  const cropNx = crop ? crop.x1 - crop.x0 + 1 : 0;
  const cropNy = crop ? crop.y1 - crop.y0 + 1 : 0;
  const limit = crop ? Math.min(count, (crop.y1 + 1) * crop.fullNx) : count;
  const template = v5.getUint16(9, false);
  if (template !== 0 && template !== 2 && template !== 3) throw new Error(`GRIB packing ${template} is not supported`);
  const ref = v5.getFloat32(11, false);
  const e = 2 ** signed16(v5.getUint16(15, false));
  const d = 10 ** -signed16(v5.getUint16(17, false));
  const scale = e * d;
  const base = ref * d;
  const nbits = s5[19];
  const out = new Float32Array(crop ? cropNx * cropNy : count);

  // Fast 32-bit buffered bit reader (safe for reads up to 24 bits at a time).
  const len = s7.length;
  let bytePos = 5;
  let bitBuf = 0;
  let bitsLeft = 0;
  const readBits = (n: number): number => {
    if (n === 0) return 0;
    if (n > 24) {
      const hi = readBits(n - 24);
      const lo = readBits(24);
      return hi * 16_777_216 + lo;
    }
    while (bitsLeft < n) {
      if (bytePos >= len) throw new Error('GRIB data ends early');
      bitBuf = ((bitBuf << 8) | s7[bytePos++]) >>> 0;
      bitsLeft += 8;
    }
    bitsLeft -= n;
    return (bitBuf >>> bitsLeft) & ((1 << n) - 1);
  };
  const alignBits = () => {
    bitsLeft -= bitsLeft & 7;
  };

  if (template === 0) {
    if (nbits === 0) {
      out.fill(base);
    } else if (crop) {
      const { x0, y0, x1, fullNx } = crop;
      for (let i = 0; i < limit; i++) {
        const val = readBits(nbits);
        const y = (i / fullNx) | 0;
        if (y >= y0) {
          const x = i - y * fullNx;
          if (x >= x0 && x <= x1) out[(y - y0) * cropNx + (x - x0)] = base + val * scale;
        }
      }
    } else {
      for (let i = 0; i < limit; i++) out[i] = base + readBits(nbits) * scale;
    }
    return out;
  }

  if (s5[22] !== 0) throw new Error('GRIB missing values are not supported');
  const groups = v5.getUint32(31, false);
  const widthRef = s5[35];
  const widthBits = s5[36];
  const lengthRef = v5.getUint32(37, false);
  const lengthInc = s5[41];
  const lastLength = v5.getUint32(42, false);
  const lengthBits = s5[46];
  const order = template === 3 ? s5[47] : 0;
  const extra = template === 3 ? s5[48] * 8 : 0;
  if (order > 2) throw new Error('unexpected GRIB differencing');

  const halfExtra = extra ? 2 ** (extra - 1) : 0;
  const readSigned = () => {
    const v = readBits(extra);
    return v >= halfExtra ? -(v - halfExtra) : v;
  };
  let f0 = 0;
  let f1 = 0;
  let min = 0;
  if (order && extra) {
    f0 = readSigned();
    if (order > 1) f1 = readSigned();
    min = readSigned();
  }
  const refs = new Float64Array(groups);
  const widths = new Uint8Array(groups);
  const lengths = new Uint32Array(groups);
  if (nbits) {
    if (nbits <= 24) {
      const m = (1 << nbits) - 1;
      for (let g = 0; g < groups; g++) {
        while (bitsLeft < nbits) {
          if (bytePos >= len) throw new Error('GRIB data ends early');
          bitBuf = ((bitBuf << 8) | s7[bytePos++]) >>> 0;
          bitsLeft += 8;
        }
        bitsLeft -= nbits;
        refs[g] = (bitBuf >>> bitsLeft) & m;
      }
    } else {
      for (let g = 0; g < groups; g++) refs[g] = readBits(nbits);
    }
  }
  alignBits();
  if (widthBits === 0) {
    widths.fill(widthRef);
  } else if (widthBits <= 24) {
    const m = (1 << widthBits) - 1;
    for (let g = 0; g < groups; g++) {
      while (bitsLeft < widthBits) {
        if (bytePos >= len) throw new Error('GRIB data ends early');
        bitBuf = ((bitBuf << 8) | s7[bytePos++]) >>> 0;
        bitsLeft += 8;
      }
      bitsLeft -= widthBits;
      widths[g] = widthRef + ((bitBuf >>> bitsLeft) & m);
    }
  } else {
    for (let g = 0; g < groups; g++) widths[g] = widthRef + readBits(widthBits);
  }
  alignBits();
  if (lengthBits === 0) {
    lengths.fill(lengthRef);
  } else if (lengthBits <= 24) {
    const m = (1 << lengthBits) - 1;
    for (let g = 0; g < groups; g++) {
      while (bitsLeft < lengthBits) {
        if (bytePos >= len) throw new Error('GRIB data ends early');
        bitBuf = ((bitBuf << 8) | s7[bytePos++]) >>> 0;
        bitsLeft += 8;
      }
      bitsLeft -= lengthBits;
      lengths[g] = lengthRef + ((bitBuf >>> bitsLeft) & m) * lengthInc;
    }
  } else {
    for (let g = 0; g < groups; g++) lengths[g] = lengthRef + readBits(lengthBits) * lengthInc;
  }
  lengths[groups - 1] = lastLength;
  alignBits();

  let i = 0;
  let a = f0;
  let b = order > 1 ? f1 : f0;
  const early = crop !== undefined && limit < count;
  const fullNx = crop?.fullNx ?? 0;
  const x0 = crop?.x0 ?? 0;
  const y0 = crop?.y0 ?? 0;
  const x1 = crop?.x1 ?? 0;
  const cropStart = y0 * fullNx;
  let curY = 0;
  let curX = 0;

  for (let g = 0; g < groups; g++) {
    const gl = lengths[g];
    if (i + gl > count) throw new Error('GRIB groups do not match the grid');
    const rg = refs[g];
    const wg = widths[g];
    const mask = wg && wg <= 24 ? (1 << wg) - 1 : 0;
    const stop = i + gl < limit ? i + gl : limit;

    if (crop && order === 2 && i >= 2) {
      const baseDelta = rg + min;
      if (wg === 0 && baseDelta === 0 && a === b) {
        // Constant run (typically >90% of HRRR reflectivity cells): skip/fill in O(rows).
        let rem = stop - i;
        if (i < cropStart) {
          const toY0 = cropStart - i;
          if (rem <= toY0) {
            i = stop;
            curY = (i / fullNx) | 0;
            curX = i - curY * fullNx;
            if (i >= limit) break;
            continue;
          }
          i = cropStart;
          rem -= toY0;
          curY = y0;
          curX = 0;
        }
        const fv = base + b * scale;
        while (rem > 0) {
          const rowRem = fullNx - curX;
          const take = rem < rowRem ? rem : rowRem;
          const rx0 = curX > x0 ? curX : x0;
          const rx1 = curX + take - 1 < x1 ? curX + take - 1 : x1;
          if (rx0 <= rx1) {
            const baseIdx = (curY - y0) * cropNx - x0;
            out.fill(fv, baseIdx + rx0, baseIdx + rx1 + 1);
          }
          rem -= take;
          curX += take;
          if (curX === fullNx) {
            curX = 0;
            curY++;
          }
        }
        i = stop;
      } else if (wg === 0) {
        for (; i < stop; i++) {
          const val = baseDelta + 2 * b - a;
          a = b;
          b = val;
          if (curY >= y0 && curX >= x0 && curX <= x1) out[(curY - y0) * cropNx + (curX - x0)] = base + val * scale;
          if (++curX === fullNx) { curX = 0; curY++; }
        }
      } else if (wg <= 24) {
        if (i < cropStart) {
          const preStop = stop < cropStart ? stop : cropStart;
          for (; i < preStop; i++) {
            while (bitsLeft < wg) {
              if (bytePos >= len) throw new Error('GRIB data ends early');
              bitBuf = ((bitBuf << 8) | s7[bytePos++]) >>> 0;
              bitsLeft += 8;
            }
            bitsLeft -= wg;
            const val = baseDelta + ((bitBuf >>> bitsLeft) & mask) + 2 * b - a;
            a = b;
            b = val;
          }
          curY = (i / fullNx) | 0;
          curX = i - curY * fullNx;
        }
        while (i < stop) {
          const rowStop = i + (fullNx - curX) < stop ? i + (fullNx - curX) : stop;
          if (curX < x0) {
            const skipEnd = i + (x0 - curX) < rowStop ? i + (x0 - curX) : rowStop;
            curX += skipEnd - i;
            for (; i < skipEnd; i++) {
              while (bitsLeft < wg) {
                if (bytePos >= len) throw new Error('GRIB data ends early');
                bitBuf = ((bitBuf << 8) | s7[bytePos++]) >>> 0;
                bitsLeft += 8;
              }
              bitsLeft -= wg;
              const val = baseDelta + ((bitBuf >>> bitsLeft) & mask) + 2 * b - a;
              a = b;
              b = val;
            }
          }
          if (i < rowStop && curX <= x1) {
            const writeEnd = i + (x1 - curX + 1) < rowStop ? i + (x1 - curX + 1) : rowStop;
            let dst = (curY - y0) * cropNx + (curX - x0);
            curX += writeEnd - i;
            for (; i < writeEnd; i++) {
              while (bitsLeft < wg) {
                if (bytePos >= len) throw new Error('GRIB data ends early');
                bitBuf = ((bitBuf << 8) | s7[bytePos++]) >>> 0;
                bitsLeft += 8;
              }
              bitsLeft -= wg;
              const val = baseDelta + ((bitBuf >>> bitsLeft) & mask) + 2 * b - a;
              a = b;
              b = val;
              out[dst++] = base + val * scale;
            }
          }
          if (i < rowStop) {
            curX += rowStop - i;
            for (; i < rowStop; i++) {
              while (bitsLeft < wg) {
                if (bytePos >= len) throw new Error('GRIB data ends early');
                bitBuf = ((bitBuf << 8) | s7[bytePos++]) >>> 0;
                bitsLeft += 8;
              }
              bitsLeft -= wg;
              const val = baseDelta + ((bitBuf >>> bitsLeft) & mask) + 2 * b - a;
              a = b;
              b = val;
            }
          }
          if (curX === fullNx) {
            curX = 0;
            curY++;
          }
        }
      } else {
        for (; i < stop; i++) {
          const val = baseDelta + readBits(wg) + 2 * b - a;
          a = b;
          b = val;
          if (curY >= y0 && curX >= x0 && curX <= x1) out[(curY - y0) * cropNx + (curX - x0)] = base + val * scale;
          if (++curX === fullNx) { curX = 0; curY++; }
        }
      }
    } else if (!crop && order === 2 && i >= 2) {
      const baseDelta = rg + min;
      if (wg === 0 && baseDelta === 0 && a === b) {
        out.fill(base + b * scale, i, stop);
        i = stop;
      } else if (wg === 0) {
        for (; i < stop; i++) {
          const val = baseDelta + 2 * b - a;
          a = b;
          b = val;
          out[i] = base + val * scale;
        }
      } else if (wg <= 24) {
        for (; i < stop; i++) {
          while (bitsLeft < wg) {
            if (bytePos >= len) throw new Error('GRIB data ends early');
            bitBuf = ((bitBuf << 8) | s7[bytePos++]) >>> 0;
            bitsLeft += 8;
          }
          bitsLeft -= wg;
          const val = baseDelta + ((bitBuf >>> bitsLeft) & mask) + 2 * b - a;
          a = b;
          b = val;
          out[i] = base + val * scale;
        }
      } else {
        for (; i < stop; i++) {
          const val = baseDelta + readBits(wg) + 2 * b - a;
          a = b;
          b = val;
          out[i] = base + val * scale;
        }
      }
    } else {
      for (; i < stop; i++) {
        let val = rg + (wg ? readBits(wg) : 0);
        if (i < order) val = i === 0 ? f0 : f1;
        else if (order === 1) b = val = val + min + b;
        else if (order === 2) {
          val = val + min + 2 * b - a;
          a = b;
          b = val;
        }
        if (crop) {
          if (curY >= y0 && curX >= x0 && curX <= x1) out[(curY - y0) * cropNx + (curX - x0)] = base + val * scale;
          if (++curX === fullNx) { curX = 0; curY++; }
        } else {
          out[i] = base + val * scale;
        }
      }
    }
    if (i >= limit) break;
  }
  if (!early && i !== count) throw new Error('GRIB groups do not match the grid');
  return out;
}

function parseSections(buf: Uint8Array): Record<number, Uint8Array> {
  if (ascii(buf, 0, 4) !== 'GRIB' || buf[7] !== 2) throw new Error('not a GRIB2 message');
  const v = viewOf(buf);
  const total = Number(v.getBigUint64(8, false));
  if (total > buf.length || ascii(buf, total - 4, total) !== '7777') throw new Error('GRIB message is cut short');
  const section: Record<number, Uint8Array> = {};
  for (let p = 16; p < total - 4; ) {
    const len = v.getUint32(p, false);
    if (len < 5) throw new Error('bad GRIB section');
    section[buf[p + 4]] = buf.subarray(p, p + len);
    p += len;
  }
  if (!section[3] || !section[5] || !section[7]) throw new Error('GRIB section missing');
  if (section[6] && section[6][5] !== 255) throw new Error('GRIB bitmaps are not supported');
  return section;
}

function boxBounds(grid: Pick<Grid, 'nx' | 'ny' | 'locate'>, b: { west: number; south: number; east: number; north: number }) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i <= 40; i++) {
    const lon = b.west + ((b.east - b.west) * i) / 40;
    const lat = b.south + ((b.north - b.south) * i) / 40;
    for (const [x, y] of [grid.locate(lon, b.south), grid.locate(lon, b.north), grid.locate(b.west, lat), grid.locate(b.east, lat)]) {
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
    }
  }
  return {
    x0: Math.max(0, Math.floor(x0) - 1),
    y0: Math.max(0, Math.floor(y0) - 1),
    x1: Math.min(grid.nx - 1, Math.ceil(x1) + 1),
    y1: Math.min(grid.ny - 1, Math.ceil(y1) + 1),
  };
}

export function readGrib(buf: Uint8Array): Grid {
  const section = parseSections(buf);
  const grid = lambert(section[3]);
  const values = unpack(section[5], section[7]);
  if (values.length !== grid.nx * grid.ny) throw new Error('GRIB size does not match the grid');
  return { ...grid, values };
}

/**
 * Decodes only the rows needed to cover `box` and crops in one pass — skips
 * ~55–65% of the CONUS HRRR grid for Southern California.
 */
export function readGribAndCrop(buf: Uint8Array, b = RAIN_BOX): Patch {
  const section = parseSections(buf);
  const grid = lambert(section[3]);
  const { x0, y0, x1, y1 } = boxBounds(grid, b);
  const values = unpack(section[5], section[7], { x0, y0, x1, y1, fullNx: grid.nx });
  const nx = x1 - x0 + 1;
  const ny = y1 - y0 + 1;
  return {
    nx,
    ny,
    values,
    meta: { ...grid.meta, cropX0: x0, cropY0: y0 },
    locate(lon, lat) {
      const [x, y] = grid.locate(lon, lat);
      return [x - x0, y - y0];
    },
  };
}

export function cropGrid(g: Grid, b = RAIN_BOX): Patch {
  const { x0, y0, x1, y1 } = boxBounds(g, b);
  const nx = x1 - x0 + 1;
  const ny = y1 - y0 + 1;
  const values = new Float32Array(nx * ny);
  for (let y = 0; y < ny; y++) {
    const start = (y + y0) * g.nx + x0;
    values.set(g.values.subarray(start, start + nx), y * nx);
  }
  return {
    nx,
    ny,
    values,
    meta: g.meta ? { ...g.meta, cropX0: x0, cropY0: y0 } : undefined,
    locate(lon, lat) {
      const [x, y] = g.locate(lon, lat);
      return [x - x0, y - y0];
    },
  };
}

/** Value between the four cells around a point, or null outside the patch. */
export function samplePatch(p: Patch, lon: number, lat: number): number | null {
  const [x, y] = p.locate(lon, lat);
  const c = Math.floor(x);
  const r = Math.floor(y);
  if (c < 0 || r < 0 || c + 1 >= p.nx || r + 1 >= p.ny) return null;
  const [fx, fy] = [x - c, y - r];
  const i = r * p.nx + c;
  const v = p.values;
  return (v[i] * (1 - fx) + v[i + 1] * fx) * (1 - fy) + (v[i + p.nx] * (1 - fx) + v[i + p.nx + 1] * fx) * fy;
}

/** NOAA's radar reflectivity color ramp (dBZ). */
const RADAR_COLORS: [number, string][] = [
  [5, '6376a8'], [10, '435e9f'], [15, '5eadcf'], [17.5, '58c2b9'], [20, '52d6a2'], [25, '0ed614'], [30, '0b880f'],
  [35, '095e09'], [40, 'ffe200'], [45, 'ffb100'], [50, 'ff0000'], [60, 'b40000'],
];
export const RADAR_MIN_DBZ = 5;
export const RADAR_MAX_DBZ = 60;
export const RADAR_STEP = 0.5;
const hexRgb = (hex: string) => [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
export const RADAR_PALETTE: [number, number, number, number][] = [[0, 0, 0, 0]];
for (let v = RADAR_MIN_DBZ; v <= RADAR_MAX_DBZ; v += RADAR_STEP) {
  const i = Math.max(1, RADAR_COLORS.findIndex(([d]) => d >= v));
  const [d0, c0] = RADAR_COLORS[i - 1];
  const [d1, c1] = RADAR_COLORS[i];
  const t = (v - d0) / (d1 - d0);
  const [a, b] = [hexRgb(c0), hexRgb(c1)];
  RADAR_PALETTE.push([...a.map((x, k) => Math.round(x + (b[k] - x) * t)), 255] as [number, number, number, number]);
}
/** Little-endian ABGR packed palette for direct Uint32Array canvas ImageData writes. */
export const RADAR_PALETTE_U32 = new Uint32Array(
  RADAR_PALETTE.map(([r, g, b, a]) => ((a << 24) | (b << 16) | (g << 8) | r) >>> 0),
);

const EARTH_R = 6_378_137;
const DEG_RAD = Math.PI / 180;
const mercY = (lat: number) => EARTH_R * Math.log(Math.tan(Math.PI / 4 + (lat * DEG_RAD) / 2));

export function radarBoxHeight(width: number, box = RAIN_BOX): number {
  const x0 = EARTH_R * box.west * DEG_RAD;
  const x1 = EARTH_R * box.east * DEG_RAD;
  return Math.round((width * (mercY(box.north) - mercY(box.south))) / (x1 - x0));
}

interface RasterPlan {
  key: string;
  width: number;
  height: number;
  /**
   * Compressed sparse row (CSR) map from each patch cell `(r * nx + c)` to the
   * output canvas pixels sampling it. Lets rendering skip ~85–99% of dry cells
   * in one sequential pass with zero pixel differences.
   */
  cellOffset: Int32Array;
  pixIdx: Int32Array;
  pixFx: Float32Array;
  pixFy: Float32Array;
  /** Reusable output buffers avoid allocating 2 MB per forecast hour. */
  pixels: Uint8Array;
  rgba32: Uint32Array;
}

const planCache = new Map<string, RasterPlan>();

function getRasterPlan(meta: GridMeta, nx: number, ny: number, width: number, box: typeof RAIN_BOX): RasterPlan {
  const height = radarBoxHeight(width, box);
  const key = `${meta.sig}|${meta.cropX0},${meta.cropY0}|${nx}x${ny}|${width}x${height}|${box.west},${box.south},${box.east},${box.north}`;
  const hit = planCache.get(key);
  if (hit) return hit;

  const y0Merc = mercY(box.south);
  const y1Merc = mercY(box.north);
  const ySpan = y1Merc - y0Merc;
  const lonSpan = box.east - box.west;

  // Separable projection: compute row rho(lat) once per row, col sin/cos once per col.
  const rho = new Float64Array(height);
  for (let y = 0; y < height; y++) {
    const my = y1Merc - ((y + 0.5) / height) * ySpan;
    const lat = 2 * Math.atan(Math.exp(my / EARTH_R)) - Math.PI / 2;
    rho[y] = (meta.R * meta.f) / Math.tan(Math.PI / 4 + lat / 2) ** meta.n;
  }
  const sinA = new Float64Array(width);
  const cosA = new Float64Array(width);
  for (let x = 0; x < width; x++) {
    const lon = (box.west + ((x + 0.5) / width) * lonSpan) * DEG_RAD;
    let d = lon - meta.lonV;
    d -= 2 * Math.PI * Math.round(d / (2 * Math.PI));
    const ang = meta.n * d;
    sinA[x] = Math.sin(ang);
    cosA[x] = Math.cos(ang);
  }

  const total = width * height;
  const cellCount = nx * ny;
  const tmpCell = new Int32Array(total);
  const tmpFx = new Float32Array(total);
  const tmpFy = new Float32Array(total);
  const counts = new Int32Array(cellCount);
  const invDx = 1 / meta.dx;
  const invDy = 1 / meta.dy;
  const { x0, y0, cropX0, cropY0 } = meta;

  let p = 0;
  let validTotal = 0;
  for (let y = 0; y < height; y++) {
    const ry = rho[y];
    for (let x = 0; x < width; x++, p++) {
      const gx = (ry * sinA[x] - x0) * invDx - cropX0;
      const gy = (-ry * cosA[x] - y0) * invDy - cropY0;
      const c = Math.floor(gx);
      const r = Math.floor(gy);
      if (c < 0 || r < 0 || c + 1 >= nx || r + 1 >= ny) {
        tmpCell[p] = -1;
        continue;
      }
      const cell = r * nx + c;
      tmpCell[p] = cell;
      tmpFx[p] = gx - c;
      tmpFy[p] = gy - r;
      counts[cell]++;
      validTotal++;
    }
  }

  const cellOffset = new Int32Array(cellCount + 1);
  for (let i = 0; i < cellCount; i++) cellOffset[i + 1] = cellOffset[i] + counts[i];
  const cursor = cellOffset.slice(0, cellCount);
  const pixIdx = new Int32Array(validTotal);
  const pixFx = new Float32Array(validTotal);
  const pixFy = new Float32Array(validTotal);
  for (let p2 = 0; p2 < total; p2++) {
    const cell = tmpCell[p2];
    if (cell < 0) continue;
    const dst = cursor[cell]++;
    pixIdx[dst] = p2;
    pixFx[dst] = tmpFx[p2];
    pixFy[dst] = tmpFy[p2];
  }

  if (planCache.size >= 4) {
    const oldest = planCache.keys().next().value;
    if (oldest) planCache.delete(oldest);
  }
  const plan: RasterPlan = {
    key,
    width,
    height,
    cellOffset,
    pixIdx,
    pixFx,
    pixFy,
    pixels: new Uint8Array(total),
    rgba32: new Uint32Array(total),
  };
  planCache.set(key, plan);
  return plan;
}

const INV_STEP = 1 / RADAR_STEP;

export function renderForecastPalette(patch: Patch, width = 900, box = RAIN_BOX): { width: number; height: number; pixels: Uint8Array } {
  const height = radarBoxHeight(width, box);
  const v = patch.values;
  const nx = patch.nx;
  const ny = patch.ny;

  if (patch.meta) {
    const { cellOffset, pixIdx, pixFx, pixFy, pixels } = getRasterPlan(patch.meta, nx, ny, width, box);
    pixels.fill(0);
    for (let r = 0; r < ny - 1; r++) {
      const row = r * nx;
      for (let c = 0; c < nx - 1; c++) {
        const i = row + c;
        const a = v[i];
        const b = v[i + 1];
        const cc = v[i + nx];
        const d = v[i + nx + 1];
        if (a < RADAR_MIN_DBZ && b < RADAR_MIN_DBZ && cc < RADAR_MIN_DBZ && d < RADAR_MIN_DBZ) continue;
        const s = cellOffset[i];
        const e = cellOffset[i + 1];
        for (let k = s; k < e; k++) {
          const fx = pixFx[k];
          const fy = pixFy[k];
          const val = (a * (1 - fx) + b * fx) * (1 - fy) + (cc * (1 - fx) + d * fx) * fy;
          if (val >= RADAR_MIN_DBZ) {
            const clamped = val > RADAR_MAX_DBZ ? RADAR_MAX_DBZ : val;
            pixels[pixIdx[k]] = 1 + Math.round((clamped - RADAR_MIN_DBZ) * INV_STEP);
          }
        }
      }
    }
    return { width, height, pixels };
  }

  const pixels = new Uint8Array(width * height);
  // Fallback for synthetic patches without Lambert metadata.
  const y0 = mercY(box.south);
  const y1 = mercY(box.north);
  for (let y = 0; y < height; y++) {
    const my = y1 - ((y + 0.5) / height) * (y1 - y0);
    const lat = (2 * Math.atan(Math.exp(my / EARTH_R)) - Math.PI / 2) / DEG_RAD;
    for (let x = 0; x < width; x++) {
      const lon = box.west + ((x + 0.5) / width) * (box.east - box.west);
      const val = samplePatch(patch, lon, lat);
      if (val !== null && val >= RADAR_MIN_DBZ) {
        pixels[y * width + x] = 1 + Math.round((Math.min(val, RADAR_MAX_DBZ) - RADAR_MIN_DBZ) * INV_STEP);
      }
    }
  }
  return { width, height, pixels };
}

/** Direct Uint32 ABGR render using reusable typed buffers (copy immediately to ImageData). */
export function renderForecastRgba32(patch: Patch, width = 900, box = RAIN_BOX): { width: number; height: number; rgba32: Uint32Array } {
  const height = radarBoxHeight(width, box);
  const v = patch.values;
  const nx = patch.nx;
  const ny = patch.ny;

  if (patch.meta) {
    const { cellOffset, pixIdx, pixFx, pixFy, rgba32 } = getRasterPlan(patch.meta, nx, ny, width, box);
    rgba32.fill(0);
    for (let r = 0; r < ny - 1; r++) {
      const row = r * nx;
      for (let c = 0; c < nx - 1; c++) {
        const i = row + c;
        const a = v[i];
        const b = v[i + 1];
        const cc = v[i + nx];
        const d = v[i + nx + 1];
        if (a < RADAR_MIN_DBZ && b < RADAR_MIN_DBZ && cc < RADAR_MIN_DBZ && d < RADAR_MIN_DBZ) continue;
        const s = cellOffset[i];
        const e = cellOffset[i + 1];
        for (let k = s; k < e; k++) {
          const fx = pixFx[k];
          const fy = pixFy[k];
          const val = (a * (1 - fx) + b * fx) * (1 - fy) + (cc * (1 - fx) + d * fx) * fy;
          if (val >= RADAR_MIN_DBZ) {
            const clamped = val > RADAR_MAX_DBZ ? RADAR_MAX_DBZ : val;
            rgba32[pixIdx[k]] = RADAR_PALETTE_U32[1 + Math.round((clamped - RADAR_MIN_DBZ) * INV_STEP)];
          }
        }
      }
    }
    return { width, height, rgba32 };
  }

  const rgba32 = new Uint32Array(width * height);
  const { pixels } = renderForecastPalette(patch, width, box);
  for (let i = 0; i < pixels.length; i++) {
    if (pixels[i]) rgba32[i] = RADAR_PALETTE_U32[pixels[i]];
  }
  return { width, height, rgba32 };
}
