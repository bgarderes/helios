import { el, extLink, fmtPacific, type Description, type FC } from '../layers/base';

type Health = 'ok' | 'dip' | 'outage' | 'unknown';
interface Signal {
  ratio: number | null;
  normal: number | null;
  history: (number | null)[];
  historyFrom: number;
  historyStep: number;
}
interface Network {
  id: string;
  name: string;
  health: Health;
  routes: Signal | null;
  probes: Signal | null;
  routesOnly: boolean;
}
interface SmallNetwork {
  name: string;
  signal: 'routes' | 'probes';
  since: number;
  percent: number;
}

const HEALTH: Record<Health, [string, string]> = {
  ok: ['Normal', 'var(--ok)'],
  dip: ['Below normal', 'var(--warn)'],
  outage: ['Likely outage', 'var(--bad)'],
  unknown: ['No recent data', 'var(--off)'],
};

const pct = (r: number | null | undefined) => (r === null || r === undefined ? '—' : `${(r * 100).toFixed(1)}%`);
const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit', hour12: false });

const W = 326;
const H = 44;
const PAD = 5;
const NS = 'http://www.w3.org/2000/svg';
function svg(tag: string, attrs: Record<string, string | number>): SVGElement {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

/** 24 h line of "percent of normal", on a scale shared by every network. Hover or touch reads a value. */
function sparkline(s: Signal, label: string, floor: number): HTMLElement {
  const n = s.history.length;
  const x = (i: number) => PAD + (i / Math.max(1, n - 1)) * (W - 2 * PAD);
  const top = 1030;
  const y = (v: number) => PAD + ((top - Math.min(top, Math.max(floor, v))) / (top - floor)) * (H - 2 * PAD);

  let d = '';
  let pen = false;
  s.history.forEach((v, i) => {
    if (v === null) pen = false;
    else {
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`;
      pen = true;
    }
  });
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'spark__svg', role: 'img', 'aria-label': `${label}, last 24 hours, now ${pct(s.ratio)} of normal` });
  const cross = svg('line', { y1: 0, y2: H, class: 'spark__cross', visibility: 'hidden' });
  const dot = svg('circle', { r: 4, class: 'spark__dot', visibility: 'hidden' });
  root.append(svg('line', { x1: PAD, x2: W - PAD, y1: y(1000), y2: y(1000), class: 'spark__base' }), svg('path', { d, class: 'spark__line' }), cross, dot);

  const at = (i: number) => timeFmt.format((s.historyFrom + i * s.historyStep) * 1000);
  const idle = `24 h to ${at(n - 1)} PT`;
  const read = el('span', { class: 'spark__read' }, idle);
  const wrap = el('div', { class: 'spark' }, el('div', { class: 'spark__head mono' }, el('span', {}, label), read), root);
  root.addEventListener('pointermove', (e) => {
    const r = root.getBoundingClientRect();
    const px = (((e as PointerEvent).clientX - r.left) / r.width) * W;
    const i = Math.max(0, Math.min(n - 1, Math.round(((px - PAD) / (W - 2 * PAD)) * (n - 1))));
    const v = s.history[i];
    cross.setAttribute('x1', String(x(i)));
    cross.setAttribute('x2', String(x(i)));
    cross.setAttribute('visibility', 'visible');
    if (v !== null) {
      dot.setAttribute('cx', String(x(i)));
      dot.setAttribute('cy', String(y(v)));
    }
    dot.setAttribute('visibility', v === null ? 'hidden' : 'visible');
    read.textContent = `${at(i)} PT · ${v === null ? 'no data' : `${(v / 10).toFixed(1)}%`}`;
  });
  root.addEventListener('pointerleave', () => {
    cross.setAttribute('visibility', 'hidden');
    dot.setAttribute('visibility', 'hidden');
    read.textContent = idle;
  });
  return wrap;
}

/** Internet health of the big networks. No location data exists, so it lives in the panel and drawer only. */
export class InternetHealth {
  /** True while the drawer shows this view. */
  open = false;
  private networks: Network[] = [];
  private small: SmallNetwork[] | null = null;

  setData(fc: FC): void {
    const props = fc.features.map((f) => f.properties as Record<string, unknown>);
    this.networks = props.filter((p) => p.id !== 'small') as unknown as Network[];
    this.small = (props.find((p) => p.id === 'small')?.networks as SmallNetwork[] | null | undefined) ?? null;
  }

  /** Panel key: the networks with a problem, or one entry saying all is well. */
  legend(): [string, string][] {
    const bad = this.networks.filter((n) => n.health !== 'ok');
    if (!bad.length) return [['All major networks normal', HEALTH.ok[1]]];
    return bad.map((n) => [`${n.name}: ${HEALTH[n.health][0].toLowerCase()}`, HEALTH[n.health][1]]);
  }

  describe(): Description {
    const bad = this.networks.filter((n) => n.health === 'dip' || n.health === 'outage');
    const title = bad.length ? `${bad.length} of ${this.networks.length} below normal` : 'Major networks normal';
    const body = el('div', {}, el('p', { class: 'net__intro' }, 'Share of each network’s California addresses that are reachable, against its own 3-day normal (the dashed line).'));

    // One scale for all charts; it stretches down only when something really drops.
    const all = this.networks.flatMap((n) => [n.routes, n.probes]).flatMap((s) => s?.history ?? []);
    const lowest = Math.min(...all.filter((v): v is number => v !== null), 900);
    const floor = Math.max(0, Math.floor(lowest / 100) * 100);

    const rank: Record<Health, number> = { outage: 0, dip: 1, unknown: 2, ok: 3 };
    for (const n of [...this.networks].sort((a, b) => rank[a.health] - rank[b.health])) {
      const [text, color] = HEALTH[n.health];
      const section = el(
        'section',
        { class: 'net' },
        el(
          'h3',
          { class: 'net__head' },
          el('span', {}, n.name),
          el('span', { class: 'net__state', style: `--c:${color}` }, text),
        ),
        el(
          'p',
          { class: 'net__now mono' },
          n.routesOnly ? `routes ${pct(n.routes?.ratio)}` : `answering ${pct(n.probes?.ratio)} · routes ${pct(n.routes?.ratio)}`,
        ),
      );
      // Chart the probe answers; add routes when they moved, or when they are the only signal.
      if (n.probes?.history.length) section.append(sparkline(n.probes, 'Answering', floor));
      const routesMoved = n.routes?.history.some((v) => v !== null && v < 980);
      if (n.routes?.history.length && (routesMoved || !n.probes)) section.append(sparkline(n.routes, 'Routes', floor));
      body.append(section);
    }
    body.append(el('p', { class: 'drawer__note mono' }, `Chart scale: ${floor / 10}% to 103% of normal`));

    body.append(el('h4', { class: 'drawer__sub' }, 'Smaller networks with an open alert'));
    if (this.small === null) body.append(el('p', { class: 'drawer__note' }, 'Not available right now.'));
    else if (!this.small.length) body.append(el('p', { class: 'drawer__note' }, 'None in California.'));
    else {
      body.append(
        el('ul', { class: 'drawer__list' }, ...this.small.map((s) => el('li', {}, `${s.name} · ${s.percent}% of ${s.signal === 'routes' ? 'routes' : 'addresses answering'} · since ${fmtPacific(s.since)}`))),
      );
    }
    const link = extLink('https://ioda.inetintel.cc.gatech.edu/region/4416', 'IODA California dashboard ↗');
    if (link) body.append(el('p', { class: 'drawer__links' }, link));
    body.append(
      el('p', { class: 'drawer__note' }, 'Covers all of California: IODA has no data by county, so a neighborhood or single-city outage will not show here. For mobile carriers it sees the network core, not cell towers; T-Mobile can only be judged by its routes.'),
    );
    return { kind: 'Internet health', title, body };
  }
}
