import type { GeoJSONSource, Map as MlMap } from 'maplibre-gl';
import type { LonLat, Place } from '../insights';
import { el } from '../layers/base';
import { ensureIcon } from '../layers/icons';
import { paintTheme } from '../layers/theme';
import { tile, type Glyph } from './glyphs';

const COLOR = '#1769c2';
const GLYPH: Record<Place['kind'], Glyph> = { home: 'home', work: 'work', other: 'star' };
export const placeIcon = (p: Place) => ({ glyph: GLYPH[p.kind], color: COLOR });
const KINDS: [Place['kind'], string][] = [
  ['home', 'Home'],
  ['work', 'Work'],
  ['other', 'Other'],
];

/** "My places": the menu section, the markers, and adding, moving and removing. Stored on this server only. */
export class Places {
  list: Place[] = [];
  private map: MlMap;
  private ul = document.getElementById('places-list')!;
  private hint = document.getElementById('pick-hint')!;
  private picked: ((at: LonLat) => void) | null = null;
  private counts = new Map<number, number>();
  private aqi = new Map<number, number>();

  onOpen?: (p: Place) => void;
  onChange?: () => void;
  /** Show a form in the drawer. */
  onForm?: (title: string, body: Node) => void;
  onClosed?: () => void;

  constructor(map: MlMap) {
    this.map = map;
    document.getElementById('places-add')!.addEventListener('click', () => this.pick('Choose the spot on the map', (at) => this.form(at)));
    document.getElementById('pick-cancel')!.addEventListener('click', () => this.cancelPick());
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.cancelPick();
    });
    map.on('load', () => this.addToMap());
    void this.call('GET');
  }

  private addToMap(): void {
    const icon = (k: Place['kind']) => ensureIcon(this.map, GLYPH[k], COLOR);
    const [home, work, other] = [icon('home'), icon('work'), icon('other')];
    this.map.addSource('places', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    this.map.addLayer({
      id: 'places-icon',
      type: 'symbol',
      source: 'places',
      layout: {
        'icon-image': ['match', ['get', 'kind'], 'home', home, 'work', work, other],
        'icon-size': 1.1,
        'icon-allow-overlap': true,
        'text-field': ['get', 'name'],
        'text-font': ['Noto Sans Bold'],
        'text-size': 11.5,
        'text-anchor': 'top',
        'text-offset': [0, 1.4],
        'text-optional': true,
      },
      paint: { 'text-color': '#3a3a3c', 'text-halo-color': '#f8f6f1', 'text-halo-width': 1.5 },
    });
    paintTheme(this.map);
    this.draw();
  }

  private draw(): void {
    (this.map.getSource('places') as GeoJSONSource | undefined)?.setData({
      type: 'FeatureCollection',
      features: this.list.map((p) => ({ type: 'Feature', properties: { id: p.id, name: p.name, kind: p.kind }, geometry: { type: 'Point', coordinates: [p.lon, p.lat] } })),
    });
  }

  /** Number of events around each place and its air quality index, for the menu. */
  setCounts(counts: Map<number, number>, aqi: Map<number, number>): void {
    this.counts = counts;
    this.aqi = aqi;
    this.render();
  }

  private render(): void {
    this.ul.replaceChildren(
      ...this.list.map((p) => {
        const n = this.counts.get(p.id);
        const aqi = this.aqi.get(p.id);
        const note = [n === undefined ? '' : `${n} nearby`, aqi === undefined ? '' : `air quality ${aqi}`].filter(Boolean).join(', ');
        const b = el('button', { type: 'button', class: 'place' }, tile(GLYPH[p.kind], COLOR), el('span', { class: 'place__name' }, p.name), el('span', { class: 'place__count' }, note));
        b.addEventListener('click', () => this.onOpen?.(p));
        return el('li', {}, b);
      }),
    );
    if (!this.list.length) this.ul.append(el('li', { class: 'now__empty' }, 'Add home or work to see what is nearby.'));
  }

  private async call(method: string, path = '', body?: unknown): Promise<string | null> {
    try {
      const res = await fetch(`/api/places${path}`, {
        method,
        credentials: 'same-origin',
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      if (!res.ok) {
        const { error } = (await res.json().catch(() => ({}))) as { error?: string };
        return error === 'outside_area' ? 'That spot is outside the map area.' : error === 'too_many_places' ? 'You can save up to 20 places.' : 'Could not save. Try again.';
      }
      this.list = (await res.json()) as Place[];
      this.draw();
      this.render();
      this.onChange?.();
      return null;
    } catch {
      return 'Could not reach the server. Try again.';
    }
  }

  // ---------------------------------------------------------------- picking a spot

  private pick(text: string, done: (at: LonLat) => void): void {
    document.getElementById('pick-text')!.textContent = text;
    this.hint.hidden = false;
    document.getElementById('panel')!.classList.remove('panel--open'); // phones: show the map
    this.picked = done;
  }

  private cancelPick(): void {
    this.hint.hidden = true;
    this.picked = null;
  }

  /** True when the click was used to place something. */
  handleClick(at: LonLat): boolean {
    const done = this.picked;
    if (!done) return false;
    this.cancelPick();
    done(at);
    return true;
  }

  // ---------------------------------------------------------------- forms

  private body(p: Omit<Place, 'id' | 'approx'>) {
    return { name: p.name, kind: p.kind, address: p.address, lon: Math.round(p.lon * 1e6) / 1e6, lat: Math.round(p.lat * 1e6) / 1e6 };
  }

  private form(at: LonLat, p?: Place): void {
    const name = el('input', { class: 'field__input', name: 'name', maxlength: '60', required: '', autocomplete: 'off' });
    const address = el('input', { class: 'field__input', name: 'address', maxlength: '200', autocomplete: 'off' });
    const kind = el('select', { class: 'field__input', name: 'kind' }, ...KINDS.map(([v, l]) => el('option', { value: v }, l)));
    name.value = p?.name ?? '';
    address.value = p?.address ?? '';
    kind.value = p?.kind ?? 'home';
    const error = el('p', { class: 'field__error', role: 'alert' });
    const f = el(
      'form',
      { class: 'form' },
      el('label', { class: 'field' }, 'Name', name),
      el('label', { class: 'field' }, 'Type', kind),
      el('label', { class: 'field' }, 'Address (optional)', address),
      error,
      el('button', { type: 'submit', class: 'btn btn--main' }, 'Save place'),
      el('p', { class: 'drawer__note' }, 'Saved on this computer only. The address is a note for you and is never looked up online.'),
    );
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!name.value.trim()) {
        error.textContent = 'Enter a name.';
        return;
      }
      const before = new Set(this.list.map((x) => x.id));
      const body = this.body({ name: name.value.trim(), kind: kind.value as Place['kind'], address: address.value.trim() || null, lon: at[0], lat: at[1] });
      error.textContent = (p ? await this.call('PUT', `/${p.id}`, body) : await this.call('POST', '', body)) ?? '';
      if (error.textContent) return;
      const saved = this.list.find((x) => (p ? x.id === p.id : !before.has(x.id)));
      if (saved) this.onOpen?.(saved);
    });
    this.onForm?.(p ? `Edit ${p.name}` : 'New place', f);
    name.focus();
  }

  /** Move, edit and remove buttons for a place's drawer. */
  actions(p: Place): HTMLElement {
    const error = el('p', { class: 'field__error', role: 'alert' });
    const button = (text: string, run: (b: HTMLButtonElement) => void) => {
      const b = el('button', { type: 'button', class: 'btn' }, text);
      b.addEventListener('click', () => run(b));
      return b;
    };
    let sure = false;
    return el(
      'div',
      {},
      el(
        'div',
        { class: 'cam__actions place__actions' },
        button('Move', () =>
          this.pick(`Choose the spot for ${p.name}`, async ([lon, lat]) => {
            const err = await this.call('PUT', `/${p.id}`, this.body({ ...p, lon, lat }));
            const moved = this.list.find((x) => x.id === p.id);
            if (err) error.textContent = err;
            else if (moved) this.onOpen?.(moved);
          }),
        ),
        button('Edit', () => this.form([p.lon, p.lat], p)),
        button('Remove', async (b) => {
          if (!sure) {
            sure = true;
            b.textContent = 'Remove for good?';
            return;
          }
          const err = await this.call('DELETE', `/${p.id}`);
          if (err) error.textContent = err;
          else this.onClosed?.();
        }),
      ),
      error,
    );
  }
}
