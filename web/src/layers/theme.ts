import type { FilterSpecification, Map as MlMap } from 'maplibre-gl';

/**
 * Light and dark versions of the basemap. Both recolor the same OpenFreeMap
 * style in place, so switching never reloads the style or the data layers.
 */
interface Palette {
  land: string; urban: string; green: string; water: string; building: string; edge: string;
  freeway: string; freewayEdge: string; major: string; minor: string; rail: string; border: string;
  text: string; textSoft: string; halo: string; sea: string; seaHalo: string; area: string;
}

const LIGHT: Palette = {
  land: '#f5f2ec', urban: '#ece8e1', green: '#d6eac6', water: '#a9d7f0', building: '#e6e1d8', edge: '#d9d4ca',
  freeway: '#f6c35f', freewayEdge: '#dfa63b', major: '#ffffff', minor: '#fbfaf7', rail: '#cfcac0', border: '#a9a4b5',
  text: '#3a3a3c', textSoft: '#5f5f66', halo: '#f8f6f1', sea: '#2a688c', seaHalo: 'rgba(255,255,255,0)', area: '#5b7f98',
};
const DARK: Palette = {
  land: '#212327', urban: '#2a2d32', green: '#23332b', water: '#0f2136', building: '#2e3137', edge: '#3a3e45',
  freeway: '#8a6d35', freewayEdge: '#4e3f22', major: '#434852', minor: '#343840', rail: '#474b52', border: '#6c6a78',
  text: '#e3e3e8', textSoft: '#b4b4bc', halo: '#1b1d20', sea: '#7aa7ce', seaHalo: 'rgba(0,0,0,0)', area: '#6f93ad',
};

/** Labels of our own layers that sit straight on the map. */
const OWN_LABELS = ['calfire-icon', 'buses-label', 'trains-label', 'places-icon', 'wind-arrow'];

const query = window.matchMedia('(prefers-color-scheme: dark)');

/** Once, after the style loads: the woods get a plain fill, and parks are added. */
function prepare(map: MlMap): void {
  if (map.getLayer('landcover_wood')) {
    map.setPaintProperty('landcover_wood', 'fill-pattern', undefined);
    map.setPaintProperty('landcover_wood', 'fill-opacity', 0.7);
    map.setLayerZoomRange('landcover_wood', 0, 24);
  }
  // County and state lines drawn out at sea only clutter the ocean.
  for (const l of map.getStyle().layers)
    if (l.id.startsWith('boundary') && l.type === 'line')
      map.setFilter(l.id, (l.filter ? ['all', l.filter, ['!=', ['get', 'maritime'], 1]] : ['!=', ['get', 'maritime'], 1]) as FilterSpecification);
  const water = map.getStyle().layers.find((l) => l.id === 'water');
  if (water && 'source' in water && !map.getLayer('helios-park'))
    map.addLayer({ id: 'helios-park', type: 'fill', source: water.source as string, 'source-layer': 'park', paint: { 'fill-opacity': 0.75 } }, 'water');
}

/** Apply the current colors. Call again after adding layers of our own. */
export function paintTheme(map: MlMap): void {
  const p = query.matches ? DARK : LIGHT;
  const set = (id: string, prop: string, value: string) => map.setPaintProperty(id, prop as 'fill-color', value);
  for (const l of map.getStyle().layers) {
    const { id, type } = l;
    if (type === 'background') set(id, 'background-color', p.land);
    else if (id === 'water') set(id, 'fill-color', p.water);
    else if (id === 'waterway') set(id, 'line-color', p.water);
    else if (id === 'helios-park' || id === 'landcover_wood' || id === 'landuse_park') set(id, 'fill-color', p.green);
    else if (id === 'landuse_residential') {
      set(id, 'fill-color', p.urban);
      map.setPaintProperty(id, 'fill-opacity', 1);
    } else if (id === 'building') {
      set(id, 'fill-color', p.building);
      set(id, 'fill-outline-color', p.edge);
    } else if (id === 'road_area_pier') set(id, 'fill-color', p.land);
    else if (id === 'aeroway-area') set(id, 'fill-color', p.urban);
    else if (type === 'line') {
      if (id === 'highway_motorway_casing') set(id, 'line-color', p.freewayEdge);
      else if (id.startsWith('highway_motorway')) set(id, 'line-color', p.freeway);
      else if (id === 'highway_major_casing') set(id, 'line-color', p.edge);
      else if (id.startsWith('highway_major')) set(id, 'line-color', p.major);
      else if (id === 'highway_minor' || id === 'highway_path') set(id, 'line-color', p.minor);
      else if (id === 'road_pier') set(id, 'line-color', p.land);
      else if (id.startsWith('aeroway')) set(id, 'line-color', id.endsWith('casing') ? p.edge : p.building);
      else if (id.startsWith('railway')) set(id, 'line-color', id.endsWith('dashline') ? p.land : p.rail);
      else if (id.startsWith('boundary')) set(id, 'line-color', p.border);
      else if (id === 'aoi-outline') set(id, 'line-color', p.area);
    } else if (type === 'symbol') {
      const place = id.startsWith('place_') || OWN_LABELS.includes(id);
      if (id === 'water_name') {
        set(id, 'text-color', p.sea);
        set(id, 'text-halo-color', p.seaHalo);
      } else if (place || id === 'highway_name_other' || id === 'freeway-names') {
        const soft = !place || id === 'place_other' || id === 'place_suburb' || id === 'place_state';
        set(id, 'text-color', soft ? p.textSoft : p.text);
        set(id, 'text-halo-color', p.halo);
        map.setPaintProperty(id, 'text-halo-width', 1.5);
      }
    }
  }
}

/** Color the map for the device's light or dark setting, and again when it changes. Call once the style is in. */
export function followTheme(map: MlMap): void {
  prepare(map);
  paintTheme(map);
  query.addEventListener('change', () => paintTheme(map));
}
