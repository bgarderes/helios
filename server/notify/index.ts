/**
 * Phone alerts near My places. Looks at the data the sources already hold,
 * sends each event once (again only if it gets worse), waits through quiet
 * hours, and says so when a feed it relies on stops working.
 */
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { db } from '../db.ts';
import { miles } from '../geo.ts';
import type { LayerId, PolledSource } from '../sources/source.ts';
import { encrypted, send, SendError, setupProblem } from './bark.ts';
import { findHits, KINDS, SAME_SPOT_MI, type AlertPlace, type Hit, type Kind } from './rules.ts';

db.exec(`
  CREATE TABLE IF NOT EXISTS notify_settings (
    id    INTEGER PRIMARY KEY CHECK (id = 1),
    value TEXT    NOT NULL
  );
  -- One row per event already dealt with, so a restart repeats nothing.
  CREATE TABLE IF NOT EXISTS notify_events (
    key       TEXT    PRIMARY KEY,
    rank      INTEGER NOT NULL,
    places    TEXT    NOT NULL,
    lon       REAL,
    lat       REAL,
    last_seen INTEGER NOT NULL,
    held      INTEGER NOT NULL, -- waiting for quiet hours to end
    title     TEXT    NOT NULL,
    text      TEXT    NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notify_log (
    id     INTEGER PRIMARY KEY,
    at     INTEGER NOT NULL,
    title  TEXT    NOT NULL,
    text   TEXT    NOT NULL,
    urgent INTEGER NOT NULL,
    test   INTEGER NOT NULL
  );
`);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** After a start the feeds arrive one by one; waiting lets them come as one message. */
const WARMUP_MS = 2 * 60_000;
/** A condition unseen for this long is over; the next time is news again. */
const CLEARED_MS = 12 * HOUR;
/** Messages in any 24 hours, not counting urgent ones. */
const DAILY_CAP = 20;
const FEED_DOWN_MS = HOUR;

interface Settings {
  enabled: boolean;
  kinds: Record<Kind, boolean>;
  /** Places left out. New places are in by default. */
  mutedPlaces: number[];
  quiet: { on: boolean; from: number; to: number };
}

const DEFAULTS: Settings = {
  enabled: false,
  kinds: Object.fromEntries(KINDS.map((k) => [k.id, true])) as Record<Kind, boolean>,
  mutedPlaces: [],
  quiet: { on: true, from: 22, to: 7 },
};

const hourFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23' });
export function isQuiet(q: Settings['quiet'], now: number): boolean {
  if (!q.on || q.from === q.to) return false;
  const h = Number(hourFmt.format(now));
  return q.from < q.to ? h >= q.from && h < q.to : h >= q.from || h < q.to;
}

interface Row {
  key: string;
  rank: number;
  places: string;
  lon: number | null;
  lat: number | null;
  last_seen: number;
  held: number;
  title: string;
  text: string;
}

const sql = {
  get: db.prepare('SELECT * FROM notify_events WHERE key = ?'),
  spots: db.prepare('SELECT * FROM notify_events WHERE lon IS NOT NULL AND last_seen > ?'),
  held: db.prepare('SELECT * FROM notify_events WHERE held = 1 ORDER BY last_seen'),
  put: db.prepare('INSERT OR REPLACE INTO notify_events (key, rank, places, lon, lat, last_seen, held, title, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  seen: db.prepare('UPDATE notify_events SET last_seen = ? WHERE key = ?'),
  release: db.prepare('UPDATE notify_events SET held = 0 WHERE key = ?'),
  drop: db.prepare('DELETE FROM notify_events WHERE key = ?'),
  prune: db.prepare('DELETE FROM notify_events WHERE last_seen < ?'),
  log: db.prepare('INSERT INTO notify_log (at, title, text, urgent, test) VALUES (?, ?, ?, ?, ?)'),
  trim: db.prepare('DELETE FROM notify_log WHERE at < ?'),
  recent: db.prepare('SELECT at, title, text, urgent, test FROM notify_log ORDER BY id DESC LIMIT 15'),
  sentSince: db.prepare('SELECT COUNT(*) AS n FROM notify_log WHERE at > ? AND urgent = 0 AND test = 0'),
  places: db.prepare('SELECT id, name, lon, lat FROM places ORDER BY id'),
};

const bullets = (items: { title: string; text: string }[]) => items.map((i) => `• ${i.title}. ${i.text}`).join('\n');

/** The part of a source's note that matters to alerts. Water outages have no alert. */
const partsDown = (note = '') =>
  note
    .split('\n')
    .filter((l) => l && !l.includes('LADWP water'))
    .join('; ');

export class Notifier {
  /** Called when the set of feeds to keep running may have changed. */
  onChange?: () => void;
  private settings: Settings;
  private sources: PolledSource[];
  private log: FastifyBaseLogger;
  private timer: NodeJS.Timeout;
  private soon: NodeJS.Timeout | undefined;
  private busy = false;
  private warmUntil = Date.now() + WARMUP_MS;
  private waitUntil = 0;
  private lastError: string | null = null;
  private lastTest = 0;
  private lastTick = 0;
  /** Since when each feed has been down, wholly (`all:`) or at least in part (`any:`). */
  private downSince = new Map<string, number>();

  constructor(sources: PolledSource[], log: FastifyBaseLogger) {
    this.sources = sources;
    this.log = log.child({ part: 'notify' });
    const row = db.prepare('SELECT value FROM notify_settings WHERE id = 1').get() as { value: string } | undefined;
    const saved = row ? (JSON.parse(row.value) as Partial<Settings>) : {};
    this.settings = { ...DEFAULTS, ...saved, kinds: { ...DEFAULTS.kinds, ...saved.kinds } };
    this.timer = setInterval(() => void this.run(), 60_000);
  }

  stop(): void {
    clearInterval(this.timer);
    clearTimeout(this.soon);
  }

  private active(): boolean {
    return this.settings.enabled && setupProblem() === null;
  }

  /** Feeds that must keep running with no browser open. */
  needs(id: LayerId): boolean {
    return this.active() && KINDS.some((k) => this.settings.kinds[k.id] && k.sources.includes(id));
  }

  /** New data arrived. Wait a moment, so feeds that arrive together are looked at together. */
  changed(id: LayerId): void {
    if (!this.needs(id)) return;
    clearTimeout(this.soon);
    this.soon = setTimeout(() => void this.run(), 2000);
  }

  private async run(): Promise<void> {
    if (this.busy) return; // the next minute picks up whatever arrived meanwhile
    this.busy = true;
    try {
      await this.evaluate(Date.now());
    } catch (err) {
      if (err instanceof SendError) {
        this.waitUntil = Date.now() + err.waitMs;
        this.lastError = err.message;
        this.log.warn({ err: err.message }, 'alert not sent, will retry');
      } else this.log.error({ err }, 'alert check failed');
    } finally {
      this.busy = false;
    }
  }

  private async evaluate(now: number): Promise<void> {
    const feeds = this.brokenFeeds(now);
    if (!this.active() || now < this.warmUntil || now < this.waitUntil) return;

    const places = (sql.places.all() as unknown as AlertPlace[]).filter((p) => !this.settings.mutedPlaces.includes(p.id));
    const data = Object.fromEntries(this.sources.map((s) => [s.id, s.data]));
    const hits = [...findHits(data, places, now).filter((h) => this.settings.kinds[h.kind as Kind]), ...feeds];
    const news = hits.filter((h) => this.isNews(h, now));

    const urgent = news.filter((h) => h.urgent);
    if (urgent.length > 3) await this.deliver(`${urgent.length} urgent alerts near your places`, urgent, now, true);
    else for (const h of urgent) await this.deliver(h.title, [h], now, true);

    const normal = news.filter((h) => !h.urgent);
    const room = DAILY_CAP - (sql.sentSince.get(now - DAY) as { n: number }).n;
    if (isQuiet(this.settings.quiet, now) || room <= 0) {
      for (const h of normal) this.remember(h, now, true);
      return;
    }
    const held = sql.held.all() as unknown as Row[];
    if (held.length) {
      await this.post(held.length === 1 ? held[0].title : `${held.length} alerts held back earlier`, held.length === 1 ? held[0].text : bullets(held), false);
      for (const r of held) sql.release.run(r.key);
    }
    if (normal.length > 2) await this.deliver(`${normal.length} alerts near your places`, normal, now, false);
    else for (const h of normal) await this.deliver(h.title, [h], now, false);
    sql.prune.run(now - 30 * DAY);
    sql.trim.run(now - 30 * DAY);
  }

  /** Not reported yet, or worse than when it was. Also notes that known events are still going on. */
  private isNews(h: Hit, now: number): boolean {
    if (h.at) {
      const [lon, lat] = h.at;
      const same = (sql.spots.all(now - DAY) as unknown as Row[]).find((r) => miles(lon, lat, r.lon!, r.lat!) <= SAME_SPOT_MI);
      if (same) h.key = same.key;
    }
    const row = sql.get.get(h.key) as Row | undefined;
    if (!row) return true;
    if (h.condition && now - row.last_seen > CLEARED_MS) return true;
    const known = JSON.parse(row.places) as number[];
    if (h.rank > row.rank || (h.condition && h.places.some((p) => !known.includes(p)))) return true;
    sql.seen.run(now, h.key);
    return false;
  }

  private remember(h: Hit, now: number, held: boolean): void {
    sql.put.run(h.key, h.rank, JSON.stringify(h.places), h.at?.[0] ?? null, h.at?.[1] ?? null, now, held ? 1 : 0, h.title, h.text);
  }

  /** Sends, then remembers: a failed message stays news and is tried again. */
  private async deliver(title: string, hits: Hit[], now: number, urgent: boolean): Promise<void> {
    await this.post(title, hits.length === 1 ? hits[0].text : bullets(hits), urgent);
    for (const h of hits) this.remember(h, now, false);
  }

  private async post(title: string, text: string, urgent: boolean, test = false): Promise<void> {
    await send(title, text, urgent);
    this.lastError = null;
    this.waitUntil = 0;
    sql.log.run(Date.now(), title, text, urgent ? 1 : 0, test ? 1 : 0);
    this.log.info({ urgent, test }, 'alert sent'); // no place names in the log
  }

  /** Silence must not look like safety: report a feed that has failed, even in part, for an hour without a break. */
  private brokenFeeds(now: number): Hit[] {
    if (now - this.lastTick > 5 * 60_000) this.downSince.clear(); // the computer was asleep
    this.lastTick = now;
    const out: Hit[] = [];
    for (const s of this.sources) {
      const key = `feed:${s.id}`;
      const failed = s.status.state === 'failed';
      const missing = s.status.state === 'ok' ? partsDown(s.status.note) : '';
      const lasting = (what: string, down: boolean): boolean => {
        if (!down || !this.needs(s.id)) {
          this.downSince.delete(what);
          return false;
        }
        const since = this.downSince.get(what) ?? now;
        this.downSince.set(what, since);
        return now - since >= FEED_DOWN_MS;
      };
      const all = lasting(`all:${s.id}`, failed);
      const any = lasting(`any:${s.id}`, failed || missing !== '');
      if (s.status.state === 'ok' && !missing) sql.drop.run(key);
      if (!all && !(any && missing)) continue;
      const kind = KINDS.find((k) => k.sources.includes(s.id))!;
      const source = s.id === 'calfire' ? 'CAL FIRE ' : s.id === 'fires' ? 'satellite ' : '';
      out.push({
        key,
        kind: 'feed',
        urgent: false,
        rank: all ? 1 : 0, // partly down, then wholly: worth a second message
        title: `${kind.label}: alerts ${all ? 'not working' : 'only partly working'}`,
        text: all ? `The ${source}feed has been down for over an hour, so events may be missed.` : `Part of the ${source}feed has been down for over an hour (${missing}), so events may be missed.`,
        places: [],
      });
    }
    return out;
  }

  // ---------------------------------------------------------------- panel

  private state() {
    const noHeat = this.sources.find((s) => s.id === 'fires')?.status.state === 'nokey';
    return {
      problem: setupProblem(),
      encrypted,
      lastError: this.lastError,
      settings: this.settings,
      kinds: KINDS.map(({ id, label, rule }) => ({ id, label, rule: id === 'fire' && noHeat ? `${rule} CAL FIRE only: satellite detections need a key.` : rule })),
      recent: (sql.recent.all() as { urgent: number; test: number }[]).map((r) => ({ ...r, urgent: r.urgent === 1, test: r.test === 1 })),
    };
  }

  register(app: FastifyInstance): void {
    app.get('/api/notify', async () => this.state());

    const hour = { type: 'integer', minimum: 0, maximum: 23 };
    const settingsSchema = {
      type: 'object',
      required: ['enabled', 'kinds', 'mutedPlaces', 'quiet'],
      additionalProperties: false,
      properties: {
        enabled: { type: 'boolean' },
        kinds: { type: 'object', required: KINDS.map((k) => k.id), additionalProperties: false, properties: Object.fromEntries(KINDS.map((k) => [k.id, { type: 'boolean' }])) },
        mutedPlaces: { type: 'array', maxItems: 100, items: { type: 'integer' } },
        quiet: { type: 'object', required: ['on', 'from', 'to'], additionalProperties: false, properties: { on: { type: 'boolean' }, from: hour, to: hour } },
      },
    };
    app.put('/api/notify', { schema: { body: settingsSchema } }, async (req) => {
      const next = req.body as Settings;
      if (next.enabled && !this.settings.enabled) this.warmUntil = Date.now() + WARMUP_MS;
      this.settings = next;
      db.prepare('INSERT OR REPLACE INTO notify_settings (id, value) VALUES (1, ?)').run(JSON.stringify(next));
      this.onChange?.();
      return this.state();
    });

    const testSchema = { type: 'object', required: ['urgent'], additionalProperties: false, properties: { urgent: { type: 'boolean' } } };
    app.post('/api/notify/test', { schema: { body: testSchema } }, async (req, reply) => {
      if (Date.now() - this.lastTest < 5000) return reply.code(429).send({ error: 'Wait a few seconds between tests.' });
      this.lastTest = Date.now();
      const { urgent } = req.body as { urgent: boolean };
      try {
        await this.post(urgent ? 'Urgent test from BASINWATCH' : 'Test from BASINWATCH', urgent ? 'Urgent alerts look and sound like this.' : 'Alerts near your places will look like this.', urgent, true);
      } catch (err) {
        return reply.code(502).send({ error: (err as Error).message });
      }
      return this.state();
    });
  }
}
