/**
 * Client-side quick-jump search (`Cmd+K`, `Ctrl+K`, `/`, or toolbar button).
 * Zero server load: searches loaded live data, saved places, views, and layers.
 */
import type { Data, MapEvent, Place } from '../insights';
import { el } from '../layers/base';
import { tile, type Glyph } from './glyphs';
import { GROUPS, VIEWS, type LayerId, type LayerPanel } from './layers';
import { layerIcon } from './now';
import { placeIcon } from './places';

export interface SearchSources {
  data: Data;
  getEvents: () => MapEvent[];
  getPlaces: () => Place[];
  panel: LayerPanel;
  openPlace: (p: Place) => void;
  openFeature: (layer: LayerId, id: string | number) => void;
  applyView: (layers: LayerId[]) => void;
}

interface Hit {
  group: string;
  label: string;
  sub: string;
  hay: string;
  icon: { glyph: Glyph; color: string };
  pick: () => void;
}

const MAX_RESULTS = 25;

function featureHits(data: Data, openFeature: (l: LayerId, id: string | number) => void): Hit[] {
  const out: Hit[] = [];
  const push = (layer: LayerId, group: string, id: string | number | undefined, label: string, sub: string, extra = '') => {
    if (id === undefined || !label) return;
    out.push({
      group,
      label,
      sub,
      hay: `${label} ${sub} ${extra}`.toLowerCase(),
      icon: layerIcon(layer),
      pick: () => openFeature(layer, id),
    });
  };
  for (const f of data.flights?.features ?? []) {
    const p = (f.properties ?? {}) as Record<string, unknown>;
    const id = (f.id ?? p.id) as string | undefined;
    const call = String(p.callsign || id || '').trim();
    const reg = String(p.registration || '');
    const op = String(p.operator || p.country || '');
    const t = String(p.typeDesc || '');
    const alt = typeof p.altFt === 'number' ? `${p.altFt.toLocaleString('en-US')} ft` : p.onGround ? 'Ground' : '';
    push('flights', 'Flights', id, call, [reg, t, alt].filter(Boolean).join(' · '), `${id ?? ''} ${op}`);
  }
  for (const f of data.cameras?.features ?? []) {
    const p = (f.properties ?? {}) as Record<string, unknown>;
    push('cameras', 'Cameras', (f.id ?? p.id) as string | undefined, String(p.name || ''), String(p.route || p.area || 'Traffic camera'));
  }
  for (const f of data.webcams?.features ?? []) {
    const p = (f.properties ?? {}) as Record<string, unknown>;
    push('webcams', 'Cameras', (f.id ?? p.id) as string | undefined, String(p.name || ''), String(p.source || 'Webcam'));
  }
  for (const f of data.rivers?.features ?? []) {
    const p = (f.properties ?? {}) as Record<string, unknown>;
    push('rivers', 'Stations', (f.id ?? p.id) as string | undefined, String(p.name || ''), String(p.status || 'River gauge'));
  }
  for (const f of data.buoys?.features ?? []) {
    const p = (f.properties ?? {}) as Record<string, unknown>;
    push('buoys', 'Stations', (f.id ?? p.id) as string | undefined, String(p.name || p.id || ''), 'Buoy / coast station');
  }
  for (const f of data.wind?.features ?? []) {
    const p = (f.properties ?? {}) as Record<string, unknown>;
    push('wind', 'Stations', (f.id ?? p.id) as string | undefined, String(p.name || p.id || ''), 'Wind station');
  }
  for (const f of data.trains?.features ?? []) {
    const p = (f.properties ?? {}) as Record<string, unknown>;
    push('trains', 'Transit', (f.id ?? p.id) as string | undefined, String(p.name || p.route || p.id || ''), 'Train');
  }
  for (const f of data.rail?.features ?? []) {
    const p = (f.properties ?? {}) as Record<string, unknown>;
    push('rail', 'Transit', (f.id ?? p.id) as string | undefined, String(p.route || p.name || p.id || ''), 'Metro rail / trolley');
  }
  return out;
}

export class SearchPalette {
  private dialog: HTMLDialogElement;
  private input: HTMLInputElement;
  private list: HTMLUListElement;
  private srcs: SearchSources;
  private hits: Hit[] = [];
  private index: Hit[] = [];
  private active = 0;
  private timer = 0;

  constructor(srcs: SearchSources) {
    this.srcs = srcs;
    this.input = el('input', {
      type: 'search',
      class: 'search__input',
      placeholder: 'Search flights, fires, cameras, places, or views…',
      autocomplete: 'off',
      spellcheck: 'false',
      'aria-label': 'Quick search',
    });
    this.list = el('ul', { class: 'search__list', role: 'listbox' });
    const closeBtn = el('button', { type: 'button', class: 'round-btn search__close', 'aria-label': 'Close search' }, '×');
    closeBtn.addEventListener('click', () => this.close());
    this.dialog = el(
      'dialog',
      { class: 'search glass', 'aria-label': 'Quick search' },
      el('div', { class: 'search__bar' }, this.input, closeBtn),
      this.list,
    );
    document.body.append(this.dialog);

    this.dialog.addEventListener('click', (e) => {
      if (e.target === this.dialog) this.close();
    });
    this.input.addEventListener('input', () => {
      window.clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.render(), 50);
    });
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        this.move(1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        this.move(-1);
      } else if (e.key === 'Enter' && this.hits[this.active]) {
        e.preventDefault();
        this.choose(this.hits[this.active]);
      }
    });

    document.getElementById('search-open')?.addEventListener('click', () => this.open());
    document.addEventListener('keydown', (e) => {
      const target = e.target as HTMLElement | null;
      const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (this.dialog.open) this.close();
        else this.open();
      } else if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !typing && !this.dialog.open) {
        e.preventDefault();
        this.open();
      }
    });
  }

  open(): void {
    this.input.value = '';
    this.active = 0;
    this.index = this.collectAll();
    this.render();
    if (!this.dialog.open) this.dialog.showModal();
    this.input.focus();
  }

  close(): void {
    if (this.dialog.open) this.dialog.close();
  }

  private collectAll(): Hit[] {
    const out: Hit[] = [];
    for (const p of this.srcs.getPlaces()) {
      out.push({
        group: 'My places',
        label: p.name,
        sub: p.address || (p.kind === 'home' ? 'Home' : p.kind === 'work' ? 'Work' : 'Saved place'),
        hay: `${p.name} ${p.kind} ${p.address ?? ''}`.toLowerCase(),
        icon: placeIcon(p),
        pick: () => this.srcs.openPlace(p),
      });
    }
    for (const v of VIEWS) {
      out.push({
        group: 'Views',
        label: `${v.label} view`,
        sub: `Switch to ${v.layers.length} layers`,
        hay: `view ${v.label} ${v.id}`.toLowerCase(),
        icon: { glyph: 'star', color: '#5e5ce6' },
        pick: () => this.srcs.applyView(v.layers),
      });
    }
    for (const g of GROUPS) {
      for (const def of g.layers) {
        if (def.noMap) continue;
        const on = this.srcs.panel.isOn(def.id);
        out.push({
          group: 'Layers',
          label: def.label,
          sub: on ? 'Turn off layer' : 'Turn on layer',
          hay: `layer ${def.label} ${def.id} ${g.label}`.toLowerCase(),
          icon: { glyph: def.glyph, color: def.color },
          pick: () => this.srcs.panel.turn(def.id, !this.srcs.panel.isOn(def.id)),
        });
      }
    }
    const seenEvents = new Set<string>();
    for (const ev of this.srcs.getEvents()) {
      if (ev.featureId === null) continue;
      seenEvents.add(`${ev.layer}:${ev.featureId}`);
      out.push({
        group: 'Live events',
        label: ev.title,
        sub: ev.sub,
        hay: `${ev.title} ${ev.sub} ${ev.layer}`.toLowerCase(),
        icon: layerIcon(ev.layer),
        pick: () => this.srcs.openFeature(ev.layer, ev.featureId!),
      });
    }
    for (const h of featureHits(this.srcs.data, this.srcs.openFeature)) {
      if (seenEvents.has(`${h.group}:${h.label}`)) continue;
      out.push(h);
    }
    return out;
  }

  private render(): void {
    const raw = this.input.value.trim().toLowerCase();
    const terms = raw ? raw.split(/\s+/).filter(Boolean) : [];
    const all = this.index;
    const matches = terms.length
      ? all
          .filter((h) => terms.every((t) => h.hay.includes(t)))
          .sort((a, b) => {
            const ap = a.label.toLowerCase().startsWith(terms[0]) ? 0 : 1;
            const bp = b.label.toLowerCase().startsWith(terms[0]) ? 0 : 1;
            return ap - bp;
          })
          .slice(0, MAX_RESULTS)
      : all.filter((h) => h.group === 'My places' || h.group === 'Views' || h.group === 'Live events').slice(0, 14);

    this.hits = matches;
    this.active = 0;
    this.list.replaceChildren();
    if (!matches.length) {
      this.list.append(el('li', { class: 'search__empty' }, raw ? 'No matches in loaded data.' : 'Type to search flights, fires, cameras, or places.'));
      return;
    }
    let lastGroup = '';
    matches.forEach((h, i) => {
      if (h.group !== lastGroup) {
        lastGroup = h.group;
        this.list.append(el('li', { class: 'search__head', role: 'presentation' }, h.group));
      }
      const btn = el(
        'button',
        { type: 'button', class: 'event search__item', role: 'option', 'aria-selected': String(i === this.active) },
        tile(h.icon.glyph, h.icon.color, 'tile--small'),
        el('span', { class: 'event__text' }, el('b', {}, h.label), el('span', {}, h.sub)),
      );
      btn.addEventListener('click', () => this.choose(h));
      btn.addEventListener('pointerenter', () => {
        this.active = i;
        this.highlight();
      });
      this.list.append(el('li', {}, btn));
    });
  }

  private move(delta: number): void {
    if (!this.hits.length) return;
    this.active = (this.active + delta + this.hits.length) % this.hits.length;
    this.highlight();
    const opts = this.list.querySelectorAll<HTMLElement>('.search__item');
    opts[this.active]?.scrollIntoView({ block: 'nearest' });
  }

  private highlight(): void {
    const opts = this.list.querySelectorAll<HTMLElement>('.search__item');
    opts.forEach((o, i) => o.setAttribute('aria-selected', String(i === this.active)));
  }

  private choose(h: Hit): void {
    this.close();
    h.pick();
  }
}
