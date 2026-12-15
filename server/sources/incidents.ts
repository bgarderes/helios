/**
 * Road incidents: CHP's live CAD feed (statewide XML, every log CHP dispatch
 * currently has open). https://media.chp.ca.gov/sa_xml/sa.xml
 *
 * The feed is plain, regular XML, so it is read with a few patterns instead
 * of an XML library. Coordinates come as "38773246:120292103" (micro-degrees,
 * west longitude positive). Times are Pacific wall-clock times.
 */
import { inArea } from '../geo.ts';
import type { FeatureCollection, SourceOptions } from './source.ts';

const URL_SA = process.env.CHP_CAD_URL || 'https://media.chp.ca.gov/sa_xml/sa.xml';

export type IncidentKind = 'collision' | 'hazard' | 'fire' | 'closure' | 'weather' | 'other';

/** Sort a CHP log type ("1182-Trfc Collision-No Inj") into a few map colors. */
export function incidentKind(type: string): IncidentKind {
  const t = type.toUpperCase();
  if (/COLLISION|^2000[12]|HIT AND RUN/.test(t)) return 'collision';
  if (/^CLOSURE|SIGALERT|ROAD CLOSED/.test(t)) return 'closure';
  if (/FIRE/.test(t)) return 'fire';
  if (/^FOG|^WIND|^1013|WEATHER|^SNOW|^FLOOD|ESCORT FOR ROAD/.test(t)) return 'weather';
  if (/^1125|HAZARD|^ANIMAL|^23114|DEBRIS|SPILL/.test(t)) return 'hazard';
  return 'other';
}

/** Collisions with injuries, fires and closures are drawn larger. */
function isMajor(type: string, kind: IncidentKind): boolean {
  return kind === 'fire' || kind === 'closure' || /MAJOR INJ|1141|W\/INJ|FATAL|1144/i.test(type);
}

const MONTHS: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};

const ptParts = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  hourCycle: 'h23',
});

/** Pacific wall-clock time to epoch ms (handles PST/PDT). */
export function pacificToEpoch(y: number, mo: number, d: number, h: number, mi: number): number {
  const asUtc = Date.UTC(y, mo, d, h, mi);
  const p = Object.fromEntries(ptParts.formatToParts(asUtc).map((x) => [x.type, x.value]));
  const wall = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute));
  return asUtc + (asUtc - wall);
}

/** "Dec 14 2026  4:57PM" → epoch ms, or null. */
function parseChpTime(s: string): number | null {
  const m = /^(\w{3}) +(\d{1,2}) +(\d{4}) +(\d{1,2}):(\d{2})(AM|PM)$/.exec(s.trim());
  if (!m || MONTHS[m[1]] === undefined) return null;
  let h = Number(m[4]) % 12;
  if (m[6] === 'PM') h += 12;
  return pacificToEpoch(Number(m[3]), MONTHS[m[1]], Number(m[2]), h, Number(m[5]));
}

function decode(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&');
}

/** Text of <tag>"..."</tag>, without the quotes CHP wraps every value in. */
function field(block: string, tag: string): string {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(block);
  if (!m) return '';
  return decode(m[1].trim().replace(/^"|"$/g, '').trim());
}

/** Communication centers, for the drawer ("Inland", "Border", ...). */
const CENTERS: Record<string, string> = {
  BCCC: 'Border (San Diego)',
  BFCC: 'Bakersfield',
  BICC: 'Bishop',
  BSCC: 'Barstow',
  ICCC: 'Indio',
  INCC: 'Inland (San Bernardino/Riverside)',
  LACC: 'Los Angeles',
  OCCC: 'Orange County',
  SLCC: 'San Luis Obispo',
  VTCC: 'Ventura',
  FRCC: 'Fresno',
  MRCC: 'Merced',
};

export function parseChp(xml: string): unknown[] {
  const features: unknown[] = [];
  // Each <Dispatch ID = "LACC"> section holds that center's logs.
  for (const section of xml.split(/<Dispatch ID\s*=\s*"/).slice(1)) {
    const center = /^(\w+)"/.exec(section)?.[1] ?? '';
    for (const m of section.matchAll(/<Log ID\s*=\s*"([^"]+)">([\s\S]*?)<\/Log>/g)) {
      const [, logId, block] = m;
      const ll = /^(\d+):(\d+)$/.exec(field(block, 'LATLON'));
      if (!ll) continue;
      const lat = Number(ll[1]) / 1e6;
      const lon = -Number(ll[2]) / 1e6;
      if (!lat || !inArea(lon, lat)) continue;

      const type = field(block, 'LogType');
      const kind = incidentKind(type);
      const details: { t: number | null; text: string }[] = [];
      for (const d of block.matchAll(/<details>([\s\S]*?)<\/details>/g)) {
        const text = field(d[1], 'IncidentDetail').replace(/\s*\[Shared\]\s*$/, '').replace(/^\[\d+\]\s*/, '');
        if (text) details.push({ t: parseChpTime(field(d[1], 'DetailTime')), text });
      }
      const id = `${center}-${logId}`;
      features.push({
        type: 'Feature',
        id,
        geometry: { type: 'Point', coordinates: [Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5] },
        properties: {
          id,
          // "1182-Trfc Collision-No Inj" → "Traffic Collision – No Inj"
          type:
            type
              .replace(/^[\w/]+-(?=\S)/, '')
              .replace(/\bTrfc\b/g, 'Traffic')
              .replace(/\b1141 ?Enrt\b/g, 'Ambulance En Route')
              .replace(/\bUnkn\b/g, 'Unknown')
              .replace(/\bInj\b/g, 'Injuries')
              .replace(/(\S)-(\S)/g, '$1 – $2') || 'Incident',
          code: /^([\w/]+)-/.exec(type)?.[1] ?? '',
          kind,
          major: isMajor(type, kind),
          time: parseChpTime(field(block, 'LogTime')),
          location: field(block, 'Location'),
          desc: field(block, 'LocationDesc'),
          area: field(block, 'Area'),
          center: CENTERS[center] ?? center,
          // Newest first, as CHP lists them. Kept short: the drawer shows the latest notes.
          details: details.slice(0, 12),
        },
      });
    }
  }
  return features;
}

export function incidentsSource(userAgent: string): Omit<SourceOptions, 'id'> {
  return {
    intervalMs: 2 * 60_000,
    async fetch(signal): Promise<FeatureCollection> {
      const res = await fetch(URL_SA, { signal, headers: { 'User-Agent': userAgent, Accept: 'text/xml' } });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(URL_SA).host}`);
      const xml = await res.text();
      if (!xml.includes('<State')) throw new Error('unexpected format from CHP');
      return { type: 'FeatureCollection', features: parseChp(xml) };
    },
  };
}
