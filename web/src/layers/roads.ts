import type { ExpressionSpecification, Map as MlMap } from 'maplibre-gl';

/**
 * Route shields and freeway names, replacing the basemap's small grey route
 * numbers. Shields follow the US look: Interstate (red/blue), US highway
 * (white), California state route (green), and the text names the system
 * ("I-5", "US 101", "CA 110") so a number is never ambiguous.
 *
 * Data: OpenMapTiles `transportation_name` (ref, network, class, name).
 */

interface ShieldStyle {
  /** Image id. */
  id: string;
  fill: string;
  /** Optional band across the top (Interstate red). */
  band?: string;
  stroke: string;
  text: string;
}

const SHIELDS: Record<string, ShieldStyle> = {
  'us-interstate': { id: 'bw-shield-i', fill: '#1d4fa3', band: '#c8202f', stroke: '#ffffff', text: '#ffffff' },
  'us-highway': { id: 'bw-shield-us', fill: '#f4f4f4', stroke: '#111111', text: '#111111' },
  'us-state': { id: 'bw-shield-ca', fill: '#1e7a3e', stroke: '#e8f5ec', text: '#ffffff' },
  other: { id: 'bw-shield-other', fill: '#3a3f46', stroke: '#9aa3ad', text: '#e6e9ec' },
};

// Image geometry in device pixels (drawn at 2× for sharp text on any screen).
const W = 48;
const H = 40;
const R = 8;
const PR = 2;

function shieldImage(s: ShieldStyle) {
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d')!;
  const sw = 3;
  const path = () => {
    g.beginPath();
    g.roundRect(sw / 2, sw / 2, W - sw, H - sw, R);
  };
  path();
  g.fillStyle = s.fill;
  g.fill();
  if (s.band) {
    g.save();
    path();
    g.clip();
    g.fillStyle = s.band;
    g.fillRect(0, 0, W, H * 0.3);
    g.restore();
  }
  path();
  g.lineWidth = sw;
  g.strokeStyle = s.stroke;
  g.stroke();
  return g.getImageData(0, 0, W, H);
}

/** Route and name labels sit on lines; the same source layer also holds exit-number points. */
const isLine: ExpressionSpecification = ['match', ['geometry-type'], ['LineString', 'MultiLineString'], true, false];

const network = ['coalesce', ['get', 'network'], ''] as ExpressionSpecification;

const shieldImageExpr: ExpressionSpecification = [
  'match',
  network,
  'us-interstate', SHIELDS['us-interstate'].id,
  'us-highway', SHIELDS['us-highway'].id,
  'us-state', SHIELDS['us-state'].id,
  SHIELDS.other.id,
];

const shieldText: ExpressionSpecification = [
  'match',
  network,
  'us-interstate', ['concat', 'I-', ['get', 'ref']],
  'us-highway', ['concat', 'US ', ['get', 'ref']],
  'us-state', ['concat', 'CA ', ['get', 'ref']],
  ['get', 'ref'],
];

const shieldTextColor: ExpressionSpecification = [
  'match',
  network,
  'us-interstate', SHIELDS['us-interstate'].text,
  'us-highway', SHIELDS['us-highway'].text,
  'us-state', SHIELDS['us-state'].text,
  SHIELDS.other.text,
];

export function addRouteShields(map: MlMap): void {
  for (const s of Object.values(SHIELDS)) {
    if (map.hasImage(s.id)) continue;
    map.addImage(s.id, shieldImage(s), {
      pixelRatio: PR,
      // Only the straight middle stretches, so corners stay round for long text.
      stretchX: [[R + 4, W - R - 4]],
      content: [8, 4, W - 8, H - 4],
    });
  }

  const before = map.getStyle().layers.find((l) => l.id.startsWith('place_'))?.id;
  const style = map.getStyle();
  const source = style.layers.find((l) => l.id === 'highway_name_motorway');
  if (!source || !('source' in source)) return;

  // The basemap's own number labels: replaced by the shields below.
  map.setLayoutProperty('highway_name_motorway', 'visibility', 'none');
  // Freeways are black in the dark basemap, like surface streets: tint them so they read as freeways.
  if (map.getLayer('highway_motorway_inner')) {
    map.setPaintProperty('highway_motorway_inner', 'line-color', [
      'interpolate', ['linear'], ['zoom'],
      5.8, 'hsla(38,30%,60%,0.5)',
      6, '#3b3224',
      12, '#4a3e2a',
    ]);
  }

  // Freeway names along the line when zoomed in ("GOLDEN STATE FREEWAY").
  map.addLayer(
    {
      id: 'bw-freeway-names',
      type: 'symbol',
      source: source.source,
      'source-layer': 'transportation_name',
      minzoom: 11,
      filter: ['all', isLine, ['==', ['get', 'class'], 'motorway'], ['has', 'name']],
      layout: {
        'symbol-placement': 'line',
        'symbol-spacing': 500,
        'text-field': ['coalesce', ['get', 'name_en'], ['get', 'name']],
        'text-font': ['Noto Sans Regular'],
        'text-size': 10.5,
        'text-letter-spacing': 0.08,
        'text-transform': 'uppercase',
        'text-max-angle': 30,
        'text-rotation-alignment': 'map',
      },
      paint: {
        'text-color': '#c9b98a',
        'text-halo-color': 'rgba(0,0,0,0.9)',
        'text-halo-width': 1.4,
      },
    },
    before,
  );

  // Shields on numbered routes: every freeway, plus US and state routes on other roads.
  map.addLayer(
    {
      id: 'bw-route-shields',
      type: 'symbol',
      source: source.source,
      'source-layer': 'transportation_name',
      minzoom: 6,
      filter: [
        'all',
        isLine,
        ['has', 'ref'],
        ['<=', ['length', ['to-string', ['get', 'ref']]], 5],
        [
          'any',
          ['==', ['get', 'class'], 'motorway'],
          ['match', network, ['us-interstate', 'us-highway', 'us-state'], true, false],
        ],
      ],
      layout: {
        'symbol-placement': 'line',
        'symbol-spacing': ['interpolate', ['linear'], ['zoom'], 7, 220, 12, 400],
        'icon-image': shieldImageExpr,
        'icon-text-fit': 'width',
        'icon-text-fit-padding': [0, 3, 0, 3],
        'icon-rotation-alignment': 'viewport',
        'text-rotation-alignment': 'viewport',
        'text-field': shieldText,
        'text-font': ['Noto Sans Bold'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 7, 10, 12, 12],
        // Interstates win over US routes, which win over state routes.
        'symbol-sort-key': ['match', network, 'us-interstate', 0, 'us-highway', 1, 'us-state', 2, 3],
      },
      paint: {
        'text-color': shieldTextColor,
      },
    },
    before,
  );
}
