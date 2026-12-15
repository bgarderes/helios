import { el } from '../layers/base';

export type Point = [time: number, value: number];

const W = 326;
const H = 110;
const PAD = 6;
const NS = 'http://www.w3.org/2000/svg';
function svg(tag: string, attrs: Record<string, string | number>, text = ''): SVGElement {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  e.textContent = text;
  return e;
}
const timeFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });

/**
 * One line over time. Hover or touch reads a value. `marks` are horizontal
 * reference lines, drawn only where they fall inside the range shown.
 */
export function timeChart(points: Point[], opts: { label: string; format: (v: number) => string; minSpan: number; marks?: { value: number; label: string; color: string }[] }): HTMLElement {
  const t0 = points[0][0];
  const t1 = points[points.length - 1][0];
  const values = points.map((p) => p[1]);
  const lowest = Math.min(...values);
  const highest = Math.max(...values);
  // A minimum span keeps sensor jitter from looking like a flood.
  const span = Math.max(opts.minSpan, highest - lowest) * 1.15;
  const mid = (lowest + highest) / 2;
  const lo = mid - span / 2;
  const x = (t: number) => PAD + ((t - t0) / Math.max(1, t1 - t0)) * (W - 2 * PAD);
  const y = (v: number) => H - PAD - ((v - lo) / span) * (H - 2 * PAD);

  // Gaps in the record stay gaps: no line across more than 6 hours.
  const d = points.map(([t, v], i) => `${i && t - points[i - 1][0] < 6 * 3_600_000 ? 'L' : 'M'}${x(t).toFixed(1)} ${y(v).toFixed(1)}`).join('');
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'spark__svg', role: 'img', 'aria-label': `${opts.label}: now ${opts.format(values[values.length - 1])}, lowest ${opts.format(lowest)}, highest ${opts.format(highest)}` });
  const labels: SVGElement[] = [];
  for (const m of opts.marks ?? []) {
    if (m.value < lo || m.value > lo + span) continue;
    root.append(svg('line', { x1: PAD, x2: W - PAD, y1: y(m.value), y2: y(m.value), class: 'spark__base', style: `stroke:${m.color}` }));
    labels.push(svg('text', { x: PAD, y: y(m.value) < 14 ? y(m.value) + 10 : y(m.value) - 3, class: 'chart__mark', fill: m.color }, m.label));
  }
  const cross = svg('line', { y1: 0, y2: H, class: 'spark__cross', visibility: 'hidden' });
  const dot = svg('circle', { r: 4, class: 'spark__dot', visibility: 'hidden' });
  root.append(svg('path', { d, class: 'spark__line' }), ...labels, cross, dot);

  const idle = `Range ${opts.format(lowest)} to ${opts.format(highest)}`;
  const read = el('span', { class: 'spark__read' }, idle);
  root.addEventListener('pointermove', (e) => {
    const r = root.getBoundingClientRect();
    const t = t0 + ((((e as PointerEvent).clientX - r.left) / r.width) * W - PAD) / (W - 2 * PAD) * (t1 - t0);
    const p = points.reduce((a, b) => (Math.abs(b[0] - t) < Math.abs(a[0] - t) ? b : a));
    for (const k of ['x1', 'x2']) cross.setAttribute(k, String(x(p[0])));
    dot.setAttribute('cx', String(x(p[0])));
    dot.setAttribute('cy', String(y(p[1])));
    for (const n of [cross, dot]) n.setAttribute('visibility', 'visible');
    read.textContent = `${timeFmt.format(p[0])} PT · ${opts.format(p[1])}`;
  });
  root.addEventListener('pointerleave', () => {
    for (const n of [cross, dot]) n.setAttribute('visibility', 'hidden');
    read.textContent = idle;
  });
  return el('div', { class: 'spark chart' }, el('div', { class: 'spark__head mono' }, el('span', {}, opts.label), read), root);
}
