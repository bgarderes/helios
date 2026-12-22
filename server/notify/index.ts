/**
 * Phone alerts near My places. Looks at the data the sources already hold,
 * sends each event once (again only if it gets worse), waits through quiet
 * hours, and says so when a feed it relies on stops working.
 */
import type { FastifyInstance } from 'fastify';
import { loadCache, saveCache } from '../cache.ts';
import { config } from '../config.ts';
import { getDb, getEnv, type Logger } from '../runtime.ts';
import { miles } from '../geo.ts';
import { baselines } from '../history.ts';
import type { LayerId, PolledSource } from '../sources/source.ts';
import { isEncrypted, send, SendError, setupProblem } from './bark.ts';
import { BRIEF_FEEDS, buildBrief, loadWeather, type PlaceWeather } from './brief.ts';
import { findHits, KINDS, SAME_SPOT_MI, type AlertPlace, type Hit, type Kind } from './rules.ts';

export function initNotifySchema(): void {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS notify_settings (
      id    INTEGER PRIMARY KEY CHECK (id = 1),
      value TEXT    NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notify_events (
      key       TEXT    PRIMARY KEY,
      rank      INTEGER NOT NULL,
      places    TEXT    NOT NULL,
      lon       REAL,
      lat       REAL,
      last_seen INTEGER NOT NULL,
      held      INTEGER NOT NULL,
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
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** After a start the feeds arrive one by one; waiting lets them come as one message. */
const WARMUP_MS = 2 * 60_000;
/** A condition unseen for this long is over; the next time is news again. */
const CLEARED_MS = 12 * HOUR;
/** Messages in any 24 hours, not counting urgent ones. */
const DAILY_CAP = 20;
const FEED_DOWN_MS = HOUR;
/** The brief's feeds start this long before it, and it waits this much longer for slow ones. */
const BRIEF_LEAD_MIN = 10;
const BRIEF_PATIENCE_MS = 5 * 60_000;
/** Computer asleep at brief time: still send it on waking, up to this much later. */
const BRIEF_LATE_MIN = 180;
const BRIEF_FRESH_MS = HOUR;

interface Settings {
  enabled: boolean;
  kinds: Record<Kind, boolean>;
  /** Places left out. New places are in by default. */
  mutedPlaces: number[];
  quiet: { on: boolean; from: number; to: number };
  /** The morning brief; `time` is Pacific, HH:MM. */
  brief: { on: boolean; time: string };
}

const DEFAULTS: Settings = {
  enabled: false,
  kinds: Object.fromEntries(KINDS.map((k) => [k.id, true])) as Record<Kind, boolean>,
  mutedPlaces: [],
  quiet: { on: true, from: 22, to: 7 },
  brief: { on: true, time: '07:00' },
};

const clockFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** Minutes since the brief was due today (negative before it), and today's date, both Pacific. */
export function sinceBrief(time: string, now: number): { minutes: number; day: string } {
  const p = Object.fromEntries(clockFmt.formatToParts(now).map((x) => [x.type, x.value]));
  const [h, m] = time.split(':').map(Number);
  return { minutes: Number(p.hour) * 60 + Number(p.minute) - (h * 60 + m), day: `${p.year}-${p.month}-${p.day}` };
}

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

const q = () => {
  const d = getDb();
  return {
    get: (key: string) => d.prepare('SELECT * FROM notify_events WHERE key = ?').get(key),
    spots: (since: number) => d.prepare('SELECT * FROM notify_events WHERE lon IS NOT NULL AND last_seen > ?').all(since),
    held: () => d.prepare('SELECT * FROM notify_events WHERE held = 1 ORDER BY last_seen').all(),
    put: (key: string, rank: number, places: string, lon: number | null, lat: number | null, lastSeen: number, held: number, title: string, text: string) =>
      d.prepare('INSERT OR REPLACE INTO notify_events (key, rank, places, lon, lat, last_seen, held, title, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(key, rank, places, lon, lat, lastSeen, held, title, text),
    seen: (now: number, key: string) => d.prepare('UPDATE notify_events SET last_seen = ? WHERE key = ?').run(now, key),
    release: (key: string) => d.prepare('UPDATE notify_events SET held = 0 WHERE key = ?').run(key),
    drop: (key: string) => d.prepare('DELETE FROM notify_events WHERE key = ?').run(key),
    prune: (before: number) => d.prepare('DELETE FROM notify_events WHERE last_seen < ?').run(before),
    log: (at: number, title: string, text: string, urgent: number, test: number) =>
      d.prepare('INSERT INTO notify_log (at, title, text, urgent, test) VALUES (?, ?, ?, ?, ?)').run(at, title, text, urgent, test),
    trim: (before: number) => d.prepare('DELETE FROM notify_log WHERE at < ?').run(before),
    recent: () => d.prepare('SELECT at, title, text, urgent, test FROM notify_log ORDER BY id DESC LIMIT 15').all(),
    sentSince: (since: number) => d.prepare('SELECT COUNT(*) AS n FROM notify_log WHERE at > ? AND urgent = 0 AND test = 0').get(since),
    places: () => d.prepare('SELECT id, name, lon, lat FROM places ORDER BY id').all(),
  };
};

export interface NotifierOptions {
  /** Override weather loader (e.g. NWS gridpoint JSON on Workers Free). */
  weatherLoader?: (places: AlertPlace[], now: number, userAgent: string) => Promise<Map<number, PlaceWeather>>;
  /** Set false when driven by Durable Object alarms instead of setInterval. */
  autoTick?: boolean;
}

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
  private log: Logger;
  private weatherLoader: (places: AlertPlace[], now: number, userAgent: string) => Promise<Map<number, PlaceWeather>>;
  private timer: ReturnType<typeof setInterval> | undefined;
  private soon: ReturnType<typeof setTimeout> | undefined;
  private busy = false;
  private warmUntil = Date.now() + WARMUP_MS;
  private waitUntil = 0;
  private lastError: string | null = null;
  private lastTest = 0;
  private lastTick = 0;
  private downSince = new Map<string, number>();
  private briefSince = 0;
  private briefTick = 0;

  constructor(sources: PolledSource[], log: Logger, opts: NotifierOptions = {}) {
    this.sources = sources;
    this.log = log.child({ part: 'notify' });
    this.weatherLoader = opts.weatherLoader ?? loadWeather;
    initNotifySchema();
    const row = getDb().prepare('SELECT value FROM notify_settings WHERE id = 1').get() as { value: string } | undefined;
    const saved = row ? (JSON.parse(row.value) as Partial<Settings>) : {};
    this.settings = { ...DEFAULTS, ...saved, kinds: { ...DEFAULTS.kinds, ...saved.kinds } };
    if (opts.autoTick !== false) {
      this.timer = setInterval(() => {
        this.briefWindow(Date.now());
        void this.run();
      }, 60_000);
    }
  }

  /** Run one check cycle explicitly (used by Durable Object alarm()). */
  async tick(now = Date.now()): Promise<void> {
    this.briefWindow(now);
    await this.run();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.soon) clearTimeout(this.soon);
  }

  /** Public settings/state snapshot for API routes. */
  getState() {
    return this.state();
  }

  updateSettings(next: Settings) {
    if (next.enabled && !this.settings.enabled) this.warmUntil = Date.now() + WARMUP_MS;
    this.settings = next;
    getDb().prepare('INSERT OR REPLACE INTO notify_settings (id, value) VALUES (1, ?)').run(JSON.stringify(next));
    this.briefWindow(Date.now());
    this.onChange?.();
    return this.state();
  }

  hasPlaces(): boolean {
    return this.places().length > 0;
  }

  async previewBrief(now = Date.now()): Promise<{ title: string; text: string }> {
    return this.makeBrief(now);
  }

  async sendBriefNow(now = Date.now()): Promise<{ ok: true; state: ReturnType<Notifier['state']> } | { ok: false; status: number; error: string }> {
    if (Date.now() - this.lastTest < 5000) return { ok: false, status: 429, error: 'Wait a few seconds between tests.' };
    if (!this.places().length) return { ok: false, status: 409, error: 'Add a place first: the brief is about your places.' };
    this.lastTest = Date.now();
    try {
      const { title, text } = await this.makeBrief(now);
      await this.post(title, text, false, true);
    } catch (err) {
      return { ok: false, status: 502, error: (err as Error).message };
    }
    return { ok: true, state: this.state() };
  }

  async sendTest(urgent: boolean): Promise<{ ok: true; state: ReturnType<Notifier['state']> } | { ok: false; status: number; error: string }> {
    if (Date.now() - this.lastTest < 5000) return { ok: false, status: 429, error: 'Wait a few seconds between tests.' };
    this.lastTest = Date.now();
    try {
      await this.post(
        urgent ? 'Urgent test from Helios' : 'Test from Helios',
        urgent ? 'Urgent alerts look and sound like this.' : 'Alerts near your places will look like this.',
        urgent,
        true,
      );
    } catch (err) {
      return { ok: false, status: 502, error: (err as Error).message };
    }
    return { ok: true, state: this.state() };
  }

  private active(): boolean {
    return this.settings.enabled && setupProblem() === null;
  }

  /** Feeds that must keep running with no browser open. */
  needs(id: LayerId): boolean {
    return this.alertsNeed(id) || (this.briefSince > 0 && id in BRIEF_FEEDS);
  }

  /** Is the brief coming up, or due and not sent? Starts and stops its feeds. */
  private briefWindow(now: number): void {
    const { on, time } = this.settings.brief;
    const { minutes, day } = sinceBrief(time, now);
    const open = this.active() && on && minutes >= -BRIEF_LEAD_MIN && minutes < BRIEF_LATE_MIN && loadCache<string>('brief-sent', 2 * DAY)?.value !== day;
    const slept = now - this.briefTick > 5 * 60_000;
    this.briefTick = now;
    if (open === this.briefSince > 0 && !(open && slept)) return;
    this.briefSince = open ? now : 0;
    this.onChange?.();
  }

  private alertsNeed(id: LayerId): boolean {
    return this.active() && KINDS.some((k) => this.settings.kinds[k.id] && k.sources.includes(id));
  }

  /** New data arrived. Wait a moment, so feeds that arrive together are looked at together. */
  changed(id: LayerId): void {
    if (!this.alertsNeed(id)) return;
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
      } else this.log.warn({ err: String(err) }, 'alert check failed');
    } finally {
      this.busy = false;
    }
  }

  private async evaluate(now: number): Promise<void> {
    const feeds = this.brokenFeeds(now);
    if (!this.active() || now < this.warmUntil || now < this.waitUntil) return;

    const places = this.places();
    const data = this.data();
    const hits = [...findHits(data, places, now).filter((h) => this.settings.kinds[h.kind as Kind]), ...feeds];
    const news = hits.filter((h) => this.isNews(h, now));

    const urgent = news.filter((h) => h.urgent);
    if (urgent.length > 3) await this.deliver(`${urgent.length} urgent alerts near your places`, urgent, now, true);
    else for (const h of urgent) await this.deliver(h.title, [h], now, true);

    const normal = news.filter((h) => !h.urgent);
    const room = DAILY_CAP - (q().sentSince(now - DAY) as { n: number }).n;
    if (isQuiet(this.settings.quiet, now) || room <= 0) {
      for (const h of normal) this.remember(h, now, true);
      await this.dailyBrief(now); // asked for at this time, so quiet hours do not hold it
      return;
    }
    const held = q().held() as unknown as Row[];
    if (held.length) {
      await this.post(held.length === 1 ? held[0].title : `${held.length} alerts held back earlier`, held.length === 1 ? held[0].text : bullets(held), false);
      for (const r of held) q().release(r.key);
    }
    if (normal.length > 2) await this.deliver(`${normal.length} alerts near your places`, normal, now, false);
    else for (const h of normal) await this.deliver(h.title, [h], now, false);
    await this.dailyBrief(now);
    q().prune(now - 30 * DAY);
    q().trim(now - 30 * DAY);
  }

  private places(): AlertPlace[] {
    return (q().places() as unknown as AlertPlace[]).filter((p) => !this.settings.mutedPlaces.includes(p.id));
  }

  private data() {
    return Object.fromEntries(this.sources.map((s) => [s.id, s.data]));
  }

  // ---------------------------------------------------------------- morning brief

  /** Feeds of the brief without a good answer in the last hour. */
  private unchecked(now: number): string[] {
    return this.sources.flatMap((s) => (BRIEF_FEEDS[s.id] && !(s.status.lastOk && now - s.status.lastOk < BRIEF_FRESH_MS) ? [BRIEF_FEEDS[s.id]!] : []));
  }

  private async makeBrief(now: number): Promise<{ title: string; text: string }> {
    const places = this.places();
    const weather = await this.weatherLoader(places, now, config.userAgent).catch((err: Error) => {
      this.log.warn({ err: err.message }, 'brief without a forecast');
      return null;
    });
    const unchecked = this.unchecked(now);
    // Old data must not pass for this morning's.
    const data = this.data();
    for (const s of this.sources) if (BRIEF_FEEDS[s.id] && unchecked.includes(BRIEF_FEEDS[s.id]!)) data[s.id] = null;
    return buildBrief({ data, places, weather, baselines: unchecked.length ? [] : baselines(), unchecked, now });
  }

  private async dailyBrief(now: number): Promise<void> {
    if (!this.briefSince || !this.places().length) return;
    const { minutes, day } = sinceBrief(this.settings.brief.time, now);
    if (minutes < 0 || minutes >= BRIEF_LATE_MIN) return;
    if (this.unchecked(now).length && now - this.briefSince < (minutes < BRIEF_LEAD_MIN ? BRIEF_LEAD_MIN * 60_000 : 0) + BRIEF_PATIENCE_MS) return;
    const { title, text } = await this.makeBrief(now);
    await this.post(title, text, false);
    saveCache('brief-sent', day);
    this.briefWindow(Date.now());
  }

  /** Not reported yet, or worse than when it was. Also notes that known events are still going on. */
  private isNews(h: Hit, now: number): boolean {
    if (h.at) {
      const [lon, lat] = h.at;
      const same = (q().spots(now - DAY) as unknown as Row[]).find((r) => miles(lon, lat, r.lon!, r.lat!) <= SAME_SPOT_MI);
      if (same) h.key = same.key;
    }
    const row = q().get(h.key) as Row | undefined;
    if (!row) return true;
    if (h.condition && now - row.last_seen > CLEARED_MS) return true;
    const known = JSON.parse(row.places) as number[];
    if (h.rank > row.rank || (h.condition && h.places.some((p) => !known.includes(p)))) return true;
    q().seen(now, h.key);
    return false;
  }

  private remember(h: Hit, now: number, held: boolean): void {
    q().put(h.key, h.rank, JSON.stringify(h.places), h.at?.[0] ?? null, h.at?.[1] ?? null, now, held ? 1 : 0, h.title, h.text);
  }

  private alertUrl(placeIds: number[] = []): string | undefined {
    const base = getEnv('PUBLIC_URL')?.trim().replace(/\/+$/, '');
    if (!base || !/^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(base)) return undefined;
    return placeIds.length === 1 && Number.isInteger(placeIds[0]) ? `${base}/#place=${placeIds[0]}` : `${base}/`;
  }

  /** Sends, then remembers: a failed message stays news and is tried again. */
  private async deliver(title: string, hits: Hit[], now: number, urgent: boolean): Promise<void> {
    const placeIds = [...new Set(hits.flatMap((h) => h.places))];
    await this.post(title, hits.length === 1 ? hits[0].text : bullets(hits), urgent, false, this.alertUrl(placeIds));
    for (const h of hits) this.remember(h, now, false);
  }

  private async post(title: string, text: string, urgent: boolean, test = false, url?: string): Promise<void> {
    await send(title, text, urgent, url ?? this.alertUrl());
    this.lastError = null;
    this.waitUntil = 0;
    q().log(Date.now(), title, text, urgent ? 1 : 0, test ? 1 : 0);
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
        if (!down || !this.alertsNeed(s.id)) {
          this.downSince.delete(what);
          return false;
        }
        const since = this.downSince.get(what) ?? now;
        this.downSince.set(what, since);
        return now - since >= FEED_DOWN_MS;
      };
      const all = lasting(`all:${s.id}`, failed);
      const any = lasting(`any:${s.id}`, failed || missing !== '');
      if (s.status.state === 'ok' && !missing) q().drop(key);
      if (!all && !(any && missing)) continue;
      const kind = KINDS.find((k) => k.sources.includes(s.id))!;
      const source = s.id === 'calfire' ? 'CAL FIRE ' : s.id === 'fires' ? 'satellite ' : s.id === 'perimeters' ? 'fire perimeter ' : '';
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
      encrypted: isEncrypted(),
      lastError: this.lastError,
      settings: this.settings,
      kinds: KINDS.map(({ id, label, rule }) => ({ id, label, rule: id === 'fire' && noHeat ? `${rule} CAL FIRE only: satellite detections need a key.` : rule })),
      recent: (q().recent() as { urgent: number; test: number }[]).map((r) => ({ ...r, urgent: r.urgent === 1, test: r.test === 1 })),
    };
  }

  register(app: FastifyInstance): void {
    initNotifySchema();
    app.get('/api/notify', async () => this.state());

    const hour = { type: 'integer', minimum: 0, maximum: 23 };
    const settingsSchema = {
      type: 'object',
      required: ['enabled', 'kinds', 'mutedPlaces', 'quiet', 'brief'],
      additionalProperties: false,
      properties: {
        enabled: { type: 'boolean' },
        kinds: { type: 'object', required: KINDS.map((k) => k.id), additionalProperties: false, properties: Object.fromEntries(KINDS.map((k) => [k.id, { type: 'boolean' }])) },
        mutedPlaces: { type: 'array', maxItems: 100, items: { type: 'integer' } },
        quiet: { type: 'object', required: ['on', 'from', 'to'], additionalProperties: false, properties: { on: { type: 'boolean' }, from: hour, to: hour } },
        brief: { type: 'object', required: ['on', 'time'], additionalProperties: false, properties: { on: { type: 'boolean' }, time: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' } } },
      },
    };
    app.put('/api/notify', { schema: { body: settingsSchema } }, async (req) => this.updateSettings(req.body as Settings));

    /** Today's brief as it would read now, without sending it. */
    app.get('/api/notify/brief', async (_req, reply) => {
      if (!this.places().length) return reply.code(409).send({ error: 'Add a place first: the brief is about your places.' });
      return this.makeBrief(Date.now());
    });
    app.post('/api/notify/brief', async (_req, reply) => {
      if (Date.now() - this.lastTest < 5000) return reply.code(429).send({ error: 'Wait a few seconds between tests.' });
      if (!this.places().length) return reply.code(409).send({ error: 'Add a place first: the brief is about your places.' });
      this.lastTest = Date.now();
      try {
        const { title, text } = await this.makeBrief(Date.now());
        await this.post(title, text, false, true);
      } catch (err) {
        return reply.code(502).send({ error: (err as Error).message });
      }
      return this.state();
    });

    const testSchema = { type: 'object', required: ['urgent'], additionalProperties: false, properties: { urgent: { type: 'boolean' } } };
    app.post('/api/notify/test', { schema: { body: testSchema } }, async (req, reply) => {
      if (Date.now() - this.lastTest < 5000) return reply.code(429).send({ error: 'Wait a few seconds between tests.' });
      this.lastTest = Date.now();
      const { urgent } = req.body as { urgent: boolean };
      try {
        await this.post(urgent ? 'Urgent test from Helios' : 'Test from Helios', urgent ? 'Urgent alerts look and sound like this.' : 'Alerts near your places will look like this.', urgent, true);
      } catch (err) {
        return reply.code(502).send({ error: (err as Error).message });
      }
      return this.state();
    });
  }
}
