/**
 * Minimal GTFS-Realtime decoder: only the VehiclePosition fields this app
 * shows. Protocol Buffers wire format, read by hand so no protobuf library
 * is needed. Spec: https://gtfs.org/documentation/realtime/proto/
 */

export interface RtVehicle {
  entityId: string;
  vehicleId: string | null;
  label: string | null;
  tripId: string | null;
  routeId: string | null;
  directionId: number | null;
  lat: number;
  lon: number;
  bearing: number | null;
  /** Meters per second. */
  speed: number | null;
  /** Epoch seconds. */
  timestamp: number | null;
}

class Reader {
  pos = 0;
  private buf: Uint8Array;
  private view: DataView;
  constructor(buf: Uint8Array) {
    this.buf = buf;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  get done() {
    return this.pos >= this.buf.length;
  }
  varint(): number {
    let result = 0;
    let shift = 0;
    for (;;) {
      if (this.pos >= this.buf.length) throw new Error('truncated varint');
      const b = this.buf[this.pos++];
      // Above 2^53 precision is lost, which is fine for timestamps and ids here.
      result += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) return result;
      shift += 7;
      if (shift > 63) throw new Error('bad varint');
    }
  }
  bytes(): Uint8Array {
    const len = this.varint();
    const end = this.pos + len;
    if (end > this.buf.length) throw new Error('truncated field');
    const out = this.buf.subarray(this.pos, end);
    this.pos = end;
    return out;
  }
  float(): number {
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }
  double(): number {
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }
  skip(wire: number) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.pos += 8;
    else if (wire === 2) this.bytes();
    else if (wire === 5) this.pos += 4;
    else throw new Error(`unsupported wire type ${wire}`);
  }
  /** Iterate fields: calls fn(fieldNumber, wireType) which must consume the value. */
  each(fn: (field: number, wire: number) => boolean | void) {
    while (!this.done) {
      const tag = this.varint();
      const field = Math.floor(tag / 8);
      const wire = tag & 7;
      if (fn(field, wire) !== true) this.skip(wire);
    }
  }
}

const text = new TextDecoder();
const str = (r: Reader) => text.decode(r.bytes());

function trip(buf: Uint8Array, v: RtVehicle) {
  const r = new Reader(buf);
  r.each((f, w) => {
    if (f === 1 && w === 2) return (v.tripId = str(r)), true;
    if (f === 5 && w === 2) return (v.routeId = str(r)), true;
    if (f === 6 && w === 0) return (v.directionId = r.varint()), true;
    return false;
  });
}

function descriptor(buf: Uint8Array, v: RtVehicle) {
  const r = new Reader(buf);
  r.each((f, w) => {
    if (f === 1 && w === 2) return (v.vehicleId = str(r)), true;
    if (f === 2 && w === 2) return (v.label = str(r)), true;
    return false;
  });
}

function position(buf: Uint8Array, v: RtVehicle) {
  const r = new Reader(buf);
  r.each((f, w) => {
    if (w !== 5 && !(w === 1 && f === 4)) return false;
    if (f === 1) return (v.lat = r.float()), true;
    if (f === 2) return (v.lon = r.float()), true;
    if (f === 3) return (v.bearing = r.float()), true;
    if (f === 4) return r.double(), true; // odometer (double): ignored
    if (f === 5) return (v.speed = r.float()), true;
    return false;
  });
}

function vehicle(buf: Uint8Array, entityId: string): RtVehicle | null {
  const v: RtVehicle = {
    entityId, vehicleId: null, label: null, tripId: null, routeId: null, directionId: null,
    lat: NaN, lon: NaN, bearing: null, speed: null, timestamp: null,
  };
  const r = new Reader(buf);
  r.each((f, w) => {
    if (f === 1 && w === 2) return trip(r.bytes(), v), true;
    if (f === 8 && w === 2) return descriptor(r.bytes(), v), true;
    if (f === 2 && w === 2) return position(r.bytes(), v), true;
    if (f === 5 && w === 0) return (v.timestamp = r.varint()), true;
    return false;
  });
  return Number.isFinite(v.lat) && Number.isFinite(v.lon) && (v.lat !== 0 || v.lon !== 0) ? v : null;
}

/** Decode a FeedMessage and return its vehicle positions. */
export function decodeVehiclePositions(data: Uint8Array): { timestamp: number | null; vehicles: RtVehicle[] } {
  const r = new Reader(data);
  const vehicles: RtVehicle[] = [];
  let timestamp: number | null = null;
  r.each((f, w) => {
    if (f === 1 && w === 2) {
      // FeedHeader: timestamp is field 3
      const h = new Reader(r.bytes());
      h.each((hf, hw) => (hf === 3 && hw === 0 ? ((timestamp = h.varint()), true) : false));
      return true;
    }
    if (f === 2 && w === 2) {
      // FeedEntity: id 1, vehicle 4
      const e = new Reader(r.bytes());
      let id = '';
      let vbuf: Uint8Array | null = null;
      e.each((ef, ew) => {
        if (ef === 1 && ew === 2) return (id = str(e)), true;
        if (ef === 4 && ew === 2) return (vbuf = e.bytes()), true;
        return false;
      });
      if (vbuf) {
        const v = vehicle(vbuf, id);
        if (v) vehicles.push(v);
      }
      return true;
    }
    return false;
  });
  return { timestamp, vehicles };
}
