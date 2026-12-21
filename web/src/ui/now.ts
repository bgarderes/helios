import type { Baseline, NowItem } from '../insights';
import { el } from '../layers/base';
import { tile, type Glyph } from './glyphs';
import { GROUPS, type LayerId } from './layers';

const ICON = new Map<LayerId, { glyph: Glyph; color: string }>(GROUPS.flatMap((g) => g.layers.map((l): [LayerId, { glyph: Glyph; color: string }] => [l.id, { glyph: l.glyph, color: l.color }])));
export const layerIcon = (id: LayerId) => ICON.get(id)!;
/** The layer's icon tile, for list rows. */
export const layerTile = (id: LayerId) => tile(layerIcon(id).glyph, layerIcon(id).color);

const SHORT = 5;

/** The "Now" list at the top of the menu. */
export class NowList {
  private list = document.getElementById('now-list')!;
  private more = document.getElementById('now-more') as HTMLButtonElement;
  private foot = document.getElementById('now-foot')!;
  private all = false;
  private items: NowItem[] = [];
  private onPick: (item: NowItem) => void;

  constructor(onPick: (item: NowItem) => void) {
    this.onPick = onPick;
    this.more.addEventListener('click', () => {
      this.all = !this.all;
      this.render();
    });
  }

  set(items: NowItem[], baselines: Baseline[], loading: boolean): void {
    this.items = items;
    const learning = baselines.find((b) => b.normal === null);
    this.foot.textContent = learning ? `Learning what is normal for this hour: ${learning.days} of ${learning.daysNeeded} days` : '';
    this.foot.hidden = !learning;
    this.render(loading);
  }

  private render(loading = false): void {
    const shown = this.all ? this.items : this.items.slice(0, SHORT);
    // Keep keyboard focus on the same item when the list is rebuilt.
    const focused = (document.activeElement as HTMLElement | null)?.dataset.key;
    this.list.replaceChildren(
      ...shown.map((i) => {
        const b = el(
          'button',
          { type: 'button', class: 'event', 'data-key': i.key },
          layerTile(i.layer),
          el('span', { class: 'event__text' }, el('b', {}, i.title), el('span', {}, i.sub)),
          i.near ? el('span', { class: 'event__near' }, i.near) : null,
        );
        b.addEventListener('click', () => this.onPick(i));
        return el('li', {}, b);
      }),
    );
    if (!shown.length) this.list.append(el('li', { class: 'now__empty' }, loading ? 'Loading…' : 'Nothing notable right now.'));
    if (focused) this.list.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus();
    const extra = this.items.length - SHORT;
    this.more.hidden = extra <= 0;
    this.more.textContent = this.all ? 'Show fewer' : `Show ${extra} more`;
  }
}
