import type { Map as MlMap } from 'maplibre-gl';
import { GLYPHS, type Glyph } from '../ui/glyphs';

const SIZE = 84; // device px, shown at a third of that (pixelRatio 3)

/** A filled circle with a white ring and a white glyph, drawn on a canvas so no sprite files are needed. */
function draw(glyph: Glyph, fill: string): ImageData {
  const c = document.createElement('canvas');
  c.width = c.height = SIZE;
  const g = c.getContext('2d')!;
  const mid = SIZE / 2;
  g.shadowColor = 'rgba(0,0,0,0.35)';
  g.shadowBlur = 6;
  g.shadowOffsetY = 2;
  g.beginPath();
  g.arc(mid, mid, 35, 0, Math.PI * 2);
  g.fillStyle = '#fff';
  g.fill();
  g.shadowColor = 'transparent';
  g.beginPath();
  g.arc(mid, mid, 30, 0, Math.PI * 2);
  g.fillStyle = fill;
  g.fill();
  const k = 1.6;
  g.translate(mid - 12 * k, mid - 12 * k);
  g.scale(k, k);
  g.strokeStyle = '#fff';
  g.lineWidth = 2.4;
  g.lineCap = g.lineJoin = 'round';
  g.stroke(new Path2D(GLYPHS[glyph]));
  return g.getImageData(0, 0, SIZE, SIZE);
}

/** Add an icon once; returns its id. */
export function ensureIcon(map: MlMap, glyph: Glyph, color: string): string {
  const id = `pin-${glyph}-${color.replace('#', '')}`;
  if (!map.hasImage(id)) map.addImage(id, draw(glyph, color), { pixelRatio: 3 });
  return id;
}
