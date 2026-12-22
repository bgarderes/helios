/** Line icons on a 24 x 24 grid, drawn for Helios. Used in the menu and on the map markers. */
export const GLYPHS = {
  flame: 'M12 3c1 3.5 5.5 5.5 5.5 11a5.5 5.5 0 0 1-11 0c0-2.2 1-3.6 2.2-4.8C9 11 10 11.5 10.5 12 11.5 9 10.5 6 12 3Z',
  quake: 'M2 12h4l2.5-7 4 14 3-10 1.8 3H22',
  bolt: 'M13 2 5 13.5h6L10.5 22 19 10h-6.2L13 2Z',
  drop: 'M12 3.5c3.5 4.5 6 7.3 6 10.5a6 6 0 0 1-12 0c0-3.2 2.5-6 6-10.5Z',
  car: 'M4 16v-4l2-5.5h12l2 5.5v4M4 12h16M3.5 16h17v2.5h-3V16M6.5 16v2.5h-3V16',
  wind: 'M3 9h11a3 3 0 1 0-3-3M3 14h15a3 3 0 1 1-3 3M3 19h6',
  cone: 'M4 20h16M7 20l5-16 5 16M9 13.5h6',
  bar: 'M5 12h14',
  bang: 'M12 5v9M12 18.5v.01',
  snow: 'M12 3v18M4.2 7.5l15.6 9M19.8 7.5l-15.6 9',
  camera: 'M3 8h4l1.5-2.5h7L17 8h4v11H3V8Zm9 8.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z',
  video: 'M3 7h11v10H3V7Zm11 4 7-3.5v9L14 13',
  train: 'M7 3h10a2 2 0 0 1 2 2v9a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V5a2 2 0 0 1 2-2ZM5 11h14M8 17l-2 4M16 17l2 4',
  bus: 'M6 4h12a2 2 0 0 1 2 2v11H4V6a2 2 0 0 1 2-2ZM4 12h16M7 17v3M17 17v3M8 14.5h.01M16 14.5h.01',
  plane: 'M12 2.5c1 0 1.5 1.2 1.5 2.5v4.5l7.5 4.5v2l-7.5-2.3v4.3l2.5 1.8V21L12 20l-4 1v-1.2L10.5 18v-4.3L3 16v-2l7.5-4.5V5c0-1.3.5-2.5 1.5-2.5Z',
  wave: 'M3 9c3 0 3-2.5 6-2.5S12 9 15 9s3-2.5 6-2.5M3 16c3 0 3-2.5 6-2.5s3 2.5 6 2.5 3-2.5 6-2.5',
  buoy: 'M12 3v4M8.5 14l2-7h3l2 7M5 14h14l-2 4H7l-2-4ZM3 21c2 0 2-1 4.5-1s2.5 1 4.5 1 2-1 4.5-1 2.5 1 4.5 1',
  smoke: 'M7 18a4 4 0 0 1-.5-8 5.5 5.5 0 0 1 10.6-1A4.5 4.5 0 0 1 17 18H7Z',
  leaf: 'M5 19C4 10 9 5 19 5c0 10-5 15-14 14ZM5 19l7-7',
  alert: 'M12 4 2.5 20h19L12 4ZM12 10v5M12 17.5v.01',
  speed: 'M4 18a8.5 8.5 0 1 1 16 0M12 14l4-5',
  net: 'M3 9.5a13 13 0 0 1 18 0M6.5 13.5a8 8 0 0 1 11 0M10 17.5a3 3 0 0 1 4 0',
  home: 'M4 11 12 4l8 7v9h-5.5v-5.5h-5V20H4v-9Z',
  work: 'M3.5 8h17v11.5h-17V8ZM9 8V5h6v3M3.5 13h17',
  star: 'm12 3.5 2.6 5.4 5.9.8-4.3 4.1 1 5.9-5.2-2.8-5.2 2.8 1-5.9-4.3-4.1 5.9-.8L12 3.5Z',
  exit: 'M11 4H5v16h6M15 8l4 4-4 4M19 12H9',
  edge: 'M12 3l6 3.5 2.5 6L17 19l-6 2-6-4-1.5-6L7 5.5 12 3ZM12 10v.01M9.5 14v.01M14.5 14v.01',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 2.5V5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3 7 7M17 17l1.7 1.7M18.7 5.3 17 7M7 17l-1.7 1.7',
  bell: 'M6 16V10.5a6 6 0 0 1 12 0V16l1.5 2h-15L6 16ZM10 21h4',
} as const;
export type Glyph = keyof typeof GLYPHS;

/** A white icon on a rounded square of `color`, like a settings row. */
export function tile(glyph: Glyph, color: string, cls = ''): HTMLElement {
  const box = document.createElement('span');
  box.className = `tile ${cls}`.trim();
  box.style.setProperty('--c', color);
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', GLYPHS[glyph]);
  svg.append(path);
  box.append(svg);
  return box;
}
