export type LayerId = 'flights' | 'cameras' | 'quakes' | 'fires' | 'alerts' | 'incidents' | 'closures' | 'traffic' | 'buses' | 'rail' | 'trains' | 'outages' | 'internet' | 'smoke' | 'air' | 'calfire' | 'webcams' | 'rivers' | 'buoys' | 'wind';
export type SourceState = 'pending' | 'ok' | 'failed' | 'nokey' | 'off';

export interface LayerDef {
  id: LayerId;
  label: string;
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

export const GROUPS: { id: string; label: string; layers: LayerDef[] }[] = [
  {
    id: 'roads',
    label: 'Roads',
    layers: [
      { id: 'traffic', label: 'Traffic speeds', color: '#36d27e', noCount: true },
      { id: 'incidents', label: 'CHP incidents', color: '#ff9f43', hint: 'Minor ones appear as you zoom in.' },
      { id: 'closures', label: 'Closures and chains', color: '#ff5f56' },
    ],
  },
  {
    id: 'transit',
    label: 'Transit and air',
    layers: [
      { id: 'flights', label: 'Flights', color: '#7cc8ff' },
      { id: 'trains', label: 'Trains', color: '#4da3ff' },
      { id: 'rail', label: 'Metro rail and trolley', color: '#e56db1' },
      { id: 'buses', label: 'Buses', color: '#f28b2c', minZoom: 10 },
    ],
  },
  {
    id: 'hazards',
    label: 'Hazards',
    layers: [
      { id: 'quakes', label: 'Earthquakes', color: '#ffd166', hint: 'Below M2.5 they appear as you zoom in.' },
      { id: 'calfire', label: 'CAL FIRE incidents', color: '#ff3df0' },
      { id: 'fires', label: 'Satellite heat', color: '#ff7a45', hint: 'Fixed heat sources appear as you zoom in.' },
      { id: 'smoke', label: 'Smoke plumes', color: '#b89f86' },
      { id: 'air', label: 'Air quality (PM2.5)', color: '#00e400' },
      { id: 'alerts', label: 'Weather alerts', color: '#ff5d8f' },
    ],
  },
  {
    id: 'water',
    label: 'Wind, rivers and sea',
    layers: [
      { id: 'wind', label: 'Wind stations', color: '#8fe0c0', hint: 'Colored by gust. More stations appear as you zoom in.' },
      { id: 'rivers', label: 'River levels', color: '#5aa9ff', hint: 'Gauges below flood stage appear as you zoom in.' },
      { id: 'buoys', label: 'Buoys and coast', color: '#4fb0ff', hint: 'The number is the wave height in feet.' },
    ],
  },
  {
    id: 'utilities',
    label: 'Utilities',
    layers: [
      { id: 'outages', label: 'Power and water', color: '#ffe14d', hint: 'Outages under 100 customers appear as you zoom in.' },
      { id: 'internet', label: 'Internet health', color: '#9be37a', noMap: true },
    ],
  },
  {
    id: 'cameras',
    label: 'Cameras',
    layers: [
      { id: 'cameras', label: 'Traffic cameras', color: '#c7a6ff', minZoom: 8 },
      { id: 'webcams', label: 'Web and river cameras', color: '#3fd6c0', minZoom: 8 },
    ],
  },
];

/** One-click layer sets. */
export const VIEWS: { id: string; label: string; layers: LayerId[] }[] = [
  { id: 'overview', label: 'Overview', layers: ['incidents', 'quakes', 'calfire', 'fires', 'alerts', 'outages'] },
  { id: 'commute', label: 'Commute', layers: ['traffic', 'incidents', 'closures', 'cameras'] },
  { id: 'fire', label: 'Fire', layers: ['calfire', 'fires', 'smoke', 'air', 'wind', 'alerts', 'webcams'] },
  { id: 'storm', label: 'Storm', layers: ['alerts', 'incidents', 'closures', 'outages', 'rivers', 'wind', 'buoys', 'webcams'] },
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
  open: string[];
}
function readSaved(): Partial<Saved> {
  try {
    const s = JSON.parse(localStorage.getItem(STORE) ?? '{}') as Partial<Saved>;
    return { ...(Array.isArray(s.layers) ? { layers: s.layers } : {}), ...(Array.isArray(s.open) ? { open: s.open } : {}) };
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

  constructor(viewBar: HTMLElement, list: HTMLElement, onToggle: (id: LayerId, on: boolean) => void) {
    this.onToggle = onToggle;
    const saved = readSaved();
    this.enabled = new Set(saved.layers ?? VIEWS[0].layers);

    for (const v of VIEWS) {
      const b = make('button', 'view', v.label);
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
      const count = make('span', 'group__count mono');
      head.append(make('span', 'group__label', g.label), warn, count);
      const ul = make('ul', 'layers');
      for (const def of g.layers) ul.append(this.buildRow(def));
      box.append(head, ul);
      box.addEventListener('toggle', () => this.save());
      list.append(box);
      this.groups.set(g.id, { box, count, warn });
    }
    for (const id of this.rows.keys()) this.onToggle(id, this.enabled.has(id));
    this.refresh();
  }

  private buildRow(def: LayerDef): HTMLLIElement {
    const li = make('li', def.noMap ? 'layer layer--nomap' : 'layer');
    const main = make('div', 'layer__main');
    const label = make(def.noMap ? 'span' : 'label', 'layer__toggle');
    const check = make('input', 'layer__check');
    check.type = 'checkbox';
    check.checked = this.enabled.has(def.id);
    if (!def.noMap) label.append(check);
    const swatch = make('span', 'layer__swatch');
    swatch.style.setProperty('--c', def.color);
    const count = make('span', 'layer__count mono');
    label.append(swatch, make('span', 'layer__label', def.label), count);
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
    main.append(label, arrow);
    const warn = make('p', 'layer__warn');
    li.append(main, warn, more);
    this.rows.set(def.id, { def, li, check, count, warn, more, info, status: { state: 'pending' } });
    return li;
  }

  /** Turn exactly these layers on. */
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
      localStorage.setItem(STORE, JSON.stringify({ layers: [...this.enabled], open } satisfies Saved));
    } catch {
      /* private mode: the menu just starts fresh next time */
    }
  }

  private refresh(): void {
    for (const r of this.rows.values()) this.paint(r);
    for (const v of VIEWS) {
      const on = v.layers.length === this.enabled.size && v.layers.every((id) => this.enabled.has(id));
      this.views.get(v.id)!.setAttribute('aria-pressed', String(on));
    }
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
      ui.count.textContent = n ? `${n} of ${maps.length} on` : 'Off';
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
    this.rows.get(id)?.li.querySelector('.layer__arrow')!.before(btn);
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
  }
}
