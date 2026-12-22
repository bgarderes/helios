import { RADAR_LEGEND, type RadarLayer } from '../layers/radar';

const PT = 'America/Los_Angeles';
const timeFmt = new Intl.DateTimeFormat('en-US', { timeZone: PT, hour: 'numeric', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat('en-US', { timeZone: PT, weekday: 'short' });
const STEP_MS = 550;
/** Rest on the last frame before starting over. */
const REST_STEPS = 3;

const PLAY = 'M8 5v14l11-7L8 5Z';
const PAUSE = 'M8 5v14M16 5v14';

/** The time bar under the map while rain is on: the past hour, now, and the next 12 hours. */
export class RainBar {
  private box = document.getElementById('rain')!;
  private slider = document.getElementById('rain-slider') as HTMLInputElement;
  private play = document.getElementById('rain-play') as HTMLButtonElement;
  private when = document.getElementById('rain-when')!;
  private what = document.getElementById('rain-what')!;
  private mark = document.getElementById('rain-now') as HTMLButtonElement;
  private ticks = document.getElementById('rain-ticks')!;
  private swatchRow = document.getElementById('rain-legend')!;
  private layer: RadarLayer;
  private index = 0;
  /** Stay on the newest picture as new ones arrive, until the user moves away. */
  private live = true;
  private timer = 0;
  private rest = 0;

  constructor(layer: RadarLayer) {
    this.layer = layer;
    this.slider.addEventListener('input', () => {
      const to = Number(this.slider.value); // read first: stop() redraws the slider
      this.stop();
      this.go(to);
    });
    this.play.addEventListener('click', () => (this.timer ? this.stop() : this.start()));
    this.mark.addEventListener('click', () => {
      this.stop();
      this.go(layer.nowIndex);
    });
    layer.onVisible = (on) => {
      if (!on) this.stop();
      this.render();
    };
    let shown = '';
    layer.onChange = () => {
      const frames = layer.frames;
      const list = frames.map((f) => f.id).join();
      if (list !== shown) {
        // Keep the same moment on screen when the list moves on.
        const before = this.time;
        shown = list;
        this.index = this.live || before === null ? layer.nowIndex : frames.reduce((best, f, i) => (Math.abs(f.time - before) < Math.abs(frames[best].time - before) ? i : best), 0);
      }
      this.go(this.index, this.live);
    };
    this.swatchRow.replaceChildren(
      ...RADAR_LEGEND.map(([label, color]) => {
        const s = document.createElement('span');
        s.className = 'rain__sw';
        s.style.setProperty('--c', color);
        s.title = label;
        return s;
      }),
    );
    document.addEventListener('keydown', (e) => {
      if (this.box.hidden) return;
      if (document.querySelector('dialog[open]')) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (e.code === 'Space' && (!t || t === document.body || t.id === 'map' || this.box.contains(t))) {
        if (t?.tagName === 'BUTTON') return;
        e.preventDefault();
        if (this.timer) this.stop();
        else this.start();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        this.stop();
        this.go(this.index - 1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        this.stop();
        this.go(this.index + 1);
      } else if (e.key === '0' || e.key === 'Home') {
        e.preventDefault();
        this.stop();
        this.go(this.layer.nowIndex);
      }
    });
    this.render();
  }

  private time: number | null = null;

  private go(i: number, live = i === this.layer.nowIndex): void {
    this.index = Math.max(0, Math.min(this.layer.frames.length - 1, i));
    this.live = live && !this.timer;
    const f = this.layer.frames[this.index];
    this.time = f?.time ?? null;
    this.layer.show(f?.id ?? null);
    this.render();
  }

  private start(): void {
    this.rest = 0;
    this.timer = window.setInterval(() => {
      if (document.hidden) return;
      const { frames } = this.layer;
      if (this.index >= frames.length - 1 && this.rest++ < REST_STEPS) return;
      this.rest = 0;
      // Skip what has not loaded yet.
      for (let n = 1; n <= frames.length; n++) {
        const next = (this.index + n) % frames.length;
        if (this.layer.stateOf(frames[next].id) === 'ready') return this.go(next);
      }
    }, STEP_MS);
    this.render();
  }

  private stop(): void {
    window.clearInterval(this.timer);
    this.timer = 0;
    this.render();
  }

  /** Once a minute: "5 min ago" moves on. */
  tick(): void {
    this.render();
  }

  private render(): void {
    const { frames } = this.layer;
    const on = this.layer.isVisible && frames.length > 0;
    this.box.hidden = !on;
    document.body.classList.toggle('has-rain', on);
    if (!on) return;
    const f = frames[this.index];
    const now = Date.now();
    this.slider.max = String(frames.length - 1);
    this.slider.value = String(this.index);
    const at = `${dayFmt.format(f.time) === dayFmt.format(now) ? '' : `${dayFmt.format(f.time)} `}${timeFmt.format(f.time)}`;
    this.when.textContent = at;
    const minutes = Math.round((now - f.time) / 60_000);
    const state = this.layer.stateOf(f.id);
    const gap = f.forecast ? `Forecast, in ${-minutes < 90 ? `${Math.max(1, -minutes)} min` : `${Math.round(-minutes / 60)} h`}` : `Radar, ${minutes < 1 ? 'just now' : `${minutes} min ago`}`;
    this.what.textContent = state === 'ready' ? gap : state === 'failed' ? `${gap}: not available` : `${gap}: loading…`;
    this.slider.setAttribute('aria-valuetext', `${at}, ${this.what.textContent}`);
    this.box.dataset.kind = f.forecast ? 'forecast' : 'radar';
    // Where the radar ends and the forecast begins.
    const split = frames.length > 1 ? (this.layer.nowIndex / (frames.length - 1)) * 100 : 0;
    this.slider.style.setProperty('--now', `${split}%`);
    this.renderTicks(frames.length, this.layer.nowIndex);
    this.mark.hidden = this.index === this.layer.nowIndex;
    this.play.setAttribute('aria-label', this.timer ? 'Pause (Space)' : 'Play (Space)');
    this.play.querySelector('path')!.setAttribute('d', this.timer ? PAUSE : PLAY);
  }

  private renderTicks(total: number, nowIdx: number): void {
    if (total < 2) {
      this.ticks.replaceChildren();
      return;
    }
    const items: HTMLElement[] = [];
    const add = (idx: number, label: string, cls = '') => {
      if (idx < 0 || idx >= total) return;
      const s = document.createElement('span');
      s.className = `rain__tick ${cls}`.trim();
      s.style.left = `${(idx / (total - 1)) * 100}%`;
      s.textContent = label;
      items.push(s);
    };
    if (nowIdx > 1) add(0, '−1h');
    add(nowIdx, 'Now', 'rain__tick--now');
    const fcCount = total - 1 - nowIdx;
    for (const h of [3, 6, 9, 12]) {
      if (h <= fcCount) add(nowIdx + h, `+${h}h`);
    }
    this.ticks.replaceChildren(...items);
  }
}
