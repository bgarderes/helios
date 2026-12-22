/**
 * The morning brief: one message a day with the weather at My places and
 * whatever is going on around them. The weather is read off NOAA's model for
 * the whole region, on this computer, so no place is ever sent anywhere.
 */
import { inPolygon, miles, milesToArea, polygonsOf, type AreaGeom } from '../geo.ts';
import type { Baseline } from '../history.ts';
import { forecast, LAST_HOUR, latestRun, sample } from '../sources/hrrr.ts';
import type { LayerId } from '../sources/source.ts';
import type { AlertData, AlertPlace } from './rules.ts';

const HOUR = 3_600_000;
/** How far ahead the brief looks: from 7 am, until 10 pm. */
const AHEAD = 15;

/** Feeds the brief reads, with the name to use when one could not be checked. */
export const BRIEF_FEEDS: Partial<Record<LayerId, string>> = {
  evac: 'evacuations',
  alerts: 'weather alerts',
  calfire: 'fires',
  incidents: 'crashes',
  closures: 'closures',
  outages: 'power outages',
  rivers: 'rivers',
  quakes: 'earthquakes',
  air: 'air quality',
};

export interface PlaceWeather {
  low: number;
  high: number;
  gust: number;
  /** Inches in all, and the hours with rain in them (start of each, ms). */
  rain: number;
  wet: number[];
}

/** Weather at each place over the next hours, by place id. */
export async function loadWeather(places: AlertPlace[], now: number, userAgent: string): Promise<Map<number, PlaceWeather>> {
  const run = await latestRun(userAgent, AbortSignal.timeout(20_000));
  const from = Math.max(1, Math.floor((now - run) / HOUR));
  const to = Math.min(LAST_HOUR, Math.ceil((now - run) / HOUR) + AHEAD);
  const hours = Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const out = new Map(places.map((p): [number, PlaceWeather] => [p.id, { low: Infinity, high: -Infinity, gust: 0, rain: 0, wet: [] }]));
  // One failed hour fails the whole forecast: a gap could hide the rain.
  await Promise.all(
    hours.flatMap((h, i) => {
      const jobs: Promise<void>[] = [];
      if (h > from)
        jobs.push(
          forecast(run, h, 'rain', userAgent).then((grid) => {
            for (const p of places) {
              const mm = sample(grid, p.lon, p.lat) ?? 0;
              const w = out.get(p.id)!;
              w.rain += mm / 25.4;
              if (mm >= 0.1) w.wet.push(run + (h - 1) * HOUR);
            }
          }),
        );
      if (i % 2 === 0)
        jobs.push(
          forecast(run, h, 'temperature', userAgent).then((grid) => {
            for (const p of places) {
              const k = sample(grid, p.lon, p.lat);
              if (k === null) continue;
              const f = (k - 273.15) * 1.8 + 32;
              const w = out.get(p.id)!;
              w.low = Math.min(w.low, f);
              w.high = Math.max(w.high, f);
            }
          }),
          forecast(run, h, 'gust', userAgent).then((grid) => {
            for (const p of places) {
              const w = out.get(p.id)!;
              w.gust = Math.max(w.gust, (sample(grid, p.lon, p.lat) ?? 0) * 2.23694);
            }
          }),
        );
      return jobs;
    }),
  );
  for (const w of out.values()) w.wet.sort((a, b) => a - b);
  return out;
}

const PT = 'America/Los_Angeles';
const hourFmt = new Intl.DateTimeFormat('en-US', { timeZone: PT, hour: 'numeric' });
const endFmt = new Intl.DateTimeFormat('en-US', { timeZone: PT, weekday: 'short', hour: 'numeric' });
const dayFmt = new Intl.DateTimeFormat('en-US', { timeZone: PT, weekday: 'short', month: 'short', day: 'numeric' });
const list = (names: string[]) => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** "rain from 2 PM to 6 PM", or null when it stays dry. */
export function rainWords(w: PlaceWeather, now: number): string | null {
  if (w.rain < 0.01 || !w.wet.length) return null;
  const start = w.wet[0];
  const end = w.wet.at(-1)! + HOUR;
  const span = (end - start) / HOUR;
  const patchy = w.wet.length < span * 0.6 ? 'showers' : 'rain';
  const amount = w.rain < 0.1 ? 'under 0.1 in' : `about ${w.rain.toFixed(1)} in`;
  const when = start <= now ? `until about ${hourFmt.format(end)}` : `from about ${hourFmt.format(start)} to ${hourFmt.format(end)}`;
  return `${patchy} ${when}, ${amount}`;
}

const airWord = (aqi: number) => (aqi <= 50 ? 'good' : aqi <= 100 ? 'moderate' : aqi <= 150 ? 'unhealthy for sensitive groups' : 'unhealthy');

interface Feature {
  geometry: { type: string; coordinates: unknown } | null;
  properties: Record<string, unknown>;
}

export interface BriefInput {
  data: AlertData;
  places: AlertPlace[];
  weather: Map<number, PlaceWeather> | null;
  baselines: Baseline[];
  /** Feeds with no fresh data, by the names in BRIEF_FEEDS. */
  unchecked: string[];
  now: number;
}

export function buildBrief({ data, places, weather, baselines, unchecked, now }: BriefInput): { title: string; text: string } {
  const of = (id: LayerId) => (data[id]?.features ?? []) as Feature[];
  const spot = (f: Feature) => (f.geometry?.type === 'Point' ? (f.geometry.coordinates as [number, number]) : null);
  /** The closest place to a point, if within `max` miles. */
  const closest = (f: Feature, max: number): { name: string; d: number } | null => {
    const p = spot(f);
    if (!p) return null;
    const best = places.map((x) => ({ name: x.name, d: miles(p[0], p[1], x.lon, x.lat) })).sort((a, b) => a.d - b.d)[0];
    return best && best.d <= max ? best : null;
  };
  const top: string[] = []; // evacuations and warnings, before anything else
  const lines: string[] = [];
  let headline = '';
  const lead = (s: string) => (headline ||= s);

  for (const p of places) {
    const hit = of('evac')
      .filter((f) => f.geometry && f.properties.stale !== true)
      .map((f) => ({ f, d: milesToArea(p.lon, p.lat, f.geometry as AreaGeom) }))
      .filter((x) => x.d <= 3)
      .sort((a, b) => a.d - b.d)[0];
    if (!hit) continue;
    lead('evacuation zone near you');
    top.push(`⚠ ${hit.f.properties.status} ${hit.d === 0 ? 'covers' : `${hit.d.toFixed(1)} mi from`} ${p.name}`);
  }

  const RANK: Record<string, number> = { Extreme: 3, Severe: 2, Moderate: 1 };
  const alerts = new Map<string, { names: Set<string>; ends: number; rank: number }>();
  for (const f of of('alerts')) {
    const p = f.properties;
    const rank = RANK[String(p.severity)];
    if (!rank || !f.geometry) continue;
    const polys = polygonsOf(f.geometry as AreaGeom);
    for (const x of places) {
      if (!polys.some((rings) => inPolygon(x.lon, x.lat, rings))) continue;
      const a = alerts.get(String(p.event)) ?? { names: new Set<string>(), ends: 0, rank };
      a.names.add(x.name);
      a.ends = Math.max(a.ends, Date.parse(String(p.ends ?? p.expires)) || 0);
      alerts.set(String(p.event), a);
    }
  }
  const ranked = [...alerts].sort((a, b) => b[1].rank - a[1].rank);
  if (ranked.length) lead(ranked[0][0]);
  for (const [event, a] of ranked.slice(0, 4)) top.push(`⚠ ${event}${a.ends ? ` until ${endFmt.format(a.ends)}` : ''} (${list([...a.names])})`);

  for (const p of places) {
    const w = weather?.get(p.id);
    const parts: string[] = [];
    if (w && Number.isFinite(w.low)) {
      parts.push(`${Math.round(w.low)} to ${Math.round(w.high)}°F`);
      const rain = rainWords(w, now);
      if (rain) lead(rain.split(',')[0]);
      parts.push(rain ?? 'dry');
      if (w.gust >= 25) parts.push(`gusts to ${Math.round(w.gust / 5) * 5} mph`);
    }
    const air = of('air')
      .flatMap((f) => {
        const at = spot(f);
        const aqi = num(f.properties.aqi);
        const d = at ? miles(at[0], at[1], p.lon, p.lat) : Infinity;
        return aqi !== null && d <= 25 ? [{ aqi, d }] : [];
      })
      .sort((a, b) => a.d - b.d)[0];
    if (air) parts.push(`air ${airWord(air.aqi)} (${air.aqi})`);
    if (parts.length) lines.push(`${p.name}: ${parts.join(', ')}`);
  }

  for (const f of of('calfire')) {
    const p = f.properties;
    const n = p.active === true && (num(p.contained) ?? 0) < 100 ? closest(f, 25) : null;
    if (!n) continue;
    lead('fire near you');
    lines.push(`Fire: ${p.name}, ${num(p.acres) === null ? 'size not given' : plural(Math.round(num(p.acres)!), 'acre')}, ${Math.round(n.d)} mi from ${n.name}`);
  }

  for (const p of places) {
    const near = (f: Feature) => {
      const at = spot(f);
      return at !== null && miles(at[0], at[1], p.lon, p.lat) <= 5;
    };
    const crashes = of('incidents').filter((f) => f.properties.kind === 'collision' && near(f)).length;
    const blocked = of('incidents').filter((f) => f.properties.kind === 'closure' && near(f)).length;
    const closed = of('closures').filter((f) => f.properties.kind === 'full' && near(f)).length;
    const parts = [crashes && plural(crashes, 'crash', 'crashes'), blocked && plural(blocked, 'road blocked', 'roads blocked'), closed && plural(closed, 'full closure')].filter(Boolean) as string[];
    if (parts.length) lines.push(`Roads within 5 mi of ${p.name}: ${list(parts)}`);
  }

  const cuts = of('outages').flatMap((f) => {
    const n = f.properties.kind === 'unplanned' && (num(f.properties.customers) ?? 0) >= 100 ? closest(f, 5) : null;
    return n ? [{ ...n, customers: num(f.properties.customers)! }] : [];
  });
  if (cuts.length) {
    const big = cuts.sort((a, b) => b.customers - a.customers)[0];
    lines.push(`Power: ${plural(big.customers, 'customer')} out ${big.d.toFixed(1)} mi from ${big.name}${cuts.length > 1 ? `, and ${plural(cuts.length - 1, 'smaller outage')}` : ''}`);
  }
  for (const f of of('rivers')) {
    const p = f.properties;
    const n = ['minor', 'moderate', 'major'].includes(String(p.flood)) && !p.doubtful && !p.unchecked ? closest(f, 10) : null;
    if (n) lines.push(`River: ${p.flood} flooding, ${p.name}, ${Math.round(n.d)} mi from ${n.name}`);
  }
  const shaken = of('quakes')
    .flatMap((f) => {
      const mag = num(f.properties.mag);
      const n = mag !== null && mag >= 2.5 && now - (num(f.properties.time) ?? 0) < 24 * HOUR ? closest(f, 30) : null;
      return n ? [{ ...n, mag: mag! }] : [];
    })
    .sort((a, b) => b.mag - a.mag)[0];
  if (shaken) lines.push(`Earthquake in the last day: M${shaken.mag.toFixed(1)}, ${Math.round(shaken.d)} mi from ${shaken.name}`);
  for (const b of baselines) if (b.unusual && b.normal !== null) lines.push(`Unusual for this hour: ${b.label.toLowerCase()} ${b.now.toLocaleString('en-US')}, normally ${Math.round(b.normal).toLocaleString('en-US')}`);

  if (!top.length && lines.length <= places.length) lines.push(unchecked.length ? 'Nothing found near your places in what could be checked.' : 'Nothing else going on near your places.');
  const missing = [...(weather ? [] : ['the forecast']), ...unchecked];
  if (missing.length) lines.push(`Could not check: ${list(missing)}`);
  return { title: `${dayFmt.format(now)}: ${headline || (weather ? 'dry, all calm' : 'your brief')}`, text: [...top, ...lines].join('\n') };
}
