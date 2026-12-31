/**
 * Runtime-neutral Caltrans LCS (lane closures) and CC (chain controls) parsers,
 * shared by the Node server and the browser (when Cloudflare Workers Free streams
 * large raw district JSON files like LA's ~13 MB lcs7 directly to the browser).
 */

export interface LcsEnd {
  [k: string]: string;
}

export interface LcsRecord {
  lcs: {
    index: string;
    location: { travelFlowDirection: string; begin: LcsEnd; end: LcsEnd };
    closure: {
      closureID: string;
      logNumber: string;
      closureTimestamp: {
        closureStartEpoch: string;
        closureEndEpoch: string;
        isClosureEndIndefinite: string;
      };
      facility: string;
      typeOfClosure: string;
      typeOfWork: string;
      durationOfClosure: string;
      estimatedDelay: string;
      lanesClosed: string;
      totalExistingLanes: string;
      code1097: { isCode1097: string; code1097Timestamp: { code1097Epoch: string } };
      code1098: { isCode1098: string };
      code1022: { isCode1022: string };
    };
  };
}

export interface CcRecord {
  cc: {
    index: string;
    location: {
      locationName: string;
      nearbyPlace: string;
      longitude: string;
      latitude: string;
      direction: string;
      route: string;
      county: string;
    };
    inService: string;
    statusData: { status: string; statusDescription: string; statusTimestamp: { statusDate: string; statusTime: string } };
  };
}

const epochMs = (s: string | undefined) => (s && Number(s) > 0 ? Number(s) * 1000 : null);
const round = (n: number) => Math.round(n * 1e5) / 1e5;

export function parseLcsFeatures(d: number, data: LcsRecord[], inArea: (lon: number, lat: number) => boolean, now = Date.now()): unknown[] {
  const out: unknown[] = [];
  for (const rec of data) {
    const l = rec?.lcs;
    const c = l?.closure;
    if (!c) continue;
    if (c.code1097?.isCode1097 !== 'true' || c.code1098?.isCode1098 === 'true' || c.code1022?.isCode1022 === 'true') continue;
    const b = l.location.begin;
    const e = l.location.end;
    const lat = Number(b.beginLatitude);
    const lon = Number(b.beginLongitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat === 0 || !inArea(lon, lat)) continue;
    const endLat = Number(e.endLatitude);
    const endLon = Number(e.endLongitude);
    const ends = c.closureTimestamp.isClosureEndIndefinite === 'true' ? null : epochMs(c.closureTimestamp.closureEndEpoch);
    if (ends && now - ends > 6 * 3_600_000) continue;
    const full = /full/i.test(c.typeOfClosure);
    const id = `lcs-d${d}-${c.closureID}-${c.logNumber}`;
    out.push({
      type: 'Feature',
      id,
      geometry: { type: 'Point', coordinates: [round(lon), round(lat)] },
      properties: {
        id,
        kind: full ? 'full' : 'lane',
        route: b.beginRoute || null,
        direction: l.location.travelFlowDirection || null,
        facility: c.facility || null,
        closureType: c.typeOfClosure || null,
        work: c.typeOfWork || null,
        lanesClosed: Number(c.lanesClosed) || null,
        lanesTotal: Number(c.totalExistingLanes) || null,
        delay: c.estimatedDelay && c.estimatedDelay !== 'Not Reported' ? c.estimatedDelay : null,
        from: [b.beginLocationName, b.beginNearbyPlace].filter(Boolean).join(', ') || null,
        to: [e.endLocationName, e.endNearbyPlace].filter(Boolean).join(', ') || null,
        endCoord: Number.isFinite(endLat) && endLat !== 0 ? [round(endLon), round(endLat)] : null,
        county: b.beginCounty || null,
        setUp: epochMs(c.code1097.code1097Timestamp?.code1097Epoch) ?? epochMs(c.closureTimestamp.closureStartEpoch),
        ends,
        district: d,
      },
    });
  }
  return out;
}

export function parseCcFeatures(d: number, data: CcRecord[], inArea: (lon: number, lat: number) => boolean): unknown[] {
  const out: unknown[] = [];
  for (const rec of data) {
    const c = rec?.cc;
    if (!c || c.inService !== 'true') continue;
    const status = c.statusData?.status?.trim() ?? '';
    if (!/^R-[123]$/.test(status)) continue;
    const lat = Number(c.location.latitude);
    const lon = Number(c.location.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat === 0 || !inArea(lon, lat)) continue;
    const id = `cc-${c.index}`;
    out.push({
      type: 'Feature',
      id,
      geometry: { type: 'Point', coordinates: [round(lon), round(lat)] },
      properties: {
        id,
        kind: 'chains',
        level: status,
        route: c.location.route || null,
        direction: c.location.direction || null,
        from: [c.location.locationName, c.location.nearbyPlace].filter(Boolean).join(', ') || null,
        county: c.location.county || null,
        statusText: c.statusData.statusDescription || null,
        since: `${c.statusData.statusTimestamp?.statusDate ?? ''} ${c.statusData.statusTimestamp?.statusTime ?? ''}`.trim() || null,
        district: d,
      },
    });
  }
  return out;
}

/**
 * Builds a flat Y-slab spatial index over a polygon ring so point-in-polygon
 * checks touch only the ~2–4 edges overlapping `lat` with zero divisions.
 */
export function buildRingTester(ring: (readonly [number, number] | number[])[], bands = 64): (lon: number, lat: number) => boolean {
  const n = ring.length;
  if (n < 4) return () => true;
  let minY = Infinity;
  let maxY = -Infinity;
  let minX = Infinity;
  let maxX = -Infinity;
  const xi = new Float64Array(n);
  const yi = new Float64Array(n);
  const xj = new Float64Array(n);
  const dy = new Float64Array(n);
  const slope = new Float64Array(n);
  const active = new Uint8Array(n);
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const px = ring[i][0];
    const py = ring[i][1];
    const qx = ring[j][0];
    const qy = ring[j][1];
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
    xi[i] = px;
    yi[i] = py;
    xj[i] = qx;
    const d = qy - py;
    dy[i] = d;
    if (d !== 0) {
      active[i] = 1;
      slope[i] = (qx - px) / d;
    }
  }
  const spanY = maxY - minY || 1;
  const invBand = bands / spanY;
  const tmp: number[][] = Array.from({ length: bands }, () => []);
  for (let i = 0; i < n; i++) {
    if (!active[i]) continue;
    const y0 = yi[i];
    const y1 = y0 + dy[i];
    const lo = y0 < y1 ? y0 : y1;
    const hi = y0 < y1 ? y1 : y0;
    const b0 = Math.max(0, Math.min(bands - 1, Math.floor((lo - minY) * invBand)));
    const b1 = Math.max(0, Math.min(bands - 1, Math.floor((hi - minY) * invBand)));
    for (let b = b0; b <= b1; b++) tmp[b].push(i);
  }
  const buckets = tmp.map((arr) => Int32Array.from(arr));

  return (lon: number, lat: number): boolean => {
    if (lat < minY || lat > maxY || lon < minX || lon > maxX) return false;
    let b = Math.floor((lat - minY) * invBand);
    if (b >= bands) b = bands - 1;
    else if (b < 0) b = 0;
    const list = buckets[b];
    let inside = false;
    for (let k = 0; k < list.length; k++) {
      const i = list[k];
      const y0 = yi[i];
      const y1 = y0 + dy[i];
      if ((y0 > lat) !== (y1 > lat) && lon < slope[i] * (lat - y0) + xi[i]) inside = !inside;
    }
    return inside;
  };
}

/** Fast point-in-polygon check used by the browser when parsing raw closure feeds. */
export function makeAreaChecker(bbox: { south: number; north: number; west: number; east: number }, outline?: [number, number][]) {
  const test = outline && outline.length >= 4 ? buildRingTester(outline) : null;
  return (lon: number, lat: number): boolean => {
    if (lat < bbox.south || lat > bbox.north || lon < bbox.west || lon > bbox.east) return false;
    return test ? test(lon, lat) : true;
  };
}
