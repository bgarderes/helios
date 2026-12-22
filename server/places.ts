/**
 * "My places": a few saved points (home, work). They live only in the local
 * database under data/, are never sent to a data provider and never logged.
 */
import type { FastifyInstance } from 'fastify';
import { area, config } from './config.ts';
import { getDb } from './runtime.ts';
import { inBBox } from './geo.ts';
import { loadPlaceForecast } from './notify/nws-brief.ts';

export function initPlacesSchema(): void {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS places (
      id         INTEGER PRIMARY KEY,
      name       TEXT    NOT NULL,
      kind       TEXT    NOT NULL,
      address    TEXT,
      lon        REAL    NOT NULL,
      lat        REAL    NOT NULL,
      approx     INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
  `);
}

const MAX_PLACES = 20;
const KINDS = ['home', 'work', 'other'];

interface PlaceBody {
  name: string;
  kind: string;
  address?: string | null;
  lon: number;
  lat: number;
}

const bodySchema = {
  type: 'object',
  required: ['name', 'kind', 'lon', 'lat'],
  additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 60, pattern: '\\S' },
    kind: { type: 'string', enum: KINDS },
    address: { type: ['string', 'null'], maxLength: 200 },
    lon: { type: 'number' },
    lat: { type: 'number' },
  },
};
const params = { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] };

const list = () =>
  (getDb().prepare('SELECT id, name, kind, address, lon, lat, approx FROM places ORDER BY id').all() as { approx: number }[]).map((p) => ({ ...p, approx: p.approx === 1 }));

export function registerPlaces(app: FastifyInstance): void {
  initPlacesSchema();
  app.get('/api/places', async () => list());

  app.post('/api/places', { schema: { body: bodySchema } }, async (req, reply) => {
    const b = req.body as PlaceBody;
    if (!inBBox(b.lon, b.lat, area.bbox)) return reply.code(400).send({ error: 'outside_area' });
    if (list().length >= MAX_PLACES) return reply.code(409).send({ error: 'too_many_places' });
    getDb().prepare('INSERT INTO places (name, kind, address, lon, lat, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(b.name.trim(), b.kind, b.address?.trim() || null, b.lon, b.lat, Date.now());
    return list();
  });

  /** Replaces a place. Whoever edits it has put it where they want it, so it stops being approximate once moved. */
  app.put('/api/places/:id', { schema: { body: bodySchema, params } }, async (req, reply) => {
    const { id } = req.params as { id: number };
    const b = req.body as PlaceBody;
    if (!inBBox(b.lon, b.lat, area.bbox)) return reply.code(400).send({ error: 'outside_area' });
    const r = getDb()
      .prepare('UPDATE places SET approx = CASE WHEN lon = ?4 AND lat = ?5 THEN approx ELSE 0 END, name = ?1, kind = ?2, address = ?3, lon = ?4, lat = ?5 WHERE id = ?6')
      .run(b.name.trim(), b.kind, b.address?.trim() || null, b.lon, b.lat, id);
    return r.changes ? list() : reply.code(404).send({ error: 'not_found' });
  });

  app.get('/api/places/:id/weather', { schema: { params } }, async (req, reply) => {
    const { id } = req.params as { id: number };
    const row = getDb().prepare('SELECT id, name, lon, lat FROM places WHERE id = ?').get(id) as { id: number; name: string; lon: number; lat: number } | undefined;
    if (!row) return reply.code(404).send({ error: 'not_found' });
    try {
      const data = await loadPlaceForecast(row, config.userAgent);
      return reply.header('Cache-Control', 'private, max-age=300').send(data);
    } catch {
      return reply.code(502).send({ error: 'weather_unavailable' });
    }
  });

  app.delete('/api/places/:id', { schema: { params } }, async (req, reply) => {
    const r = getDb().prepare('DELETE FROM places WHERE id = ?').run((req.params as { id: number }).id);
    return r.changes ? list() : reply.code(404).send({ error: 'not_found' });
  });
}
