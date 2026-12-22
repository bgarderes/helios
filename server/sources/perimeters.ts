/**
 * Mapped fire edges: the National Interagency Fire Center's current perimeters
 * (WFIGS). Public, no key. https://data-nifc.opendata.arcgis.com/
 *
 * Edges are drawn from flights, satellites or crews on foot, often once a day,
 * so a fast fire is larger than its outline. Many small fires never get one.
 */
import { area } from '../config.ts';
import type { AreaGeom } from '../geo.ts';
import { fetchJson, type FeatureCollection, type SourceOptions } from './source.ts';

const LAYER = process.env.PERIMETERS_URL || 'https://services3.arcgis.com/T4QMspbfLg3qTGWY/arcgis/rest/services/WFIGS_Interagency_Perimeters_Current/FeatureServer/0';
const ACTIVE_MS = 30 * 24 * 3_600_000;

interface Raw {
  geometry: AreaGeom | null;
  properties: Record<string, string | number | null>;
}

export function parsePerimeters(rows: Raw[], now: number) {
  return rows.flatMap(({ geometry, properties: p }) => {
    if (!geometry) return [];
    const num = (k: string) => (typeof p[k] === 'number' ? (p[k] as number) : null);
    const mapped = num('poly_PolygonDateTime') ?? num('poly_DateCurrent');
    const started = num('attr_FireDiscoveryDateTime');
    const contained = num('attr_PercentContained');
    const out = num('attr_FireOutDateTime');
    // Fires stay in this list all year, and containment is often never filled in: also ask for recent news.
    const active = out === null && (contained ?? 0) < 100 && now - Math.max(mapped ?? 0, started ?? 0) < ACTIVE_MS;
    return [
      {
        geometry,
        properties: {
          id: String(p.attr_IrwinID ?? p.GlobalID),
          name: String(p.attr_IncidentName ?? p.poly_IncidentName ?? 'Unnamed').trim(),
          acres: num('poly_GISAcres') ?? num('attr_IncidentSize'),
          contained,
          county: p.attr_POOCounty ?? null,
          method: p.poly_MapMethod ?? null,
          planned: p.attr_IncidentTypeCategory === 'RX',
          mapped,
          started,
          active,
        },
      },
    ];
  });
}

export function perimetersSource(userAgent: string): Omit<SourceOptions, 'id'> {
  const b = area.bbox;
  const query = new URLSearchParams({
    where: "attr_POOState='US-CA'",
    outFields: 'GlobalID,poly_IncidentName,poly_GISAcres,poly_DateCurrent,poly_PolygonDateTime,poly_MapMethod,attr_IrwinID,attr_IncidentName,attr_IncidentSize,attr_PercentContained,attr_FireDiscoveryDateTime,attr_FireOutDateTime,attr_IncidentTypeCategory,attr_POOCounty',
    geometry: [b.west, b.south, b.east, b.north].join(','),
    geometryType: 'esriGeometryEnvelope',
    inSR: '4326',
    outSR: '4326',
    geometryPrecision: '5',
    maxAllowableOffset: '0.0002',
    f: 'geojson',
  });
  return {
    intervalMs: 10 * 60_000,
    async fetch(signal): Promise<FeatureCollection> {
      const r = await fetchJson<{ features?: Raw[]; error?: { message?: string } }>(`${LAYER}/query?${query}`, { signal, headers: { 'User-Agent': userAgent } });
      if (!Array.isArray(r.features)) throw new Error(`NIFC perimeters: ${r.error?.message ?? 'unexpected reply'}`);
      const list = parsePerimeters(r.features, Date.now());
      const active = list.filter((f) => f.properties.active).length;
      return {
        type: 'FeatureCollection',
        features: list.map((f) => ({ type: 'Feature', id: f.properties.id, ...f })),
        count: active,
        detail: `${active} active, ${list.length - active} contained or old`,
      };
    },
  };
}
