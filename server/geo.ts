/** Small, dependency-free geometry helpers (lon/lat degrees). */
import caClipJson from '../config/ca-clip.json' with { type: 'json' };
import { buildRingTester } from '../shared/closures-parse.ts';
import { area, type BBox } from './config.ts';

export type Position = [number, number] | number[];
export type Ring = Position[];
export interface PolygonGeom {
  type: 'Polygon';
  coordinates: Ring[];
}
export interface MultiPolygonGeom {
  type: 'MultiPolygon';
  coordinates: Ring[][];
}
export type AreaGeom = PolygonGeom | MultiPolygonGeom;

export function inBBox(lon: number, lat: number, b: BBox): boolean {
  return lat >= b.south && lat <= b.north && lon >= b.west && lon <= b.east;
}

/** Ray-casting test against one ring. */
function inRing(lon: number, lat: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function inPolygon(lon: number, lat: number, rings: Ring[]): boolean {
  if (!inRing(lon, lat, rings[0])) return false;
  for (let k = 1; k < rings.length; k++) if (inRing(lon, lat, rings[k])) return false;
  return true;
}

export function polygonsOf(g: AreaGeom): Ring[][] {
  return g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
}

export function bboxOf(g: AreaGeom): BBox {
  const b = { south: 90, north: -90, west: 180, east: -180 };
  for (const poly of polygonsOf(g))
    for (const [x, y] of poly[0]) {
      if (x < b.west) b.west = x;
      if (x > b.east) b.east = x;
      if (y < b.south) b.south = y;
      if (y > b.north) b.north = y;
    }
  return b;
}

export function bboxIntersects(a: BBox, b: BBox): boolean {
  return a.west <= b.east && a.east >= b.west && a.south <= b.north && a.north >= b.south;
}

/** Douglas–Peucker line simplification (iterative). */
export function simplifyRing(ring: Ring, tolerance: number): Ring {
  if (ring.length <= 4) return ring;
  const keep = new Uint8Array(ring.length);
  keep[0] = keep[ring.length - 1] = 1;
  const stack: [number, number][] = [[0, ring.length - 1]];
  const tol2 = tolerance * tolerance;
  while (stack.length) {
    const [s, e] = stack.pop()!;
    const [x1, y1] = ring[s];
    const [x2, y2] = ring[e];
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    let maxD = 0;
    let idx = -1;
    for (let i = s + 1; i < e; i++) {
      const [px, py] = ring[i];
      let t = len2 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const ex = x1 + t * dx - px;
      const ey = y1 + t * dy - py;
      const d = ex * ex + ey * ey;
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (maxD > tol2 && idx > 0) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  const out = ring.filter((_, i) => keep[i]);
  return out.length >= 4 ? out : ring;
}

const round = (n: number) => Math.round(n * 1e5) / 1e5;

/** Simplify every ring and round coordinates to ~1 m to shrink the payload. */
export function simplifyGeom(g: AreaGeom, tolerance: number): AreaGeom {
  const polys = polygonsOf(g)
    .map((rings) => rings.map((r) => simplifyRing(r, tolerance).map(([x, y]) => [round(x), round(y)])))
    .filter((rings) => rings[0].length >= 4);
  return polys.length === 1 ? { type: 'Polygon', coordinates: polys[0] } : { type: 'MultiPolygon', coordinates: polys };
}

// ---------------------------------------------------------------- area clip

const clipPolygon: Ring[] | null =
  area.clipToCalifornia && (caClipJson as { geometry?: PolygonGeom })?.geometry?.coordinates
    ? (caClipJson as { geometry: PolygonGeom }).geometry.coordinates
    : null;
const clipOuterTest = clipPolygon ? buildRingTester(clipPolygon[0]) : null;
const clipHoleTests = clipPolygon ? clipPolygon.slice(1).map((r) => buildRingTester(r)) : [];

/** True when the point is in the area of interest (box, clipped to California where practical). */
export function inArea(lon: number, lat: number): boolean {
  if (!inBBox(lon, lat, area.bbox)) return false;
  if (!clipOuterTest) return true;
  if (!clipOuterTest(lon, lat)) return false;
  for (let k = 0; k < clipHoleTests.length; k++) if (clipHoleTests[k](lon, lat)) return false;
  return true;
}

export const areaClipActive = clipPolygon !== null;

/** Outline of the area actually covered, for drawing on the map. */
export const areaOutline: Ring = clipPolygon
  ? clipPolygon[0]
  : (() => {
      const { south, north, west, east } = area.bbox;
      return [[west, south], [east, south], [east, north], [west, north], [west, south]];
    })();

/** Distance in miles; flat-earth, which is plenty within this area. */
export function miles(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const r = Math.PI / 180;
  return 3958.8 * Math.hypot((lon2 - lon1) * r * Math.cos(((lat1 + lat2) / 2) * r), (lat2 - lat1) * r);
}

/** Miles from a point to the edge of an area; 0 inside it. */
export function milesToArea(lon: number, lat: number, g: AreaGeom): number {
  const kx = Math.cos((lat * Math.PI) / 180);
  let best = Infinity;
  for (const rings of polygonsOf(g)) {
    if (inPolygon(lon, lat, rings)) return 0;
    for (const ring of rings)
      for (let i = 1; i < ring.length; i++) {
        const [ax, ay] = [(ring[i - 1][0] - lon) * kx, ring[i - 1][1] - lat];
        const [dx, dy] = [(ring[i][0] - lon) * kx - ax, ring[i][1] - lat - ay];
        const len2 = dx * dx + dy * dy;
        const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
        best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
      }
  }
  return best * (Math.PI / 180) * 3958.8;
}
