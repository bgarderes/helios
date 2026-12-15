/**
 * Weighs each satellite heat spot against other evidence. Nothing here proves
 * a fire; it sorts spots into "official incident", "fire likely", "fixed
 * heat source" and "unconfirmed", and keeps the evidence for the drawer.
 *
 * Rules, checked against 5 days of real detections (2026-12-15): refineries,
 * landfills and cement plants were hot on 3-5 days at under 3 MW and never
 * seen by GOES; open burning showed up once and GOES tracked it for hours.
 */
import { inPolygon } from './geo.ts';
import { densityRank, type Density, type GoesPoint, type Plume } from './sources/smoke.ts';
import type { AirSite } from './sources/air.ts';
import type { Incident } from './sources/calfire.ts';

export interface Detection {
  lon: number;
  lat: number;
  time: number;
  frp: number;
}
/** null: that source could not be read, as opposed to "saw nothing". */
export interface Evidence {
  goes: GoesPoint[] | null;
  plumes: Plume[] | null;
  air: AirSite[] | null;
  incidents: Incident[] | null;
}
export type Verdict = 'official' | 'likely' | 'fixed' | 'unconfirmed';
export interface Check {
  verdict: Verdict;
  spot: number;
  spotCount: number;
  spotFrp: number;
  /** GOES 5-minute scans that saw heat here in the last 24 h; null when unavailable. */
  goesScans: number | null;
  goesFirst: number | null;
  goesLast: number | null;
  /** Days with heat here, out of the last 5. */
  hotDays: number;
  /** Densest plume over the spot around detection time; 'none', or null when unavailable. */
  smoke: Density | 'none' | null;
  airSite: string | null;
  airKm: number | null;
  airAqi: number | null;
  airTime: number | null;
  /** CAL FIRE incident this spot belongs to; null when the list could not be read, '' when none matches. */
  incident: string | null;
  incidentKm: number | null;
  incidentAcres: number | null;
  incidentContained: number | null;
  incidentUrl: string | null;
}

const HOUR = 3_600_000;
const SPOT_KM = 1.5;
const SAME_PLACE_KM = 1;
/** GOES pixels are 2-3 km here and can sit a pixel off. */
const GOES_KM = 4;
const AIR_KM = 25;
const MIN_SCANS = 3;
const FIXED_DAYS = 3;
const FIXED_MAX_MW = 15;
const MAX_INCIDENT_KM = 40;

/** How far from its listed start point a fire can plausibly burn: 3 km, plus twice the radius of a circle of its size. */
export function incidentReach(acres: number | null): number {
  return Math.min(MAX_INCIDENT_KM, 3 + 2 * Math.sqrt(((acres ?? 0) * 0.004047) / Math.PI));
}

export function km(aLon: number, aLat: number, bLon: number, bLat: number): number {
  const dy = (aLat - bLat) * 111.2;
  const dx = (aLon - bLon) * 111.2 * Math.cos(((aLat + bLat) / 2) * (Math.PI / 180));
  return Math.hypot(dx, dy);
}

/** Buckets points so "what is within r km" stays fast with thousands of them. */
function grid<T extends { lon: number; lat: number }>(points: T[], r: number) {
  const size = r / 85; // degrees; 85 km is under one degree of longitude at 36°N, so +-1 cell covers r
  const cells = new Map<string, T[]>();
  const cell = (n: number) => Math.floor(n / size);
  for (const p of points) {
    const k = `${cell(p.lon)},${cell(p.lat)}`;
    const list = cells.get(k);
    if (list) list.push(p);
    else cells.set(k, [p]);
  }
  return (lon: number, lat: number): T[] => {
    const out: T[] = [];
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (const p of cells.get(`${cell(lon) + dx},${cell(lat) + dy}`) ?? []) if (km(lon, lat, p.lon, p.lat) <= r) out.push(p);
    return out;
  };
}

const ptDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' });

/** `current` are the detections on the map; `history` is everything from the last 5 days, current included. */
export function checkDetections(current: Detection[], history: Detection[], ev: Evidence): Check[] {
  // Group neighbouring pixels into spots, so one fire gets one verdict.
  const near = grid(current.map((d, i) => ({ ...d, i })), SPOT_KM);
  const spotOf = new Int32Array(current.length).fill(-1);
  const spots: number[][] = [];
  current.forEach((_, seed) => {
    if (spotOf[seed] >= 0) return;
    const members = [seed];
    spotOf[seed] = spots.length;
    for (let k = 0; k < members.length; k++) {
      const d = current[members[k]];
      for (const n of near(d.lon, d.lat)) {
        if (spotOf[n.i] >= 0) continue;
        spotOf[n.i] = spots.length;
        members.push(n.i);
      }
    }
    spots.push(members);
  });

  const historyNear = grid(history.map((h) => ({ lon: h.lon, lat: h.lat, day: ptDay.format(h.time) })), SAME_PLACE_KM);
  const goesNear = ev.goes && grid(ev.goes, GOES_KM);

  const checks = spots.map((members, spot): Check => {
    const px = members.map((i) => current[i]);
    const days = new Set<string>();
    const scans = new Set<number>();
    let smoke: Check['smoke'] = ev.plumes ? 'none' : null;
    for (const d of px) {
      for (const h of historyNear(d.lon, d.lat)) days.add(h.day);
      for (const g of goesNear?.(d.lon, d.lat) ?? []) scans.add(g.time);
      for (const p of ev.plumes ?? []) {
        // Smoke seen from 2 h before to 12 h after the detection.
        if (p.end < d.time - 2 * HOUR || p.start > d.time + 12 * HOUR) continue;
        if (smoke !== 'none' && smoke && densityRank(p.density) <= densityRank(smoke)) continue;
        if (inPolygon(d.lon, d.lat, p.geometry.coordinates)) smoke = p.density;
      }
    }
    let site: AirSite | null = null;
    let siteKm = Infinity;
    for (const s of ev.air ?? []) {
      const dist = km(px[0].lon, px[0].lat, s.lon, s.lat);
      if (dist <= AIR_KM && dist < siteKm) {
        site = s;
        siteKm = dist;
      }
    }

    const first = Math.min(...px.map((d) => d.time));
    const last = Math.max(...px.map((d) => d.time));
    let inc: Incident | null = null;
    let incKm = Infinity;
    for (const i of ev.incidents ?? []) {
      // A satellite can see a fire shortly before it is reported.
      if (last < i.started - 2 * HOUR || (i.ended !== null && first > i.ended)) continue;
      const dist = Math.min(...px.map((d) => km(d.lon, d.lat, i.lon, i.lat)));
      if (dist <= incidentReach(i.acres) && dist < incKm) {
        inc = i;
        incKm = dist;
      }
    }

    const maxFrp = Math.max(...px.map((d) => d.frp));
    const spotFrp = px.reduce((n, d) => n + d.frp, 0);
    const goesScans = ev.goes ? scans.size : null;
    const seenByGoes = (goesScans ?? 0) >= MIN_SCANS;
    const thickSmoke = smoke === 'medium' || smoke === 'heavy';
    const anySmoke = smoke !== null && smoke !== 'none';
    const steady = days.size >= FIXED_DAYS && maxFrp < FIXED_MAX_MW && goesScans !== null && !seenByGoes;
    // A refinery that was already hot before the fire started is still a refinery.
    const startDay = inc && ptDay.format(inc.started);
    const hotBefore = startDay !== null && [...days].some((d) => d < startDay);
    let verdict: Verdict = 'unconfirmed';
    if (inc && !(steady && hotBefore)) verdict = 'official';
    // Light plumes drift across whole states, so light smoke needs support from a ground monitor.
    else if (seenByGoes || (thickSmoke && maxFrp >= 10) || (anySmoke && maxFrp >= 10 && (site?.aqi ?? 0) > 100)) verdict = 'likely';
    else if (steady) verdict = 'fixed';

    const times = [...scans].sort((a, b) => a - b);
    return {
      verdict,
      spot,
      spotCount: px.length,
      spotFrp: Math.round(spotFrp * 10) / 10,
      goesScans,
      goesFirst: times[0] ?? null,
      goesLast: times.at(-1) ?? null,
      hotDays: days.size,
      smoke,
      airSite: site?.name ?? null,
      airKm: site ? Math.round(siteKm) : null,
      airAqi: site?.aqi ?? null,
      airTime: site?.time ?? null,
      incident: ev.incidents ? (inc?.name ?? '') : null,
      incidentKm: inc ? Math.round(incKm) : null,
      incidentAcres: inc?.acres ?? null,
      incidentContained: inc?.contained ?? null,
      incidentUrl: inc?.url ?? null,
    };
  });
  return current.map((_, i) => checks[spotOf[i]]);
}
