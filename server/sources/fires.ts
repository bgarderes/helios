/**
 * Satellite heat detections: NASA FIRMS area API, VIIRS near-real-time.
 * https://firms.modaps.eosdis.nasa.gov/api/area/
 *
 *   /api/area/csv/[MAP_KEY]/[SOURCE]/[west,south,east,north]/[DAY_RANGE]
 *
 * There is no combined VIIRS source, so the three VIIRS satellites are
 * requested separately (3 transactions every 15 min; the key allows 5,000
 * per 10 min). DAY_RANGE 5 also brings the history that gives away places
 * that are always hot; only the last 24 h go to the map.
 *
 * Each spot is then weighed against CAL FIRE incidents, NOAA GOES fire points,
 * NOAA smoke plumes and AirNow monitors (see ../firecheck.ts).
 *
 * These are thermal anomalies seen from orbit, not confirmed fires: the UI
 * labels them "satellite heat detections".
 */
import { getEnv, type Logger } from '../runtime.ts';
import { area } from '../config.ts';
import { inArea } from '../geo.ts';
import { checkDetections, type Detection, type Evidence } from '../firecheck.ts';
import { loadAir } from './air.ts';
import { loadIncidents } from './calfire.ts';
import { loadGoes, loadPlumes } from './smoke.ts';
import type { FeatureCollection, SourceOptions } from './source.ts';

const API_URL = process.env.FIRMS_API_URL || 'https://firms.modaps.eosdis.nasa.gov/api/area/csv';

export const FIRMS_SOURCES = [
  ['VIIRS_SNPP_NRT', 'Suomi NPP'],
  ['VIIRS_NOAA20_NRT', 'NOAA-20'],
  ['VIIRS_NOAA21_NRT', 'NOAA-21'],
] as const;

const MAX_AGE_MS = 24 * 3_600_000;
/** FIRMS allows 1 to 5. */
const HISTORY_DAYS = 5;

interface FireFeature {
  type: 'Feature';
  id: string;
  geometry: { type: 'Point'; coordinates: [number, number] };
  properties: { id: string; time: number; frp: number; [k: string]: unknown };
}

/** VIIRS confidence comes as words in some products and letters in others. */
function normConfidence(c: string): 'low' | 'nominal' | 'high' | null {
  const v = c.trim().toLowerCase();
  if (v === 'l' || v === 'low') return 'low';
  if (v === 'n' || v === 'nominal') return 'nominal';
  if (v === 'h' || v === 'high') return 'high';
  return null;
}

/** FIRMS CSV has no quoted fields; split by commas, keyed by the header row. */
function parseCsv(text: string): Record<string, string>[] {
  const lines = text.trim().split(/\r?\n/);
  const header = lines[0].split(',').map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    const row: Record<string, string> = {};
    header.forEach((h, i) => (row[h] = cells[i]?.trim() ?? ''));
    return row;
  });
}

export function firesSource(userAgent: string, log: Logger): Omit<SourceOptions, 'id'> {
  const getKey = () => getEnv('FIRMS_MAP_KEY')?.trim() ?? '';
  const lastGood = new Map<string, FireFeature[]>();

  async function load(source: string, label: string, signal: AbortSignal): Promise<FireFeature[]> {
    const key = getKey();
    const { south, north, west, east } = area.bbox;
    // The key is part of the path; it never appears in logs or errors below.
    const url = `${API_URL}/${encodeURIComponent(key)}/${source}/${west},${south},${east},${north}/${HISTORY_DAYS}`;
    const res = await fetch(url, { signal, headers: { 'User-Agent': userAgent, Accept: 'text/csv' } });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} from FIRMS (${source})`);
    if (!text.startsWith('latitude')) {
      // FIRMS answers problems such as a bad key with a plain-text message.
      const msg = text.replaceAll(key, '***').trim().slice(0, 120) || 'empty response';
      throw new Error(`FIRMS ${source}: ${msg}`);
    }

    const out: FireFeature[] = [];
    for (const r of parseCsv(text)) {
      const lat = Number(r.latitude);
      const lon = Number(r.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || !inArea(lon, lat)) continue;
      // acq_date YYYY-MM-DD and acq_time HHMM, both UTC.
      const hhmm = r.acq_time.padStart(4, '0');
      const t = Date.parse(`${r.acq_date}T${hhmm.slice(0, 2)}:${hhmm.slice(2)}:00Z`);
      if (!Number.isFinite(t)) continue;
      const id = `${r.satellite || source}-${r.acq_date}-${hhmm}-${lat.toFixed(4)}-${lon.toFixed(4)}`;
      out.push({
        type: 'Feature',
        id,
        geometry: { type: 'Point', coordinates: [lon, lat] },
        properties: {
          id,
          time: t,
          frp: Number(r.frp) || 0,
          brightK: Number(r.bright_ti4) || null,
          confidence: normConfidence(r.confidence ?? ''),
          satellite: label,
          daynight: r.daynight === 'D' ? 'day' : r.daynight === 'N' ? 'night' : null,
          scan: Number(r.scan) || null,
          track: Number(r.track) || null,
        },
      });
    }
    return out;
  }

  /** Second opinions; a source that fails just leaves its line out of the verdict. */
  async function evidence(signal: AbortSignal): Promise<{ ev: Evidence; missing: string[] }> {
    const missing: string[] = [];
    const soon = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const opt = async <T>(label: string, p: Promise<T>): Promise<T | null> => {
      try {
        return await p;
      } catch (err) {
        missing.push(label);
        log.warn({ source: 'fires', check: label, err: String((err as Error)?.message ?? err) }, 'cross-check unavailable');
        return null;
      }
    };
    const [goes, plumes, air, incidents] = await Promise.all([
      opt('GOES fire points', loadGoes(userAgent, soon)),
      opt('smoke plumes', loadPlumes(userAgent, soon)),
      opt('air monitors', loadAir(userAgent, soon)),
      opt('CAL FIRE incidents', loadIncidents(userAgent, soon)),
    ]);
    return { ev: { goes, plumes, air, incidents }, missing };
  }

  return {
    intervalMs: 15 * 60_000,
    timeoutMs: 90_000,
    missingKey: () => (getKey() ? null : 'Heat detections need FIRMS_MAP_KEY in .env (free NASA FIRMS MAP_KEY, see README).'),
    async fetch(signal) {
      const [results, { ev, missing }] = await Promise.all([
        Promise.allSettled(FIRMS_SOURCES.map(([s, label]) => load(s, label, signal))),
        evidence(signal),
      ]);
      const failed: string[] = [];
      let firstError: unknown;
      results.forEach((r, i) => {
        const [s, label] = FIRMS_SOURCES[i];
        if (r.status === 'fulfilled') lastGood.set(s, r.value);
        else {
          failed.push(label);
          firstError ??= r.reason;
          log.warn({ source: 'fires', satellite: s, err: String(r.reason?.message ?? r.reason) }, 'satellite failed');
        }
      });
      if (failed.length === FIRMS_SOURCES.length) {
        throw firstError instanceof Error ? firstError : new Error(String(firstError));
      }

      // Older detections from a satellite that failed this time still age out after 24 h.
      const now = Date.now();
      const all = FIRMS_SOURCES.flatMap(([s]) => lastGood.get(s) ?? []);
      const recent = all.filter((f) => now - f.properties.time <= MAX_AGE_MS);
      const det = (f: FireFeature): Detection => ({
        lon: f.geometry.coordinates[0],
        lat: f.geometry.coordinates[1],
        time: f.properties.time,
        frp: f.properties.frp,
      });
      const checks = checkDetections(recent.map(det), all.map(det), ev);
      const features = recent.map((f, i) => ({ ...f, properties: { ...f.properties, ...checks[i] } }));

      const spots = new Map(checks.map((c) => [c.spot, c.verdict]));
      const n = (v: string) => [...spots.values()].filter((x) => x === v).length;
      const fc: FeatureCollection = {
        type: 'FeatureCollection',
        features,
        detail: `${spots.size} ${spots.size === 1 ? 'spot' : 'spots'}: ${n('official')} official incident, ${n('likely')} likely fire, ${n('fixed')} fixed heat source, ${n('unconfirmed')} unconfirmed`,
      };
      const notes: string[] = [];
      if (failed.length) notes.push(`${failed.join(', ')} not updating`);
      if (missing.length) notes.push(`Cross-check without: ${missing.join(', ')}`);
      if (notes.length) fc.note = notes.join('\n');
      return fc;
    },
  };
}
