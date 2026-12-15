/**
 * Earthquakes: USGS FDSN event web service, GeoJSON.
 * https://earthquake.usgs.gov/fdsnws/event/1/
 * Last 7 days, M1.0+, inside the area (clipped to California).
 */
import { area } from '../config.ts';
import { inArea } from '../geo.ts';
import { fetchJson, type FeatureCollection, type SourceOptions } from './source.ts';

const ENDPOINT = process.env.USGS_FDSN_URL || 'https://earthquake.usgs.gov/fdsnws/event/1/query';
const DAYS = 7;
const MIN_MAG = 1.0;

interface UsgsFeature {
  id: string;
  geometry: { coordinates: [number, number, number] };
  properties: {
    mag: number | null;
    magType: string | null;
    place: string | null;
    time: number;
    updated: number;
    url: string;
    status: string;
    tsunami: number;
    felt: number | null;
    alert: string | null;
    type: string;
  };
}

export function quakesSource(userAgent: string): Omit<SourceOptions, 'id'> {
  return {
    intervalMs: 60_000,
    async fetch(signal) {
      const { south, north, west, east } = area.bbox;
      // Round the start to the minute so repeat queries are identical within a minute (cache-friendly).
      const start = new Date(Math.floor((Date.now() - DAYS * 86_400_000) / 60_000) * 60_000);
      const params = new URLSearchParams({
        format: 'geojson',
        eventtype: 'earthquake',
        starttime: start.toISOString().slice(0, 19),
        minmagnitude: String(MIN_MAG),
        minlatitude: String(south),
        maxlatitude: String(north),
        minlongitude: String(west),
        maxlongitude: String(east),
        orderby: 'time',
      });
      const json = await fetchJson<{ features: UsgsFeature[] }>(`${ENDPOINT}?${params}`, {
        signal,
        headers: { 'User-Agent': userAgent, Accept: 'application/json' },
      });

      const features = json.features
        .filter((f) => inArea(f.geometry.coordinates[0], f.geometry.coordinates[1]))
        .map((f) => ({
          type: 'Feature',
          id: f.id,
          geometry: { type: 'Point', coordinates: [f.geometry.coordinates[0], f.geometry.coordinates[1]] },
          properties: {
            id: f.id,
            mag: f.properties.mag ?? 0,
            magType: f.properties.magType,
            place: f.properties.place,
            time: f.properties.time,
            depthKm: f.geometry.coordinates[2],
            url: f.properties.url,
            status: f.properties.status,
            tsunami: f.properties.tsunami,
            felt: f.properties.felt,
            pager: f.properties.alert,
          },
        }));
      return { type: 'FeatureCollection', features } satisfies FeatureCollection;
    },
  };
}
