/**
 * Traffic cameras: Caltrans CWWP2 CCTV status JSON, one file per district.
 * https://cwwp2.dot.ca.gov/documentation/cctv/cctv.htm
 *
 * Only the camera list is polled. Still images and video are fetched on
 * demand through the proxy routes in server/cameras-proxy.ts, only while a
 * camera is open in the drawer, and are never stored.
 */
import type { FastifyBaseLogger } from 'fastify';
import { loadCache, saveCache } from '../cache.ts';
import { inArea } from '../geo.ts';
import { fetchJson, type FeatureCollection, type SourceOptions } from './source.ts';

/** Districts that touch the area: 5 Central Coast, 6 Fresno/Kern, 7 LA/Ventura, 8 San Bernardino/Riverside, 9 Eastern Sierra, 11 San Diego/Imperial, 12 Orange. */
export const CAMERA_DISTRICTS = [5, 6, 7, 8, 9, 11, 12];

const BASE = process.env.CALTRANS_CCTV_URL || 'https://cwwp2.dot.ca.gov/data';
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

/** What the proxy needs to know about a camera. Never sent to the browser. */
export interface CameraLinks {
  image: URL;
  /** Folder of the HLS stream (ends with "/"), if the camera has one. */
  streamBase: URL | null;
  /** Playlist file name inside streamBase. */
  streamPlaylist: string | null;
}

/** Current links by camera id, refreshed with every poll of the list. */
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
  return `${BASE}/d${d}/cctv/cctvStatusD${dd}.json`;
}

interface DistrictList {
  features: unknown[];
  links: [string, CameraLinks][];
}
/** The same, as JSON. */
interface SavedList {
  features: unknown[];
  links: [string, { image: string; streamBase: string | null; streamPlaylist: string | null }][];
}
const SAVED_MAX_AGE_MS = 30 * 24 * 3_600_000;

export function camerasSource(userAgent: string, log: FastifyBaseLogger): Omit<SourceOptions, 'id'> {
  // Last good list per district, so one district failing keeps its cameras on the map.
  const lastGood = new Map<number, DistrictList>();
  let restoredAt = 0;
  // Lists saved by an earlier run: Caltrans can take minutes to send them.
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

  /** All districts' last good cameras; also refreshes the proxy's list of links. */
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
      if (!c || c.inService !== 'true') continue; // spec: hide out-of-service cameras
      const lat = Number(c.location?.latitude);
      const lon = Number(c.location?.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat === 0 || !inArea(lon, lat)) continue;
      const image = httpsUrl(c.imageData?.static?.currentImageURL, IMAGE_HOST);
      if (!image) continue;

      // The image folder name is stable and unique within a district.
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
          /** HLS playlist file name for /api/cameras/:id/video/:file, or empty. */
          video: streamBase ? streamPlaylist : '',
          refreshMin: Number(c.imageData.static.currentImageUpdateFrequency) || null,
        },
      });
    }
    return { features, links };
  }

  return {
    intervalMs: 15 * 60_000, // the list changes rarely; images are fetched live on demand
    timeoutMs: 180_000, // Los Angeles alone can take over a minute
    restore: () => (lastGood.size ? { data: collect(), at: restoredAt } : null),
    async fetch(signal) {
      const results = await Promise.allSettled(CAMERA_DISTRICTS.map((d) => loadDistrict(d, signal)));
      const failed: number[] = [];
      results.forEach((r, i) => {
        const d = CAMERA_DISTRICTS[i];
        if (r.status === 'fulfilled') {
          lastGood.set(d, r.value);
          saveCache(`cameras:d${d}`, r.value); // URLs become strings
        } else {
          failed.push(d);
          log.warn({ source: 'cameras', district: d, err: String(r.reason?.message ?? r.reason) }, 'district failed');
        }
      });
      if (failed.length === CAMERA_DISTRICTS.length && lastGood.size === 0) {
        const r = results[0] as PromiseRejectedResult;
        throw r.reason instanceof Error ? r.reason : new Error(String(r.reason));
      }
      if (failed.length === CAMERA_DISTRICTS.length) throw new Error('all districts failed');

      const fc = collect();
      if (failed.length) fc.note = `District${failed.length > 1 ? 's' : ''} ${failed.join(', ')} not updating`;
      return fc;
    },
  };
}
