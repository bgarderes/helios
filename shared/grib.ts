/**
 * Runtime-neutral GRIB2 decoder and HRRR rain-radar helpers (zero Node Buffer
 * imports, works identically in Node.js 24, Cloudflare Workers, and browsers).
 *
 * Reads NOAA HRRR Lambert conformal grids with simple or complex packing and
 * spatial differencing (data templates 5.0, 5.2, and 5.3).
 * https://www.nco.ncep.noaa.gov/pmb/docs/grib2/grib2_doc/
 */

export interface Grid {
  nx: number;
  ny: number;
  /** Grid position (column, row; may be fractional) of a point. */
  locate: (lon: number, lat: number) => [number, number];
  /** Row by row from the south-west corner. */
  values: Float32Array;
}

/** Part of the model grid cropped to RAIN_BOX. */
export interface Patch {
  nx: number;
  ny: number;
  locate: (lon: number, lat: number) => [number, number];
  values: Float32Array;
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

class Bits {
  private buf: Uint8Array;
  private pos: number;
  constructor(buf: Uint8Array, byte: number) {
    this.buf = buf;
    this.pos = byte * 8;
  }
  read(n: number): number {
    let out = 0;
    while (n > 0) {
      const byte = this.pos >> 3;
      if (byte >= this.buf.length) throw new Error('GRIB data ends early');
      const free = 8 - (this.pos & 7);
      const take = Math.min(free, n);
      out = out * 2 ** take + ((this.buf[byte] >> (free - take)) & ((1 << take) - 1));
      this.pos += take;
      n -= take;
    }
    return out;
  }
  align(): void {
    this.pos = (this.pos + 7) & ~7;
  }
}

function lambert(s: Uint8Array): Pick<Grid, 'nx' | 'ny' | 'locate'> {
  const v = viewOf(s);
  if (v.getUint16(12, false) !== 30) throw new Error('GRIB grid is not Lambert conformal');
  if (s[64] !== 0x40) throw new Error('unexpected GRIB scan order');
  const deg = Math.PI / 180;
  const R = 6_371_229; // shape of the earth 6, the only one HRRR uses
  if (s[14] !== 6) throw new Error('unexpected GRIB earth shape');
  const nx = v.getUint32(30, false);
  const ny = v.getUint32(34, false);
  const lat1 = (signed32(v.getUint32(38, false)) / 1e6) * deg;
  const lon1 = (signed32(v.getUint32(42, false)) / 1e6) * deg;
  const lonV = (signed32(v.getUint32(51, false)) / 1e6) * deg;
  const dx = v.getUint32(55, false) / 1000;
  const dy = v.getUint32(59, false) / 1000;
  const p1 = (signed32(v.getUint32(65, false)) / 1e6) * deg;
  const p2 = (signed32(v.getUint32(69, false)) / 1e6) * deg;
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
  return {
    nx,
    ny,
    locate(lon, lat) {
      const [x, y] = project(lon * deg, lat * deg);
      return [(x - x0) / dx, (y - y0) / dy];
    },
  };
}

function unpack(s5: Uint8Array, s7: Uint8Array): Float32Array {
  const v5 = viewOf(s5);
  const count = v5.getUint32(5, false);
  const template = v5.getUint16(9, false);
  if (template !== 0 && template !== 2 && template !== 3) throw new Error(`GRIB packing ${template} is not supported`);
  const ref = v5.getFloat32(11, false);
  const e = 2 ** signed16(v5.getUint16(15, false));
  const d = 10 ** -signed16(v5.getUint16(17, false));
  const nbits = s5[19];
  const out = new Float32Array(count);
  const bits = new Bits(s7, 5);
  if (template === 0) {
    for (let i = 0; i < count; i++) out[i] = (ref + (nbits ? bits.read(nbits) : 0) * e) * d;
    return out;
  }

  if (s5[22] !== 0) throw new Error('GRIB missing values are not supported');
  const groups = v5.getUint32(31, false);
  const [widthRef, widthBits] = [s5[35], s5[36]];
  const lengthRef = v5.getUint32(37, false);
  const lengthInc = s5[41];
  const lastLength = v5.getUint32(42, false);
  const lengthBits = s5[46];
  const order = template === 3 ? s5[47] : 0;
  const extra = template === 3 ? s5[48] * 8 : 0;
  if (order > 2) throw new Error('unexpected GRIB differencing');

  const readSigned = () => {
    const v = bits.read(extra);
    const half = 2 ** (extra - 1);
    return v >= half ? -(v - half) : v;
  };
  const first: number[] = [];
  let min = 0;
  if (order && extra) {
    for (let i = 0; i < order; i++) first.push(readSigned());
    min = readSigned();
  }
  const refs = new Float64Array(groups);
  const widths = new Uint8Array(groups);
  const lengths = new Uint32Array(groups);
  for (let g = 0; g < groups; g++) refs[g] = nbits ? bits.read(nbits) : 0;
  bits.align();
  for (let g = 0; g < groups; g++) widths[g] = widthRef + bits.read(widthBits);
  bits.align();
  for (let g = 0; g < groups; g++) lengths[g] = lengthRef + bits.read(lengthBits) * lengthInc;
  lengths[groups - 1] = lastLength;
  bits.align();

  let i = 0;
  let a = first[0] ?? 0;
  let b = first[order - 1] ?? 0;
  for (let g = 0; g < groups; g++) {
    if (i + lengths[g] > count) throw new Error('GRIB groups do not match the grid');
    for (let k = 0; k < lengths[g]; k++, i++) {
      let val = refs[g] + (widths[g] ? bits.read(widths[g]) : 0);
      if (i < order) val = first[i];
      else if (order === 1) b = val = val + min + b;
      else if (order === 2) {
        val = val + min + 2 * b - a;
        a = b;
        b = val;
      }
      out[i] = (ref + val * e) * d;
    }
  }
  if (i !== count) throw new Error('GRIB groups do not match the grid');
  return out;
}

export function readGrib(buf: Uint8Array): Grid {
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
  const grid = lambert(section[3]);
  const values = unpack(section[5], section[7]);
  if (values.length !== grid.nx * grid.ny) throw new Error('GRIB size does not match the grid');
  return { ...grid, values };
}

export function cropGrid(g: Grid, b = RAIN_BOX): Patch {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i <= 40; i++) {
    const lon = b.west + ((b.east - b.west) * i) / 40;
    const lat = b.south + ((b.north - b.south) * i) / 40;
    for (const [x, y] of [g.locate(lon, b.south), g.locate(lon, b.north), g.locate(b.west, lat), g.locate(b.east, lat)]) {
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
  }
  x0 = Math.max(0, Math.floor(x0) - 1);
  y0 = Math.max(0, Math.floor(y0) - 1);
  x1 = Math.min(g.nx - 1, Math.ceil(x1) + 1);
  y1 = Math.min(g.ny - 1, Math.ceil(y1) + 1);
  const nx = x1 - x0 + 1;
  const ny = y1 - y0 + 1;
  const values = new Float32Array(nx * ny);
  for (let y = 0; y < ny; y++) values.set(g.values.subarray((y + y0) * g.nx + x0, (y + y0) * g.nx + x0 + nx), y * nx);
  return {
    nx,
    ny,
    values,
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

const EARTH_R = 6_378_137;
const DEG_RAD = Math.PI / 180;
const mercY = (lat: number) => EARTH_R * Math.log(Math.tan(Math.PI / 4 + (lat * DEG_RAD) / 2));

export function radarBoxHeight(width: number, box = RAIN_BOX): number {
  const x0 = EARTH_R * box.west * DEG_RAD;
  const x1 = EARTH_R * box.east * DEG_RAD;
  return Math.round((width * (mercY(box.north) - mercY(box.south))) / (x1 - x0));
}

export function renderForecastPalette(patch: Patch, width = 900, box = RAIN_BOX): { width: number; height: number; pixels: Uint8Array } {
  const height = radarBoxHeight(width, box);
  const y0 = mercY(box.south);
  const y1 = mercY(box.north);
  const pixels = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const my = y1 - ((y + 0.5) / height) * (y1 - y0);
    const lat = (2 * Math.atan(Math.exp(my / EARTH_R)) - Math.PI / 2) / DEG_RAD;
    for (let x = 0; x < width; x++) {
      const lon = box.west + ((x + 0.5) / width) * (box.east - box.west);
      const val = samplePatch(patch, lon, lat);
      if (val !== null && val >= RADAR_MIN_DBZ) {
        pixels[y * width + x] = 1 + Math.round((Math.min(val, RADAR_MAX_DBZ) - RADAR_MIN_DBZ) / RADAR_STEP);
      }
    }
  }
  return { width, height, pixels };
}
