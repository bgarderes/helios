/**
 * Which events near a saved place deserve a phone alert. Fixed rules, kept
 * apart from the Now list: its scores fade with age and suit ranking, not
 * alerting. Pure functions (no database, no requests), so they can be tested.
 */
import { inPolygon, miles, milesToArea, polygonsOf, type AreaGeom } from '../geo.ts';
import type { LayerId } from '../sources/source.ts';

export type Kind = 'evac' | 'fire' | 'quake' | 'weather' | 'river' | 'power' | 'wind' | 'air';

/** The text is shown in the Alerts panel; keep it in step with the rules below. */
export const KINDS: { id: Kind; label: string; rule: string; sources: LayerId[] }[] = [
  { id: 'evac', label: 'Evacuations', rule: 'Zones within 3 miles. Urgent when an order or warning covers the place. Not every county shares its zones.', sources: ['evac'] },
  { id: 'fire', label: 'Fires', rule: 'Within 25 miles. Urgent within 10.', sources: ['calfire', 'fires', 'perimeters'] },
  { id: 'quake', label: 'Earthquakes', rule: 'M3.5 within 15 miles, M4.5 within 50. Urgent from M5 within 50 or M6 within 100.', sources: ['quakes'] },
  { id: 'weather', label: 'Weather alerts', rule: 'Severe alerts covering the place. Urgent when extreme or immediate, such as a flash flood warning.', sources: ['alerts'] },
  { id: 'river', label: 'River flooding', rule: 'Minor flooding within 10 miles. Urgent when moderate or major.', sources: ['rivers'] },
  { id: 'power', label: 'Power outages', rule: '1,000 customers or more within 3 miles.', sources: ['outages'] },
  { id: 'wind', label: 'Strong wind', rule: 'Gusts of 58 mph or more within 10 miles.', sources: ['wind'] },
  { id: 'air', label: 'Bad air', rule: 'Air quality index above 150 at the nearest monitor.', sources: ['air'] },
];

/** Satellite spots this close together are the same fire. */
export const SAME_SPOT_MI = 3;

export interface AlertPlace {
  id: number;
  name: string;
  lon: number;
  lat: number;
}

export interface Hit {
  /** Same event, same key, however often it is seen. */
  key: string;
  kind: Kind | 'feed';
  /** Breaks through quiet hours and Do Not Disturb. */
  urgent: boolean;
  /** Goes up when the event gets worse; a higher rank is worth another message. */
  rank: number;
  title: string;
  text: string;
  places: number[];
  /** The key names a condition (a wind storm), not one event: it can end, return, or reach another place. */
  condition?: boolean;
  /** Set when the feed gives no lasting id: matched to earlier alerts by position instead. */
  at?: [number, number];
}

interface Feature {
  geometry: { type: string; coordinates: unknown } | null;
  properties: Record<string, unknown>;
}
export type AlertData = Partial<Record<LayerId, { features: unknown[] } | null>>;

const HOUR = 3_600_000;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const int = (n: number) => Math.round(n).toLocaleString('en-US');
const distance = (d: number) => (d < 1 ? 'less than a mile' : `${Math.round(d)} ${Math.round(d) === 1 ? 'mile' : 'miles'}`);
const list = (names: string[]) => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
/** How many of the steps the value has reached. */
const steps = (v: number, ...at: number[]) => at.filter((s) => v >= s).length;
/** Clock time, not "5 min ago": a message can wait for hours. */
const clock = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' });
const endFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', hour: 'numeric', minute: '2-digit' });

interface Near {
  place: AlertPlace;
  d: number;
}

export function findHits(data: AlertData, places: AlertPlace[], now: number): Hit[] {
  const out: Hit[] = [];
  if (!places.length) return out;
  const of = (id: LayerId) => (data[id]?.features ?? []) as Feature[];
  const point = (f: Feature): [number, number] | null => (f.geometry?.type === 'Point' ? (f.geometry.coordinates as [number, number]) : null);
  /** Places within `max` miles, closest first. */
  const near = (f: Feature, max: number): Near[] => {
    const p = point(f);
    if (!p) return [];
    return places
      .map((place) => ({ place, d: miles(p[0], p[1], place.lon, place.lat) }))
      .filter((n) => n.d <= max)
      .sort((a, b) => a.d - b.d);
  };
  const from = (n: Near[]) => `${distance(n[0].d)} from ${n[0].place.name}`;
  const also = (n: Near[]) => (n.length > 1 ? ` Also ${list(n.slice(1).map((x) => `${distance(x.d)} from ${x.place.name}`))}.` : '');
  const ids = (n: Near[]) => n.map((x) => x.place.id);

  // One alert for zones that cover a place, one for zones nearby. Old entries that nobody cleared are not news.
  const zones = of('evac').filter((f) => f.geometry && f.properties.stale !== true);
  const EVAC: Record<string, [string, number]> = { order: ['Evacuation order', 3], shelter: ['Shelter in place', 2], warning: ['Evacuation warning', 1], other: ['Evacuation notice', 0] };
  const worst = places.map((place) => {
    let [inside, close] = [null, null] as [Feature | null, { f: Feature; d: number } | null];
    const rank = (f: Feature) => EVAC[String(f.properties.level)]?.[1] ?? 0;
    for (const f of zones) {
      const d = milesToArea(place.lon, place.lat, f.geometry as AreaGeom);
      if (d === 0) inside = !inside || rank(f) > rank(inside) ? f : inside;
      else if (d <= 3 && (!close || rank(f) > rank(close.f) || (rank(f) === rank(close.f) && d < close.d))) close = { f, d };
    }
    return { place, inside, close, rank };
  });
  const covered = worst.filter((w) => w.inside).sort((a, b) => b.rank(b.inside!) - a.rank(a.inside!));
  if (covered.length) {
    const top = covered[0].inside!;
    out.push({
      key: 'evac:inside',
      kind: 'evac',
      urgent: true,
      rank: covered[0].rank(top),
      title: `${EVAC[String(top.properties.level)][0]} for ${list(covered.map((w) => w.place.name))}`,
      text: `${covered.map((w) => `${w.place.name}: ${String(w.inside!.properties.status)}${w.inside!.properties.zone ? `, zone ${w.inside!.properties.zone}` : ''}`).join('. ')}. From Cal OES. Follow local officials.`,
      places: covered.map((w) => w.place.id),
      condition: true,
    });
  }
  const beside = worst.filter((w) => !w.inside && w.close).sort((a, b) => a.close!.d - b.close!.d);
  if (beside.length) {
    out.push({
      key: 'evac:near',
      kind: 'evac',
      urgent: false,
      rank: Math.max(...beside.map((w) => w.rank(w.close!.f))),
      title: `Evacuation zone near ${list(beside.map((w) => w.place.name))}`,
      text: `${beside.map((w) => `${String(w.close!.f.properties.status)} ${distance(w.close!.d)} from ${w.place.name}`).join('. ')}. From Cal OES.`,
      places: beside.map((w) => w.place.id),
      condition: true,
    });
  }

  /** CAL FIRE only says where a fire started: measure from its mapped edge when that is closer. */
  const edges = of('perimeters').filter((f) => f.geometry && f.properties.active === true && f.properties.planned !== true);
  for (const f of of('calfire')) {
    const p = f.properties;
    const start = point(f);
    const edge = start && edges.find((e) => milesToArea(start[0], start[1], e.geometry as AreaGeom) <= 1);
    const n = !edge
      ? near(f, 25)
      : places
          .map((place) => ({ place, d: Math.min(miles(start[0], start[1], place.lon, place.lat), milesToArea(place.lon, place.lat, edge.geometry as AreaGeom)) }))
          .filter((x) => x.d <= 25)
          .sort((a, b) => a.d - b.d);
    const contained = num(p.contained);
    if (!n.length || p.active !== true || (contained ?? 0) >= 100) continue;
    const acres = num(p.acres);
    const urgent = n[0].d <= 10;
    const size = [acres === null ? 'size not given' : `${int(acres)} acres`, contained === null ? null : `${int(contained)}% contained`].filter(Boolean).join(', ');
    out.push({
      key: `calfire:${p.id}`,
      kind: 'fire',
      urgent,
      rank: (urgent ? 10 : 0) + steps(acres ?? 0, 100, 1000, 10_000),
      title: `Fire ${from(n)}`,
      text: `${p.name}: ${size}.${also(n)} Listed by CAL FIRE.`,
      places: ids(n),
    });
  }

  // A fire covers many satellite pixels: take the closest, and drop others beside it.
  // Spots that match a CAL FIRE incident have another verdict and are covered above.
  const heat = of('fires')
    .flatMap((f) => {
      const t = num(f.properties.time);
      const n = f.properties.verdict === 'likely' && t !== null && now - t <= 12 * HOUR ? near(f, 25) : [];
      return n.length ? [{ at: point(f)!, t: t!, n }] : [];
    })
    .sort((a, b) => a.n[0].d - b.n[0].d);
  const kept: [number, number][] = [];
  for (const { at, t, n } of heat) {
    if (kept.some((k) => miles(k[0], k[1], at[0], at[1]) <= SAME_SPOT_MI)) continue;
    kept.push(at);
    const urgent = n[0].d <= 10;
    out.push({
      key: `heat:${at[1].toFixed(3)},${at[0].toFixed(3)}`,
      kind: 'fire',
      urgent,
      rank: urgent ? 10 : 0,
      title: `Likely fire ${from(n)}`,
      text: `Seen by satellite at ${clock.format(t)}. Not confirmed; it can be a planned burn.${also(n)}`,
      places: ids(n),
      at,
    });
  }

  for (const f of of('quakes')) {
    const p = f.properties;
    const mag = num(p.mag);
    const t = num(p.time);
    if (mag === null || t === null || mag < 3.5 || now - t > 3 * HOUR) continue;
    const n = near(f, mag >= 6 ? 100 : mag >= 4.5 ? 50 : 15);
    if (!n.length) continue;
    const urgent = mag >= 5;
    out.push({
      key: `quake:${p.id}`,
      kind: 'quake',
      urgent,
      rank: urgent ? 1 : 0,
      title: `M${mag.toFixed(1)} earthquake ${from(n)}`,
      text: `At ${clock.format(t)}, ${p.place ?? 'location on the map'}.${also(n)}`,
      places: ids(n),
    });
  }

  // The same alert comes from several offices and gets a new id with each update, so it is keyed by its name.
  const weather = new Map<string, Hit>();
  for (const f of of('alerts')) {
    const p = f.properties;
    if ((p.severity !== 'Severe' && p.severity !== 'Extreme') || !f.geometry) continue;
    const polys = polygonsOf(f.geometry as AreaGeom);
    const inside = places.filter((x) => polys.some((rings) => inPolygon(x.lon, x.lat, rings)));
    if (!inside.length) continue;
    const key = `weather:${p.event}`;
    const before = weather.get(key);
    const urgent = p.severity === 'Extreme' || p.urgency === 'Immediate' || before?.urgent === true;
    const covered = places.filter((x) => inside.includes(x) || before?.places.includes(x.id));
    const ends = Date.parse(String(p.ends ?? p.expires));
    weather.set(key, {
      key,
      kind: 'weather',
      urgent,
      rank: urgent ? 1 : 0,
      title: `${p.event} for ${list(covered.map((x) => x.name))}`,
      text: `${p.severity} alert from the National Weather Service.${Number.isFinite(ends) ? ` Until ${endFmt.format(ends)}.` : ''}`,
      places: covered.map((x) => x.id),
      condition: true,
    });
  }
  out.push(...weather.values());

  const FLOOD = ['minor', 'moderate', 'major'];
  for (const f of of('rivers')) {
    const p = f.properties;
    const level = FLOOD.indexOf(String(p.flood));
    if (level < 0 || p.doubtful === true || p.unchecked === true) continue;
    const n = near(f, 10);
    if (!n.length) continue;
    const ft = num(p.levelFt);
    const word = FLOOD[level];
    out.push({
      key: `river:${p.id}`,
      kind: 'river',
      urgent: level > 0,
      rank: level,
      title: `${word[0].toUpperCase()}${word.slice(1)} flooding ${from(n)}`,
      text: `${p.name}${ft === null ? '' : `, level ${ft.toFixed(1)} ft`}.${also(n)}`,
      places: ids(n),
      condition: true,
    });
  }

  for (const f of of('outages')) {
    const p = f.properties;
    const customers = num(p.customers) ?? 0;
    if (p.kind !== 'unplanned' || customers < 1000) continue;
    const n = near(f, 3);
    if (!n.length) continue;
    out.push({
      key: `power:${p.id}`,
      kind: 'power',
      urgent: false,
      rank: steps(customers, 10_000, 50_000),
      title: `Power outage ${from(n)}`,
      text: `${int(customers)} ${p.utility} customers without power.${also(n)}`,
      places: ids(n),
    });
  }

  // Many stations feel the same storm: one alert, naming the strongest gust near each place.
  const gusts = places.flatMap((place) => {
    let top = { mph: 0, name: '' };
    for (const f of of('wind')) {
      const p = point(f);
      const mph = Math.max(num(f.properties.mph) ?? 0, num(f.properties.gustMph) ?? 0);
      if (p && mph > top.mph && miles(p[0], p[1], place.lon, place.lat) <= 10) top = { mph, name: String(f.properties.name) };
    }
    return top.mph >= 58 ? [{ place, ...top }] : [];
  });
  if (gusts.length) {
    const max = Math.max(...gusts.map((g) => g.mph));
    out.push({
      key: 'wind',
      kind: 'wind',
      urgent: false,
      rank: steps(max, 75),
      title: `Gusts of ${Math.round(max)} mph near ${list(gusts.map((g) => g.place.name))}`,
      text: `${gusts.map((g) => `${g.place.name}: ${Math.round(g.mph)} mph at ${g.name}`).join('. ')}.`,
      places: gusts.map((g) => g.place.id),
      condition: true,
    });
  }

  const bad = places.flatMap((place) => {
    let best = { d: Infinity, aqi: 0 };
    for (const f of of('air')) {
      const p = point(f);
      const aqi = num(f.properties.aqi);
      const d = p ? miles(p[0], p[1], place.lon, place.lat) : Infinity;
      if (aqi !== null && d <= 25 && d < best.d) best = { d, aqi };
    }
    return best.aqi > 150 ? [{ place, aqi: best.aqi }] : [];
  });
  if (bad.length) {
    const max = Math.max(...bad.map((b) => b.aqi));
    out.push({
      key: 'air',
      kind: 'air',
      urgent: false,
      rank: steps(max, 201, 301),
      title: `Unhealthy air near ${list(bad.map((b) => b.place.name))}`,
      text: `${bad.map((b) => `${b.place.name}: air quality index ${b.aqi}`).join('. ')}.`,
      places: bad.map((b) => b.place.id),
      condition: true,
    });
  }
  return out;
}
