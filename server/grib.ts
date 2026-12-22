/**
 * Just enough GRIB2 to read NOAA's HRRR weather model: one message, a Lambert
 * conformal grid, and simple or complex packing with spatial differencing
 * (data templates 5.0, 5.2 and 5.3). Anything else throws instead of guessing.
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

/** GRIB stores negative numbers as a sign bit and a magnitude. */
const signed16 = (v: number) => (v & 0x8000 ? -(v & 0x7fff) : v);
const signed32 = (v: number) => (v & 0x80000000 ? -(v & 0x7fffffff) : v);

class Bits {
  private buf: Buffer;
  private pos: number;
  constructor(buf: Buffer, byte: number) {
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

function lambert(s: Buffer): Pick<Grid, 'nx' | 'ny' | 'locate'> {
  if (s.readUInt16BE(12) !== 30) throw new Error('GRIB grid is not Lambert conformal');
  if (s[64] !== 0x40) throw new Error('unexpected GRIB scan order');
  const deg = Math.PI / 180;
  const R = 6_371_229; // shape of the earth 6, the only one HRRR uses
  if (s[14] !== 6) throw new Error('unexpected GRIB earth shape');
  const nx = s.readUInt32BE(30);
  const ny = s.readUInt32BE(34);
  const lat1 = (signed32(s.readUInt32BE(38)) / 1e6) * deg;
  const lon1 = (s.readUInt32BE(42) / 1e6) * deg;
  const lonV = (s.readUInt32BE(51) / 1e6) * deg;
  const dx = s.readUInt32BE(55) / 1000;
  const dy = s.readUInt32BE(59) / 1000;
  const p1 = (signed32(s.readUInt32BE(65)) / 1e6) * deg;
  const p2 = (signed32(s.readUInt32BE(69)) / 1e6) * deg;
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

function unpack(s5: Buffer, s7: Buffer): Float32Array {
  const count = s5.readUInt32BE(5);
  const template = s5.readUInt16BE(9);
  if (template !== 0 && template !== 2 && template !== 3) throw new Error(`GRIB packing ${template} is not supported`);
  const ref = s5.readFloatBE(11);
  const e = 2 ** signed16(s5.readUInt16BE(15));
  const d = 10 ** -signed16(s5.readUInt16BE(17));
  const nbits = s5[19];
  const out = new Float32Array(count);
  const bits = new Bits(s7, 5);
  if (template === 0) {
    for (let i = 0; i < count; i++) out[i] = (ref + (nbits ? bits.read(nbits) : 0) * e) * d;
    return out;
  }

  if (s5[22] !== 0) throw new Error('GRIB missing values are not supported');
  const groups = s5.readUInt32BE(31);
  const [widthRef, widthBits] = [s5[35], s5[36]];
  const lengthRef = s5.readUInt32BE(37);
  const lengthInc = s5[41];
  const lastLength = s5.readUInt32BE(42);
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
  let a = first[0] ?? 0; // value two back (order 2)
  let b = first[order - 1] ?? 0; // previous value
  for (let g = 0; g < groups; g++) {
    if (i + lengths[g] > count) throw new Error('GRIB groups do not match the grid');
    for (let k = 0; k < lengths[g]; k++, i++) {
      let v = refs[g] + (widths[g] ? bits.read(widths[g]) : 0);
      if (i < order) v = first[i];
      else if (order === 1) b = v = v + min + b;
      else if (order === 2) {
        v = v + min + 2 * b - a;
        a = b;
        b = v;
      }
      out[i] = (ref + v * e) * d;
    }
  }
  if (i !== count) throw new Error('GRIB groups do not match the grid');
  return out;
}

export function readGrib(buf: Buffer): Grid {
  if (buf.toString('latin1', 0, 4) !== 'GRIB' || buf[7] !== 2) throw new Error('not a GRIB2 message');
  const total = Number(buf.readBigUInt64BE(8));
  if (total > buf.length || buf.toString('latin1', total - 4, total) !== '7777') throw new Error('GRIB message is cut short');
  const section: Record<number, Buffer> = {};
  for (let p = 16; p < total - 4; ) {
    const len = buf.readUInt32BE(p);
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
