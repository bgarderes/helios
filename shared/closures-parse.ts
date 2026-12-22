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

/** Simple point-in-polygon check used by the browser when parsing raw closure feeds. */
export function makeAreaChecker(bbox: { south: number; north: number; west: number; east: number }, outline?: [number, number][]) {
  return (lon: number, lat: number): boolean => {
    if (lat < bbox.south || lat > bbox.north || lon < bbox.west || lon > bbox.east) return false;
    if (!outline || outline.length < 4) return true;
    let inside = false;
    for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
      const [xi, yi] = outline[i];
      const [xj, yj] = outline[j];
      if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
}
