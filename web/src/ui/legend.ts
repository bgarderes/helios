/**
 * Floating collapsible micro-legend chip on the map summarizing active
 * color-ramp layers so users don't need to expand every row inside Layers.
 */
import { el } from '../layers/base';
import type { LayerId } from './layers';

interface Entry {
  id: LayerId;
  title: string;
  entries: [string, string][];
  shape: 'dot' | 'box';
}

const STORE = 'helios.legendOpen';

function readOpen(): boolean {
  try {
    const saved = localStorage.getItem(STORE);
    if (saved === '1') return true;
    if (saved === '0') return false;
  } catch {
    /* private mode */
  }
  return window.innerWidth > 760;
}

export class FloatingLegend {
  private root: HTMLElement;
  private toggleBtn: HTMLButtonElement;
  private body: HTMLElement;
  private defs = new Map<LayerId, Entry>();
  private active = new Set<LayerId>();
  private open = readOpen();

  constructor() {
    this.toggleBtn = el('button', { type: 'button', class: 'map-legend__btn', 'aria-expanded': String(this.open) }, 'Key');
    this.body = el('div', { class: 'map-legend__body' });
    this.root = el('aside', { id: 'map-legend', class: 'map-legend glass', 'aria-label': 'Map color key', hidden: '' }, this.toggleBtn, this.body);
    document.body.append(this.root);
    this.toggleBtn.addEventListener('click', () => {
      this.open = !this.open;
      try {
        localStorage.setItem(STORE, this.open ? '1' : '0');
      } catch {
        /* ignore */
      }
      this.render();
    });
  }

  register(id: LayerId, title: string, entries: [string, string][], shape: 'dot' | 'box'): void {
    this.defs.set(id, { id, title, entries, shape });
    if (this.active.has(id)) this.render();
  }

  setVisible(id: LayerId, on: boolean): void {
    if (on) this.active.add(id);
    else this.active.delete(id);
    this.render();
  }

  private render(): void {
    const items = [...this.defs.values()].filter((d) => this.active.has(d.id) && d.entries.length > 0);
    this.root.hidden = items.length === 0;
    if (!items.length) return;
    this.root.dataset.open = String(this.open);
    this.toggleBtn.setAttribute('aria-expanded', String(this.open));
    this.toggleBtn.textContent = this.open ? 'Key ▾' : `Key (${items.length})`;
    this.body.hidden = !this.open;
    if (!this.open) return;
    this.body.replaceChildren(
      ...items.map((d) => {
        const ul = el('ul', { class: `legend legend--${d.shape}` });
        for (const [label, color] of d.entries) {
          const sw = el('span', { class: 'legend__sw' });
          sw.style.setProperty('--c', color);
          ul.append(el('li', {}, sw, label));
        }
        return el('div', { class: 'map-legend__group' }, el('span', { class: 'map-legend__title' }, d.title), ul);
      }),
    );
  }
}
