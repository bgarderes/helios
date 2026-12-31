/**
 * Insights worked out from the data already on the map: what matters now,
 * what is near a place, and which events may be related. Pure functions (no
 * DOM, no requests), so they can be run and checked outside the browser.
 */
import type { FC } from './layers/base';
import type { LayerId } from './ui/layers';

export type LonLat = [number, number];
export type Data = Partial<Record<LayerId, FC>>;
type Props = Record<string, unknown>;

export interface Place {
  id: number;
  name: string;
  kind: 'home' | 'work' | 'other';
  address: string | null;
  lon: number;
  lat: number;
  /** The position is a best guess (e.g. mid-street). */
  approx: boolean;
}

export interface Baseline {
  id: string;
  label: string;
  now: number;
  normal: number | null;
  days: number;
  daysNeeded: number;
  unusual: boolean;
}

export interface MapEvent {
  /** Unique across layers. */
  key: string;
  layer: LayerId;
  /** Feature to open, or null when there is none (e.g. a baseline). */
  featureId: string | number | null;
  title: string;
  sub: string;
  /** Null for areas and things without a spot. */
  at: LonLat | null;
  /** Area events: the shape, to test whether it covers a place. */
  area?: GeoJSON.Geometry;
  time: number | null;
  /** Higher is more important. NOW_MIN and up makes the Now list. */
  score: number;
}

export const NOW_MIN = 30;
const NOW_MAX = 10;
/** No more than this many of one layer, so one busy source cannot fill the list. */
const NOW_PER_LAYER = 3;
export const PLACE_RADIUS_MI = 10;
const HOUR = 3_600_000;

// ---------------------------------------------------------------- geometry

export function miles(a: LonLat, b: LonLat): number {
  const r = Math.PI / 180;
  const x = (b[0] - a[0]) * r * Math.cos(((a[1] + b[1]) / 2) * r);
  const y = (b[1] - a[1]) * r;
  return 3958.8 * Math.hypot(x, y);
}

export const fmtMiles = (d: number) => (d < 0.1 ? 'right here' : `${d < 10 ? d.toFixed(1) : Math.round(d)} mi`);

function inRing([lon, lat]: LonLat, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const geomBboxCache = new WeakMap<GeoJSON.Geometry, [number, number, number, number]>();
function geomBbox(g: GeoJSON.Geometry): [number, number, number, number] | null {
  if (g.type !== 'Polygon' && g.type !== 'MultiPolygon') return null;
  const hit = geomBboxCache.get(g);
  if (hit) return hit;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  for (const rings of polys) {
    const outer = rings[0];
    if (!outer) continue;
    for (let i = 0; i < outer.length; i++) {
      const x = outer[i][0];
      const y = outer[i][1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  const b: [number, number, number, number] = [minX, minY, maxX, maxY];
  geomBboxCache.set(g, b);
  return b;
}

export function covers(g: GeoJSON.Geometry | null | undefined, p: LonLat): boolean {
  if (!g || (g.type !== 'Polygon' && g.type !== 'MultiPolygon')) return false;
  const b = geomBbox(g);
  if (b && (p[0] < b[0] || p[0] > b[2] || p[1] < b[1] || p[1] > b[3])) return false;
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  return polys.some((rings) => inRing(p, rings[0]) && !rings.slice(1).some((h) => inRing(p, h)));
}

/** Miles from a point to the edge of an area; 0 inside it. */
function milesToArea(g: GeoJSON.Geometry | undefined, p: LonLat): number {
  if (!g || (g.type !== 'Polygon' && g.type !== 'MultiPolygon')) return Infinity;
  if (covers(g, p)) return 0;
  const b = geomBbox(g);
  const kx = Math.cos((p[1] * Math.PI) / 180);
  if (b) {
    const dx = p[0] < b[0] ? b[0] - p[0] : p[0] > b[2] ? p[0] - b[2] : 0;
    const dy = p[1] < b[1] ? b[1] - p[1] : p[1] > b[3] ? p[1] - b[3] : 0;
    if (Math.hypot(dx * kx, dy) * (Math.PI / 180) * 3958.8 > 25) return Infinity;
  }
  let best = Infinity;
  for (const ring of (g.type === 'Polygon' ? [g.coordinates] : g.coordinates).flat())
    for (let i = 1; i < ring.length; i++) {
      const [ax, ay] = [(ring[i - 1][0] - p[0]) * kx, ring[i - 1][1] - p[1]];
      const [dx, dy] = [(ring[i][0] - p[0]) * kx - ax, ring[i][1] - p[1] - ay];
      const len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
  return best * (Math.PI / 180) * 3958.8;
}

const pointOf = (f: GeoJSON.Feature): LonLat | null => (f.geometry?.type === 'Point' ? (f.geometry.coordinates as LonLat) : null);
const num = (v: unknown): number | null => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const int = (n: number) => Math.round(n).toLocaleString('en-US');
const features = (data: Data, id: LayerId) => data[id]?.features ?? [];

function ago(t: number, now: number): string {
  const min = Math.max(0, Math.round((now - t) / 60_000));
  return min < 90 ? `${min} min ago` : min < 48 * 60 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} d ago`;
}

// ---------------------------------------------------------------- events

const alertEndFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', hour: 'numeric', minute: '2-digit' });
const alertEndCache = new Map<number, string>();
function formatAlertEnd(ts: number): string {
  const hit = alertEndCache.get(ts);
  if (hit !== undefined) return hit;
  const s = `until ${alertEndFmt.format(ts)}`;
  if (alertEndCache.size > 256) alertEndCache.clear();
  alertEndCache.set(ts, s);
  return s;
}

/** Every event on the map with a score. Includes small ones, which only matter near a place. */
export function collectEvents(data: Data, now: number): MapEvent[] {
  const out: MapEvent[] = [];
  const add = (layer: LayerId, f: GeoJSON.Feature, e: Pick<MapEvent, 'title' | 'sub' | 'time' | 'score'>) => {
    const id = (f.properties as Props).id as string;
    out.push({ key: `${layer}:${id}`, layer, featureId: id, at: pointOf(f), ...(f.geometry && f.geometry.type !== 'Point' ? { area: f.geometry } : {}), ...e });
  };

  for (const f of features(data, 'calfire')) {
    const p = f.properties as Props;
    if (!p.active) continue;
    const acres = num(p.acres);
    const contained = num(p.contained);
    const size = [acres === null ? 'Size not given' : `${int(acres)} acres`, contained === null ? null : `${int(contained)}% contained`].filter(Boolean).join(', ');
    // A contained fire stays listed for days: less urgent.
    add('calfire', f, { title: String(p.name), sub: size, time: num(p.started), score: 80 + 5 * Math.log10(Math.max(1, acres ?? 1)) - (contained ?? 0) * 0.45 });
  }

  const EVAC: Record<string, number> = { order: 97, shelter: 95, warning: 88, other: 50 };
  for (const f of features(data, 'evac')) {
    const p = f.properties as Props;
    if (p.stale) continue;
    add('evac', f, { title: String(p.status), sub: [p.zone ? `Zone ${p.zone}` : null, p.county ? `${p.county} County` : null, p.event].filter(Boolean).join(', '), time: num(p.edited), score: EVAC[String(p.level)] ?? 50 });
  }
  // Too low for the Now list, where CAL FIRE has the same fire; shown near a place.
  for (const f of features(data, 'perimeters')) {
    const p = f.properties as Props;
    if (!p.active) continue;
    add('perimeters', f, { title: `${p.name}: ${p.planned ? 'planned burn' : 'mapped fire edge'}`, sub: num(p.acres) === null ? 'Size not given' : `${int(num(p.acres)!)} acres`, time: num(p.mapped), score: 10 });
  }

  // One fire covers several satellite pixels: keep the strongest of each spot.
  const spots = new Map<unknown, GeoJSON.Feature>();
  for (const f of features(data, 'fires')) {
    const p = f.properties as Props;
    if (p.verdict !== 'likely') continue; // official ones are already listed by CAL FIRE
    const top = spots.get(p.spot);
    if (!top || Number(p.frp) > Number(top.properties!.frp)) spots.set(p.spot, f);
  }
  for (const f of spots.values()) {
    const p = f.properties as Props;
    const t = num(p.time);
    add('fires', f, { title: 'Likely fire seen by satellite', sub: `${int(Number(p.spotFrp))} MW${t ? `, ${ago(t, now)}` : ''}`, time: t, score: 70 - (t ? (now - t) / HOUR : 12) * 1.5 });
  }

  for (const f of features(data, 'quakes')) {
    const p = f.properties as Props;
    const mag = num(p.mag);
    const t = num(p.time);
    if (mag === null || t === null || now - t > 24 * HOUR) continue;
    add('quakes', f, { title: `M${mag.toFixed(1)} earthquake`, sub: `${p.place ?? 'Location on map'}, ${ago(t, now)}`, time: t, score: 45 + (mag - 2.5) * 25 - ((now - t) / HOUR) * 1.5 });
  }

  for (const f of features(data, 'incidents')) {
    const p = f.properties as Props;
    const t = num(p.time);
    const hours = t ? (now - t) / HOUR : 3;
    const type = String(p.type ?? '');
    const base = /fatal/i.test(type) ? 75 : p.kind === 'closure' ? 62 : p.kind === 'fire' ? 56 : p.major ? 60 : p.kind === 'collision' ? 20 : p.kind === 'other' ? 5 : 15;
    add('incidents', f, { title: type || 'CHP incident', sub: `${p.location ?? ''}${t ? `, ${ago(t, now)}` : ''}`, time: t, score: base - hours * 8 });
  }

  for (const f of features(data, 'closures')) {
    const p = f.properties as Props;
    const route = p.route ? String(p.route) : 'Road';
    if (p.kind === 'chains') add('closures', f, { title: `${route}: chains required`, sub: [p.level, p.from].filter(Boolean).join(', '), time: null, score: 46 });
    else {
      const full = p.kind === 'full';
      // Ramp closures happen every night; a closed freeway does not.
      const main = full && /mainline|freeway|conv/i.test(String(p.facility ?? ''));
      add('closures', f, { title: `${route}: ${full ? 'full' : 'lane'} closure`, sub: [p.facility, p.from].filter(Boolean).join(', '), time: num(p.setUp), score: main ? 44 : full ? 22 : 10 });
    }
  }

  for (const f of features(data, 'outages')) {
    const p = f.properties as Props;
    const n = num(p.customers) ?? 0;
    const water = p.kind === 'water';
    const what = water ? 'Water outage' : p.kind === 'planned' ? 'Planned power work' : 'Power outage';
    const score = p.kind === 'planned' ? 8 : n ? 30 + 24 * Math.log10(n / 400) : 10;
    add('outages', f, { title: what, sub: [n ? `${int(n)} customers` : 'Size not given', p.place ?? (p.county ? `${p.county} County` : null)].filter(Boolean).join(', '), time: num(p.start), score });
  }

  const SEVERITY: Record<string, number> = { Extreme: 98, Severe: 82, Moderate: 48, Minor: 26 };
  for (const f of features(data, 'alerts')) {
    const p = f.properties as Props;
    const ends = Date.parse(String(p.ends ?? p.expires));
    const until = Number.isFinite(ends) ? formatAlertEnd(ends) : '';
    const where = String(p.areaDesc ?? '').split(';')[0];
    add('alerts', f, { title: String(p.event), sub: [where, until].filter(Boolean).join(', '), time: Date.parse(String(p.onset)) || null, score: SEVERITY[String(p.severity)] ?? 25 });
  }

  for (const f of features(data, 'air')) {
    const p = f.properties as Props;
    const aqi = num(p.aqi);
    if (aqi === null) continue;
    add('air', f, { title: `Air quality index ${aqi}`, sub: String(p.name), time: num(p.time), score: aqi > 100 ? 42 + (aqi - 100) / 4 : 0 });
  }

  for (const f of features(data, 'smoke')) {
    const p = f.properties as Props;
    const end = num(p.end);
    if (end === null || now - end > 12 * HOUR) continue; // drifted on since
    add('smoke', f, { title: `${String(p.density)[0].toUpperCase()}${String(p.density).slice(1)} smoke overhead`, sub: end ? `Last seen ${ago(end, now)}` : '', time: end, score: p.density === 'heavy' ? 44 : p.density === 'medium' ? 32 : 5 });
  }

  const FLOOD: Record<string, [string, number]> = { action: ['near flood stage', 38], minor: ['minor flooding', 64], moderate: ['moderate flooding', 80], major: ['major flooding', 94] };
  for (const f of features(data, 'rivers')) {
    const p = f.properties as Props;
    const flood = FLOOD[String(p.flood)];
    if (!flood || p.doubtful) continue;
    add('rivers', f, { title: `${p.name}: ${flood[0]}`, sub: `Level ${num(p.levelFt)?.toFixed(1) ?? '?'} ft, ${ago(Number(p.time), now)}`, time: num(p.time), score: flood[1] });
  }

  // 40 and 58 mph are about where the Weather Service starts wind advisories and severe warnings.
  for (const f of features(data, 'wind')) {
    const p = f.properties as Props;
    const top = Math.max(num(p.mph) ?? 0, num(p.gustMph) ?? 0);
    if (top < 40) continue;
    add('wind', f, { title: `Gusts of ${top} mph`, sub: `${p.name}, ${ago(Number(p.time), now)}`, time: num(p.time), score: Math.min(85, 34 + (top - 40) * 1.3) });
  }

  for (const f of features(data, 'buoys')) {
    const p = f.properties as Props;
    const wave = num(p.waveFt);
    if (wave === null || wave < 8) continue;
    add('buoys', f, { title: `Waves of ${Math.round(wave)} ft`, sub: `${p.name}, ${ago(Number(p.time), now)}`, time: num(p.time), score: Math.min(75, 32 + (wave - 8) * 4) });
  }

  for (const f of features(data, 'flights')) {
    const p = f.properties as Props;
    if (!['7500', '7600', '7700'].includes(String(p.squawk))) continue;
    add('flights', f, { title: `Aircraft emergency code ${p.squawk}`, sub: String(p.callsign ?? p.id), time: now, score: 86 });
  }

  for (const f of features(data, 'trains')) {
    const p = f.properties as Props;
    const late = num(p.delayMin) ?? 0;
    if (late < 30) continue;
    add('trains', f, { title: `${p.operator ?? 'Train'} ${p.number ?? ''} is ${int(late)} min late`, sub: String(p.route ?? ''), time: now, score: Math.min(50, 28 + late / 10) });
  }
  return out;
}

export interface NowItem extends MapEvent {
  /** Set when it is close to, or covers, a saved place. */
  near?: string;
}

/** The few things that matter most, most important first. */
export function rankNow(events: MapEvent[], places: Place[], baselines: Baseline[], now: number): NowItem[] {
  const items: NowItem[] = events.map((e) => {
    let best: { name: string; d: number } | null = null;
    for (const p of places) {
      const here: LonLat = [p.lon, p.lat];
      const d = e.at ? miles(here, e.at) : covers(e.area, here) ? 0 : Infinity;
      if (d <= PLACE_RADIUS_MI && (!best || d < best.d)) best = { name: p.name, d };
    }
    // Being close only lifts things that already matter a little.
    if (!best || e.score < 15) return e;
    return { ...e, score: e.score + 22 * (1 - best.d / (PLACE_RADIUS_MI * 1.5)), near: e.at ? (best.d < 0.1 ? `Right by ${best.name}` : `${fmtMiles(best.d)} from ${best.name}`) : `Covers ${best.name}` };
  });
  for (const b of baselines) {
    if (!b.unusual || b.normal === null) continue;
    const times = b.normal > 0 ? `${(b.now / b.normal).toFixed(1)}× normal for this hour` : 'Well above normal for this hour';
    items.push({ key: `baseline:${b.id}`, layer: b.id === 'powerOut' ? 'outages' : 'incidents', featureId: null, title: `${b.label}: ${int(b.now)}`, sub: times, at: null, time: now, score: 64 });
  }
  items.sort((a, b) => b.score - a.score);

  const perLayer = new Map<string, number>();
  const titles = new Set<string>();
  const out: NowItem[] = [];
  for (const i of items) {
    if (i.score < NOW_MIN || out.length >= NOW_MAX) break;
    // The same alert is often issued once per office, and one chain control has many checkpoints.
    const dup = i.layer === 'alerts' || i.layer === 'closures' || i.layer === 'smoke' || i.layer === 'air' ? `${i.layer}:${i.layer === 'air' ? '' : i.title}` : i.key;
    const n = perLayer.get(i.layer) ?? 0;
    if (titles.has(dup) || n >= NOW_PER_LAYER) continue;
    titles.add(dup);
    perLayer.set(i.layer, n + 1);
    out.push(i);
  }
  return out;
}

// ---------------------------------------------------------------- near a place

export interface NearEvent extends MapEvent {
  miles: number;
}

/** Events around a place, closest first. Big fires count from further away. */
export function eventsNear(events: MapEvent[], at: LonLat): NearEvent[] {
  return events
    .flatMap((e) => {
      // Scores fall with age: at zero it is old or trivial (a finished chore, a tiny quake).
      if (e.score <= 0 || e.layer === 'air' || e.layer === 'flights' || e.layer === 'trains') return [];
      const d = e.at ? miles(at, e.at) : e.layer === 'evac' || e.layer === 'perimeters' ? milesToArea(e.area, at) : covers(e.area, at) ? 0 : Infinity;
      return d <= (e.layer === 'calfire' || e.layer === 'fires' || e.layer === 'perimeters' ? 25 : PLACE_RADIUS_MI) ? [{ ...e, miles: d }] : [];
    })
    .sort((a, b) => a.miles - b.miles);
}

export interface Nearby<T = Props> {
  id: string;
  miles: number;
  props: T;
}

export function nearest(data: Data, layer: LayerId, at: LonLat, maxMiles: number, count: number): Nearby[] {
  return features(data, layer)
    .flatMap((f) => {
      const p = pointOf(f);
      const d = p ? miles(at, p) : Infinity;
      return d <= maxMiles ? [{ id: String(f.properties!.id), miles: d, props: f.properties as Props }] : [];
    })
    .sort((a, b) => a.miles - b.miles)
    .slice(0, count);
}

// ---------------------------------------------------------------- possibly related

export interface Related {
  event: MapEvent;
  why: string;
}

const isPowerCut = (e: MapEvent) => e.layer === 'outages' && e.title === 'Power outage';
const isCrash = (e: MapEvent) => e.layer === 'incidents' && /collision|hit and run/i.test(e.title);
const isFire = (e: MapEvent) => e.layer === 'calfire' || e.layer === 'fires' || (e.layer === 'incidents' && /fire/i.test(e.title));

/** Why b may be related to a, or null. Being near in place and time is a hint, never proof. */
function link(a: MapEvent, b: MapEvent): string | null {
  if (!a.at) return null;
  if (!b.at) {
    const windy = b.layer === 'alerts' && /wind|storm|red flag/i.test(b.title);
    const started = b.time !== null && a.time !== null && a.time >= b.time - HOUR;
    return windy && (isPowerCut(a) || isFire(a)) && started && covers(b.area, a.at) ? 'In effect here when it started' : null;
  }
  const d = miles(a.at, b.at);
  const gap = a.time !== null && b.time !== null ? (a.time - b.time) / 60_000 : null; // minutes a came after b
  const far = fmtMiles(d) === 'right here' ? 'at the same spot' : `${fmtMiles(d)} away`;
  const pair = (x: (e: MapEvent) => boolean, y: (e: MapEvent) => boolean) => (x(a) && y(b)) || (x(b) && y(a));

  // Outage first after the quake or the crash, not before it.
  const after = (first: (e: MapEvent) => boolean) => (gap === null ? false : isPowerCut(a) && first(b) ? gap >= -5 && gap <= 90 : isPowerCut(b) && first(a) ? gap <= 5 && gap >= -90 : false);
  const bigQuake = (e: MapEvent) => e.layer === 'quakes' && Number(/^M(-?[\d.]+)/.exec(e.title)?.[1]) >= 3.5;
  if (after(bigQuake) && d <= 30) return `The outage began within 90 min of the quake, ${far}`;
  if (after(isCrash) && d <= 0.7) return `The outage began within 90 min of the crash, ${far}`;
  if (pair(isPowerCut, (e) => e.layer === 'calfire' || e.layer === 'fires') && d <= 5) return `Fire and outage ${far}`;
  if (pair(isCrash, (e) => e.layer === 'closures' && !/chains/.test(e.title)) && d <= 0.5) return `Crash and closure ${far}`;
  if (a.layer !== b.layer && isFire(a) && isFire(b) && d <= 3) return `Both report fire, ${far}`;
  return null;
}

export function relatedTo(event: MapEvent, all: MapEvent[]): Related[] {
  return all
    .flatMap((e) => {
      const why = e.key === event.key ? null : link(event, e);
      return why ? [{ event: e, why }] : [];
    })
    .sort((a, b) => b.event.score - a.event.score)
    .slice(0, 4);
}
