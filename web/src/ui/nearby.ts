import { fmtMiles, nearest, relatedTo, type Data, type LonLat, type MapEvent } from '../insights';
import { el } from '../layers/base';
import { fmtFlow, fmtLevel } from '../layers/rivers';
import { layerColor } from './now';
import type { LayerId } from './layers';

export type OpenFeature = (layer: LayerId, id: string | number) => void;

/** A clickable event line, shared by the drawer sections. */
export function eventRow(e: MapEvent, aside: string, open: OpenFeature): HTMLElement {
  const b = el(
    'button',
    { type: 'button', class: 'event' },
    el('span', { class: 'event__dot', style: `--c:${layerColor(e.layer)}` }),
    el('span', { class: 'event__text' }, el('b', {}, e.title), el('span', {}, e.sub), aside ? el('span', { class: 'event__near' }, aside) : null),
  );
  b.addEventListener('click', () => e.featureId !== null && open(e.layer, e.featureId));
  return el('li', {}, b);
}

/** The closest cameras to a spot, with one picture. */
export function camerasSection(data: Data, at: LonLat, open: OpenFeature): HTMLElement {
  const road = nearest(data, 'cameras', at, 3, 3);
  const web = nearest(data, 'webcams', at, 15, road.length ? 2 : 4);
  const root = el('section', {}, el('h3', { class: 'drawer__sub' }, 'Nearest cameras'));
  if (!road.length && !web.length) {
    root.append(el('p', { class: 'drawer__list' }, 'No road camera within 3 mi or webcam within 15 mi.'));
    return root;
  }
  // Beside a river gauge its own camera says more than the nearest freeway.
  const river = web.find((c) => c.props.kind === 'river' && c.miles <= 0.6);
  const pic = river
    ? { layer: 'webcams' as const, id: river.id, name: (river.props.cams as { name: string }[])[0].name }
    : road[0] && road[0].miles <= 1.5
      ? { layer: 'cameras' as const, id: road[0].id, name: String(road[0].props.name) }
      : null;
  if (pic) {
    const img = el('img', { class: 'near__img', alt: `Current view: ${pic.name}`, src: `/api/${pic.layer}/${encodeURIComponent(pic.id)}/image?t=${Date.now()}` });
    const b = el('button', { type: 'button', class: 'near__pic', 'aria-label': `Open camera ${pic.name}` }, img);
    img.addEventListener('error', () => b.remove());
    b.addEventListener('click', () => open(pic.layer, pic.id));
    root.append(b);
  }
  const line = (layer: LayerId, c: (typeof road)[number]) => {
    const cams = c.props.cams as { name: string }[] | undefined;
    const b = el('button', { type: 'button', class: 'linklike near__cam' }, el('span', {}, cams ? cams[0].name : String(c.props.name)), el('span', { class: 'mono' }, fmtMiles(c.miles)));
    b.addEventListener('click', () => open(layer, c.id));
    return el('li', {}, b);
  };
  root.append(el('ul', { class: 'drawer__list' }, ...[...road.map((c) => ({ layer: 'cameras' as const, c })), ...web.map((c) => ({ layer: 'webcams' as const, c }))].sort((a, b) => a.c.miles - b.c.miles).map(({ layer, c }) => line(layer, c))));
  root.append(el('p', { class: 'drawer__note' }, 'Closest by distance. A camera may face another way or have a hill in between.'));
  return root;
}

/** For a river camera: the gauge it stands beside. */
export function gaugeSection(data: Data, at: LonLat, open: OpenFeature): HTMLElement | null {
  const g = nearest(data, 'rivers', at, 0.6, 1)[0];
  if (!g) return null;
  const { name, levelFt, flowCfs } = g.props as { name: string; levelFt: number | null; flowCfs: number | null };
  const b = el('button', { type: 'button', class: 'linklike near__cam' }, el('span', {}, name), el('span', { class: 'mono' }, [levelFt === null ? null : fmtLevel(levelFt), flowCfs === null ? null : fmtFlow(flowCfs)].filter(Boolean).join(' · ')));
  b.addEventListener('click', () => open('rivers', g.id));
  return el('section', {}, el('h3', { class: 'drawer__sub' }, 'Water level here'), el('ul', { class: 'drawer__list' }, el('li', {}, b)));
}

/** Events that may be connected, or null when there are none. */
export function relatedSection(event: MapEvent, all: MapEvent[], open: OpenFeature): HTMLElement | null {
  const list = relatedTo(event, all);
  if (!list.length) return null;
  return el(
    'section',
    {},
    el('h3', { class: 'drawer__sub' }, 'Possibly related'),
    el('ul', { class: 'events' }, ...list.map((r) => eventRow(r.event, r.why, open))),
    el('p', { class: 'drawer__note' }, 'A guess from place and time only, not a confirmed cause.'),
  );
}
