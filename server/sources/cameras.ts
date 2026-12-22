/**
 * Traffic cameras: Caltrans CWWP2 CCTV status JSON, one file per district.
 * https://cwwp2.dot.ca.gov/documentation/cctv/cctv.htm
 *
 * Only the camera list is polled. Still images and video are fetched on
 * demand through proxy routes, only while a camera is open in the drawer,
 * and are never stored.
 */
import { loadCache, saveCache } from '../cache.ts';
import { inArea } from '../geo.ts';
import { getEnv, isWorkerRuntime, type Logger } from '../runtime.ts';
import { fetchJson, type FeatureCollection, type SourceOptions } from './source.ts';

export const CAMERA_DISTRICTS = [5, 6, 7, 8, 9, 11, 12];

const caltransBase = () => getEnv('CALTRANS_CCTV_URL') || 'https://cwwp2.dot.ca.gov/data';
const IMAGE_HOST = 'cwwp2.dot.ca.gov';
const VIDEO_HOST = 'wzmedia.dot.ca.gov';

interface CwwpCamera {
  cctv: {
    index: string;
    location: {
      district: string;
      locationName: string;
      nearbyPlace: string;
      longitude: string;
      latitude: string;
      direction: string;
      route: string;
    };
    inService: string;
    imageData: {
      imageDescription: string;
      streamingVideoURL: string;
      static: { currentImageUpdateFrequency: string; currentImageURL: string };
    };
  };
}

export interface CameraLinks {
  image: URL;
  streamBase: URL | null;
  streamPlaylist: string | null;
}

export const cameraLinks = new Map<string, CameraLinks>();

function httpsUrl(s: string | undefined, host: string): URL | null {
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && u.hostname === host ? u : null;
  } catch {
    return null;
  }
}

function districtUrl(d: number): string {
  const dd = String(d).padStart(2, '0');
  return `${caltransBase()}/d${d}/cctv/cctvStatusD${dd}.json`;
}

interface DistrictList {
  features: unknown[];
  links: [string, CameraLinks][];
}
interface SavedList {
  features: unknown[];
  links: [string, { image: string; streamBase: string | null; streamPlaylist: string | null }][];
}
const SAVED_MAX_AGE_MS = 30 * 24 * 3_600_000;

export function camerasSource(userAgent: string, log: Logger): Omit<SourceOptions, 'id'> {
  const lastGood = new Map<number, DistrictList>();
  let restoredAt = 0;
  for (const d of CAMERA_DISTRICTS) {
    const saved = loadCache<SavedList>(`cameras:d${d}`, SAVED_MAX_AGE_MS);
    if (!saved) continue;
    const links = saved.value.links.flatMap(([id, l]): [string, CameraLinks][] => {
      const image = httpsUrl(l.image, IMAGE_HOST);
      return image ? [[id, { image, streamBase: httpsUrl(l.streamBase ?? undefined, VIDEO_HOST), streamPlaylist: l.streamPlaylist }]] : [];
    });
    lastGood.set(d, { features: saved.value.features, links });
    restoredAt = restoredAt ? Math.min(restoredAt, saved.at) : saved.at;
  }

  function collect(): FeatureCollection {
    const features: unknown[] = [];
    cameraLinks.clear();
    for (const d of CAMERA_DISTRICTS) {
      const g = lastGood.get(d);
      if (!g) continue;
      features.push(...g.features);
      for (const [id, l] of g.links) cameraLinks.set(id, l);
    }
    return { type: 'FeatureCollection', features };
  }

  async function loadDistrict(d: number, signal: AbortSignal) {
    const json = await fetchJson<{ data: CwwpCamera[] }>(districtUrl(d), {
      signal,
      headers: { 'User-Agent': userAgent, Accept: 'application/json' },
    });
    if (!Array.isArray(json?.data)) throw new Error(`unexpected format for district ${d}`);

    const features: unknown[] = [];
    const links: [string, CameraLinks][] = [];
    const seen = new Set<string>();
    for (const { cctv: c } of json.data) {
      if (!c || c.inService !== 'true') continue;
      const lat = Number(c.location?.latitude);
      const lon = Number(c.location?.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat === 0 || !inArea(lon, lat)) continue;
      const image = httpsUrl(c.imageData?.static?.currentImageURL, IMAGE_HOST);
      if (!image) continue;

      const slug = image.pathname.split('/').filter(Boolean).at(-2) ?? c.index;
      const id = `d${d}-${slug}`;
      if (seen.has(id)) continue;
      seen.add(id);

      const stream = httpsUrl(c.imageData.streamingVideoURL, VIDEO_HOST);
      const streamPlaylist = stream?.pathname.endsWith('.m3u8') ? stream.pathname.split('/').at(-1)! : null;
      const streamBase = stream && streamPlaylist ? new URL('./', stream) : null;
      links.push([id, { image, streamBase, streamPlaylist }]);

      features.push({
        type: 'Feature',
        id,
        geometry: { type: 'Point', coordinates: [Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5] },
        properties: {
          id,
          name: c.location.locationName || 'Camera',
          place: c.location.nearbyPlace || null,
          route: c.location.route || null,
          direction: c.location.direction || null,
          district: d,
          video: streamBase ? streamPlaylist : '',
          refreshMin: Number(c.imageData.static.currentImageUpdateFrequency) || null,
        },
      });
    }
    return { features, links };
  }

  // Round-robin cursor on Workers so each poll updates 1 district cleanly within 10 ms CPU.
  let nextIdx = 0;

  return {
    intervalMs: isWorkerRuntime() ? 2 * 60_000 : 15 * 60_000,
    timeoutMs: 180_000,
    restore: () => (lastGood.size ? { data: collect(), at: restoredAt } : null),
    async fetch(signal) {
      const targets = isWorkerRuntime() ? [CAMERA_DISTRICTS[nextIdx++ % CAMERA_DISTRICTS.length]] : CAMERA_DISTRICTS;
      const failed: number[] = [];
      for (const d of targets) {
        try {
          const val = await loadDistrict(d, signal);
          lastGood.set(d, val);
          saveCache(`cameras:d${d}`, val);
        } catch (err) {
          failed.push(d);
          log.warn({ source: 'cameras', district: d, err: String((err as Error)?.message ?? err) }, 'district failed');
        }
      }
      if (failed.length === targets.length && lastGood.size === 0) {
        throw new Error(`Caltrans camera district${targets.length > 1 ? 's' : ''} ${targets.join(', ')} failed`);
      }
      const fc = collect();
      if (failed.length) fc.note = `District${failed.length > 1 ? 's' : ''} ${failed.join(', ')} not updating`;
      return fc;
    },
  };
}
