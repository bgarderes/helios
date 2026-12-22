import { tile, type Glyph } from './glyphs';

export type LayerId = 'flights' | 'cameras' | 'quakes' | 'fires' | 'alerts' | 'incidents' | 'closures' | 'traffic' | 'buses' | 'rail' | 'trains' | 'outages' | 'internet' | 'smoke' | 'air' | 'calfire' | 'webcams' | 'rivers' | 'buoys' | 'wind' | 'radar' | 'evac' | 'perimeters';
export type SourceState = 'pending' | 'ok' | 'failed' | 'nokey' | 'off';

export interface LayerDef {
  id: LayerId;
  label: string;
  glyph: Glyph;
  color: string;
  /** The layer has no countable features (map tiles). */
  noCount?: boolean;
  /** Nothing to draw on the map: the row gets a Details button instead of a checkbox. */
  noMap?: boolean;
  /** Below this zoom the layer draws nothing. */
  minZoom?: number;
  /** Shown with the color key. */
  hint?: string;
}

export const GROUPS: { id: string; label: string; glyph: Glyph; color: string; layers: LayerDef[] }[] = [
  {
    id: 'roads',
    label: 'Roads',
    glyph: 'cone',
    color: '#c2410c',
    layers: [
      { id: 'traffic', label: 'Traffic speeds', glyph: 'speed', color: '#248a3d', noCount: true },
      { id: 'incidents', label: 'CHP incidents', glyph: 'car', color: '#c2410c', hint: 'Minor ones appear as you zoom in.' },
      { id: 'closures', label: 'Closures and chains', glyph: 'cone', color: '#b42318' },
    ],
  },
  {
    id: 'transit',
    label: 'Transit and air',
    glyph: 'train',
    color: '#1769c2',
    layers: [
      { id: 'flights', label: 'Flights', glyph: 'plane', color: '#1769c2' },
      { id: 'trains', label: 'Trains', glyph: 'train', color: '#1d6fe0' },
      { id: 'rail', label: 'Metro rail and trolley', glyph: 'train', color: '#b83280' },
      { id: 'buses', label: 'Buses', glyph: 'bus', color: '#b45309', minZoom: 10 },
    ],
  },
  {
    id: 'hazards',
    label: 'Hazards',
    glyph: 'flame',
    color: '#c4122f',
    layers: [
      { id: 'quakes', label: 'Earthquakes', glyph: 'quake', color: '#7a3fb8', hint: 'Below M2.5 they appear as you zoom in.' },
      { id: 'evac', label: 'Evacuation zones', glyph: 'exit', color: '#b3123c', hint: 'Not every county shares its zones here. In danger, follow local officials.' },
      { id: 'calfire', label: 'CAL FIRE incidents', glyph: 'flame', color: '#c4122f' },
      { id: 'perimeters', label: 'Fire perimeters', glyph: 'edge', color: '#a61e0a', hint: 'Mapped about once a day: a fast fire is larger than its outline.' },
      { id: 'fires', label: 'Satellite heat', glyph: 'flame', color: '#d9480f', hint: 'Fixed heat sources appear as you zoom in.' },
      { id: 'smoke', label: 'Smoke plumes', glyph: 'smoke', color: '#7a6652' },
      { id: 'air', label: 'Air quality (PM2.5)', glyph: 'leaf', color: '#3b7d23' },
      { id: 'alerts', label: 'Weather alerts', glyph: 'alert', color: '#b54708' },
    ],
  },
  {
    id: 'water',
    label: 'Rain, wind and water',
    glyph: 'wave',
    color: '#0b7285',
    layers: [
      { id: 'radar', label: 'Rain radar and forecast', glyph: 'drop', color: '#1f6fd1', noCount: true, hint: 'Past hour from radar, next 12 hours from a weather model.' },
      { id: 'wind', label: 'Wind stations', glyph: 'wind', color: '#0f766e', hint: 'Colored by gust. More stations appear as you zoom in.' },
      { id: 'rivers', label: 'River levels', glyph: 'wave', color: '#0b7285', hint: 'Gauges below flood stage appear as you zoom in.' },
      { id: 'buoys', label: 'Buoys and coast', glyph: 'buoy', color: '#2563a8', hint: 'The number is the wave height in feet.' },
    ],
  },
  {
    id: 'utilities',
    label: 'Utilities',
    glyph: 'bolt',
    color: '#8a6100',
    layers: [
      { id: 'outages', label: 'Power and water', glyph: 'bolt', color: '#8a6100', hint: 'Outages under 100 customers appear as you zoom in.' },
      { id: 'internet', label: 'Internet health', glyph: 'net', color: '#4d7c0f', noMap: true },
    ],
  },
  {
    id: 'cameras',
    label: 'Cameras',
    glyph: 'camera',
    color: '#5e5ce6',
    layers: [
      { id: 'cameras', label: 'Traffic cameras', glyph: 'camera', color: '#5e5ce6', minZoom: 8 },
      { id: 'webcams', label: 'Web and river cameras', glyph: 'video', color: '#0e7c86', minZoom: 8 },
    ],
  },
];

/** One-click layer sets. */
export const VIEWS: { id: string; label: string; layers: LayerId[] }[] = [
  { id: 'overview', label: 'Overview', layers: ['radar', 'incidents', 'quakes', 'evac', 'calfire', 'perimeters', 'fires', 'alerts', 'outages'] },
  { id: 'commute', label: 'Commute', layers: ['traffic', 'incidents', 'closures', 'cameras'] },
  { id: 'fire', label: 'Fire', layers: ['evac', 'calfire', 'perimeters', 'fires', 'smoke', 'air', 'wind', 'alerts', 'webcams'] },
  { id: 'storm', label: 'Storm', layers: ['radar', 'evac', 'alerts', 'incidents', 'closures', 'outages', 'rivers', 'wind', 'buoys', 'webcams'] },
  { id: 'transit', label: 'Transit', layers: ['trains', 'rail', 'buses'] },
];

export interface LayerStatus {
  state: SourceState;
  count?: number;
  /** Time of the last successful update, ms since epoch. */
  lastOk?: number;
  error?: string;
  /** Partial problem while the source still works. */
  note?: string;
  /** Extra information (e.g. API credits left). */
  detail?: string;
}

const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit', hour12: false });
const dayFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric' });

const STORE = 'bw.menu';
interface Saved {
  layers: LayerId[];
  /** Every layer that existed when this was saved. */
  known: string[];
  open: string[];
}
/** Layers added before `known` was saved: a browser without it has not been offered these. */
const ADDED_LATER = ['radar', 'evac', 'perimeters'];

function readSaved(): Partial<Saved> {
  try {
    const s = JSON.parse(localStorage.getItem(STORE) ?? '{}') as Partial<Saved>;
    return { ...(Array.isArray(s.layers) ? { layers: s.layers } : {}), ...(Array.isArray(s.known) ? { known: s.known } : {}), ...(Array.isArray(s.open) ? { open: s.open } : {}) };
  } catch {
    return {};
  }
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
}

interface Row {
  def: LayerDef;
  li: HTMLLIElement;
  check: HTMLInputElement;
  count: HTMLElement;
  /** Always visible; filled only when something needs saying. */
  warn: HTMLElement;
  /** Opened with the arrow: update time, notes, color key. */
  more: HTMLElement;
  info: HTMLElement;
  status: LayerStatus;
}

/** The layer part of the menu: view buttons and collapsible groups. Remembers its state in this browser. */
export class LayerPanel {
  private rows = new Map<LayerId, Row>();
  private groups = new Map<string, { box: HTMLDetailsElement; count: HTMLElement; warn: HTMLElement }>();
  private views = new Map<string, HTMLButtonElement>();
  private enabled: Set<LayerId>;
  private zoom = 0;
  private onToggle: (id: LayerId, on: boolean) => void;
  /** Called when problems() may have changed. */
  onStatus?: () => void;

  constructor(viewBar: HTMLElement, list: HTMLElement, onToggle: (id: LayerId, on: boolean) => void) {
    this.onToggle = onToggle;
    const saved = readSaved();
    this.enabled = new Set(saved.layers ?? VIEWS[0].layers);
    // A layer added since the last visit starts on, once, when it is part of the Overview.
    const isNew = (id: LayerId) => (saved.known ? !saved.known.includes(id) : ADDED_LATER.includes(id));
    if (saved.layers) for (const id of VIEWS[0].layers) if (isNew(id)) this.enabled.add(id);

    for (const v of VIEWS) {
      const b = make('button', 'seg__btn', v.label);
      b.type = 'button';
      b.addEventListener('click', () => this.apply(v.layers));
      viewBar.append(b);
      this.views.set(v.id, b);
    }

    for (const g of GROUPS) {
      const box = make('details', 'group');
      box.open = saved.open?.includes(g.id) ?? false;
      const head = make('summary', 'group__head');
      const warn = make('span', 'dot dot--warn group__warn');
      warn.setAttribute('role', 'img');
      const count = make('span', 'group__count');
      head.append(tile(g.glyph, g.color, 'tile--small'), make('span', 'group__label', g.label), warn, count);
      const ul = make('ul', 'layers');
      for (const def of g.layers) ul.append(this.buildRow(def));
      box.append(head, ul);
      box.addEventListener('toggle', () => this.save());
      list.append(box);
      this.groups.set(g.id, { box, count, warn });
    }
    this.save();
    for (const id of this.rows.keys()) this.onToggle(id, this.enabled.has(id));
    this.refresh();
  }

  private buildRow(def: LayerDef): HTMLLIElement {
    const li = make('li', def.noMap ? 'layer layer--nomap' : 'layer');
    const main = make('div', 'layer__main');
    const label = make(def.noMap ? 'span' : 'label', 'layer__toggle');
    const check = make('input', 'switch');
    check.type = 'checkbox';
    check.setAttribute('role', 'switch');
    check.checked = this.enabled.has(def.id);
    const count = make('span', 'layer__count');
    label.append(make('span', 'layer__label', def.label), count);
    if (!def.noMap) label.append(check);
    check.addEventListener('change', () => this.turn(def.id, check.checked));

    const more = make('div', 'layer__more');
    more.id = `layer-more-${def.id}`;
    more.hidden = true;
    const info = make('p', 'layer__info');
    more.append(info);
    const arrow = make('button', 'layer__arrow');
    arrow.type = 'button';
    arrow.setAttribute('aria-label', `Key and status: ${def.label}`);
    arrow.setAttribute('aria-expanded', 'false');
    arrow.setAttribute('aria-controls', more.id);
    arrow.addEventListener('click', () => {
      more.hidden = !more.hidden;
      arrow.setAttribute('aria-expanded', String(!more.hidden));
    });
    main.append(arrow, label);
    const warn = make('p', 'layer__warn');
    li.append(main, warn, more);
    this.rows.set(def.id, { def, li, check, count, warn, more, info, status: { state: 'pending' } });
    return li;
  }

  /** Turn exactly these layers on. */
  applyView(ids: LayerId[]): void {
    this.apply(ids);
  }

  private apply(ids: LayerId[]): void {
    for (const [id, r] of this.rows) if (!r.def.noMap && this.enabled.has(id) !== ids.includes(id)) this.turn(id, ids.includes(id));
  }

  turn(id: LayerId, on: boolean): void {
    if (on) this.enabled.add(id);
    else this.enabled.delete(id);
    this.rows.get(id)!.check.checked = on;
    this.onToggle(id, on);
    this.save();
    this.refresh();
  }

  isOn(id: LayerId): boolean {
    return this.enabled.has(id);
  }

  /** Some layers only draw when zoomed in; the row says so. */
  setZoom(zoom: number): void {
    const before = this.zoom;
    this.zoom = zoom;
    for (const r of this.rows.values()) {
      const min = r.def.minZoom;
      if (min && before < min !== zoom < min) this.paint(r);
    }
  }

  private save(): void {
    const open = [...this.groups].filter(([, g]) => g.box.open).map(([id]) => id);
    try {
      localStorage.setItem(STORE, JSON.stringify({ layers: [...this.enabled], known: [...this.rows.keys()], open } satisfies Saved));
    } catch {
      /* private mode: the menu just starts fresh next time */
    }
  }

  private refresh(): void {
    for (const r of this.rows.values()) this.paint(r);
    this.onStatus?.();
    for (const v of VIEWS) {
      const on = v.layers.length === this.enabled.size && v.layers.every((id) => this.enabled.has(id));
      this.views.get(v.id)!.setAttribute('aria-pressed', String(on));
    }
  }

  /** Shown layers whose source is failing or only partly updating. */
  problems(): number {
    return [...this.rows.values()].filter((r) => (this.enabled.has(r.def.id) || r.def.noMap) && (r.status.state === 'failed' || (r.status.state === 'ok' && !!r.status.note))).length;
  }

  private paint(r: Row): void {
    const { def, status: s } = r;
    const on = this.enabled.has(def.id);
    r.li.dataset.state = s.state;
    r.li.classList.toggle('layer--on', on || !!def.noMap);
    r.check.disabled = s.state === 'nokey';
    r.count.textContent = s.count === undefined || def.noCount ? '' : s.count.toLocaleString('en-US');

    const last = s.lastOk ? `${Date.now() - s.lastOk > 20 * 3_600_000 ? `${dayFmt.format(s.lastOk)} ` : ''}${timeFmt.format(s.lastOk)} PT` : null;
    const problem =
      s.state === 'nokey'
        ? 'Needs a key, see README'
        : s.state === 'failed'
          ? `Not updating. ${last ? `Last good ${last}` : 'No data yet'}`
          : s.state === 'pending' && last
            ? `Loading. Showing ${last}`
            : s.state === 'ok' && s.note
              ? 'Partly updating'
              : '';
    // Trouble only matters for what is shown; the zoom hint likewise.
    const hidden = on && def.minZoom && this.zoom < def.minZoom ? 'Zoom in to see these' : '';
    r.warn.textContent = on || def.noMap || s.state === 'nokey' ? problem || hidden : '';
    r.warn.classList.toggle('layer__warn--quiet', !problem || s.state === 'pending' || s.state === 'nokey');

    const lines = [last ? `Updated ${last}` : s.state === 'pending' ? 'Waiting for data' : '', s.state === 'failed' || s.state === 'nokey' ? (s.error ?? '') : '', s.note ?? '', s.detail ?? '', def.hint ?? ''];
    r.info.textContent = lines.filter(Boolean).join('\n');

    for (const g of GROUPS) {
      if (!g.layers.includes(def)) continue;
      const maps = g.layers.filter((l) => !l.noMap);
      const n = maps.filter((l) => this.enabled.has(l.id)).length;
      const ui = this.groups.get(g.id)!;
      ui.count.textContent = n ? `${n} on` : 'Off';
      const bad = g.layers.filter((l) => {
        const st = this.rows.get(l.id)?.status;
        return (this.enabled.has(l.id) || l.noMap) && (st?.state === 'failed' || (st?.state === 'ok' && !!st.note));
      });
      ui.warn.hidden = bad.length === 0;
      ui.warn.title = bad.length ? `Not fully updating: ${bad.map((l) => l.label).join(', ')}` : '';
      ui.warn.setAttribute('aria-label', ui.warn.title);
    }
  }

  /** Small color key, shown when the row is opened. */
  setLegend(id: LayerId, entries: [string, string][], shape: 'dot' | 'box'): void {
    const r = this.rows.get(id);
    if (!r) return;
    const ul = make('ul', `legend legend--${shape}`);
    for (const [label, color] of entries) {
      const item = make('li', '');
      const sw = make('span', 'legend__sw');
      sw.style.setProperty('--c', color);
      item.append(sw, label);
      ul.append(item);
    }
    r.more.querySelector('.legend')?.remove(); // some keys change with the data
    r.more.prepend(ul);
  }

  /** A button beside the row's name. */
  setAction(id: LayerId, text: string, onClick: () => void): void {
    const btn = make('button', 'linklike layer__action', text);
    btn.type = 'button';
    btn.disabled = true; // until the first data arrives
    btn.addEventListener('click', onClick);
    this.rows.get(id)?.li.querySelector('.layer__main')!.append(btn);
  }

  enableAction(id: LayerId): void {
    const btn = this.rows.get(id)?.li.querySelector<HTMLButtonElement>('.layer__action');
    if (btn) btn.disabled = false;
  }

  /** Called when a source reports. */
  update(id: LayerId, s: LayerStatus): void {
    const r = this.rows.get(id);
    if (!r) return;
    r.status = s;
    this.paint(r);
    this.onStatus?.();
  }
}
