import type { Map as MlMap } from 'maplibre-gl';

/** Marker shapes drawn on a canvas, so no sprite files are needed. */
export type Shape = 'triangle' | 'diamond' | 'round';
type Mark = 'bang' | 'bar' | 'snow' | 'bolt' | 'drop' | 'flame' | 'home' | 'work' | 'star';

const SIZE = 44; // device px, shown at half size (pixelRatio 2)

function draw(shape: Shape, fill: string, mark: Mark): ImageData {
  const c = document.createElement('canvas');
  c.width = c.height = SIZE;
  const g = c.getContext('2d')!;
  const m = 4;
  g.beginPath();
  if (shape === 'triangle') {
    g.moveTo(SIZE / 2, m);
    g.lineTo(SIZE - m, SIZE - m - 2);
    g.lineTo(m, SIZE - m - 2);
  } else if (shape === 'round') {
    g.arc(SIZE / 2, SIZE / 2, SIZE / 2 - m - 2, 0, Math.PI * 2);
  } else {
    g.moveTo(SIZE / 2, m);
    g.lineTo(SIZE - m, SIZE / 2);
    g.lineTo(SIZE / 2, SIZE - m);
    g.lineTo(m, SIZE / 2);
  }
  g.closePath();
  g.lineJoin = 'round';
  g.lineWidth = 5;
  g.strokeStyle = 'rgba(8,10,14,0.9)';
  g.stroke();
  g.fillStyle = fill;
  g.fill();

  g.fillStyle = '#111';
  g.strokeStyle = '#111';
  const cx = SIZE / 2;
  if (mark === 'bang') {
    const top = shape === 'triangle' ? 16 : 12;
    g.fillRect(cx - 2, top, 4, 11);
    g.fillRect(cx - 2, top + 14, 4, 4);
  } else if (mark === 'bar') {
    g.fillStyle = '#fff';
    g.fillRect(cx - 9, SIZE / 2 - 3, 18, 6);
  } else if (mark === 'bolt') {
    g.beginPath();
    for (const [x, y] of [[25, 9], [14, 24], [21, 24], [18, 35], [30, 19], [23, 19]]) g.lineTo(x, y);
    g.closePath();
    g.fill();
  } else if (mark === 'drop') {
    g.beginPath();
    g.moveTo(cx, 9);
    g.bezierCurveTo(cx + 4, 17, cx + 9, 20, cx + 9, 26);
    g.arc(cx, 26, 9, 0, Math.PI);
    g.bezierCurveTo(cx - 9, 20, cx - 4, 17, cx, 9);
    g.fill();
  } else if (mark === 'home') {
    g.beginPath();
    for (const [x, y] of [[22, 11], [33, 21], [30, 21], [30, 32], [25, 32], [25, 25], [19, 25], [19, 32], [14, 32], [14, 21], [11, 21]]) g.lineTo(x, y);
    g.closePath();
    g.fill();
  } else if (mark === 'work') {
    g.fillRect(12, 17, 20, 14);
    g.lineWidth = 2.5;
    g.strokeRect(18, 13, 8, 5);
  } else if (mark === 'star') {
    g.beginPath();
    for (let i = 0; i < 10; i++) {
      const r = i % 2 ? 4.5 : 11;
      const t = (i * Math.PI) / 5 - Math.PI / 2;
      g.lineTo(cx + r * Math.cos(t), SIZE / 2 + r * Math.sin(t));
    }
    g.closePath();
    g.fill();
  } else if (mark === 'flame') {
    g.beginPath();
    g.moveTo(cx + 1, 9);
    g.bezierCurveTo(cx + 3, 16, cx + 10, 19, cx + 9, 27);
    g.bezierCurveTo(cx + 8, 37, cx - 8, 37, cx - 9, 27);
    g.bezierCurveTo(cx - 9, 23, cx - 6, 21, cx - 5, 17);
    g.bezierCurveTo(cx - 3, 18, cx - 2, 20, cx - 2, 21);
    g.bezierCurveTo(cx + 1, 18, cx + 1, 13, cx + 1, 9);
    g.fill();
  } else {
    g.lineWidth = 2.5;
    g.lineCap = 'round';
    for (let a = 0; a < 3; a++) {
      const t = (a * Math.PI) / 3;
      g.beginPath();
      g.moveTo(cx - Math.cos(t) * 9, SIZE / 2 - Math.sin(t) * 9);
      g.lineTo(cx + Math.cos(t) * 9, SIZE / 2 + Math.sin(t) * 9);
      g.stroke();
    }
  }
  return g.getImageData(0, 0, SIZE, SIZE);
}

/** Add an icon once; returns its id. */
export function ensureIcon(map: MlMap, shape: Shape, color: string, mark: Mark): string {
  const id = `bw-${shape}-${mark}-${color.replace('#', '')}`;
  if (!map.hasImage(id)) map.addImage(id, draw(shape, color, mark), { pixelRatio: 2 });
  return id;
}
