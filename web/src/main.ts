import 'maplibre-gl/dist/maplibre-gl.css';
import '@fontsource-variable/inter/wght.css';
import './styles/base.css';
import './styles/dashboard.css';
import * as maplibregl from 'maplibre-gl';
// MapLibre 6 runs its tile parsing in a module worker shipped as a separate file.
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { makeAreaChecker, parseCcFeatures, parseLcsFeatures, type CcRecord, type LcsRecord } from '../../shared/closures-parse';
import { logoSvg } from './ui/logo';
import { applySavedTheme, cycleThemeMode, getThemeMode, THEME_LABELS, THEME_PATHS } from './ui/theme-mode';
import { DeepLinkSync, parseDeepLink, type DeepLinkState } from './ui/deeplink';
import { FloatingLegend } from './ui/legend';
import { SearchPalette } from './ui/search';
import { attachSheetSwipe } from './ui/sheet';
import { everySecond, formatPacific, formatUtc } from './ui/clock';
import { connectLink, type LinkStatus } from './ui/link';
import { LayerPanel, VIEWS, type LayerId, type LayerStatus } from './ui/layers';

applySavedTheme();
import { Drawer, detailTable } from './ui/drawer';
import { layerIcon, NowList } from './ui/now';
import { placeIcon, Places } from './ui/places';
import { PhoneAlerts } from './ui/notify';
import { camerasSection, eventRow, gaugeSection, relatedSection } from './ui/nearby';
import { collectEvents, eventsNear, fmtMiles, nearest, PLACE_RADIUS_MI, rankNow, type Baseline, type Data, type LonLat, type MapEvent, type Place } from './insights';
import { el, type DataLayer, type FC } from './layers/base';
import { QuakesLayer, QUAKE_AGE_BANDS } from './layers/quakes';
import { AlertsLayer, SEVERITY_COLORS } from './layers/alerts';
import { CamerasLayer, CAMERA_LEGEND } from './layers/cameras';
import { FlightsLayer, FLIGHT_ALT_BANDS } from './layers/flights';
import { FiresLayer, FIRE_LEGEND } from './layers/fires';
import { SmokeLayer, SMOKE_LEGEND } from './layers/smoke';
import { AirLayer, AIR_LEGEND } from './layers/air';
import { CalfireLayer, CALFIRE_LEGEND } from './layers/calfire';
import { WebcamsLayer, WEBCAM_LEGEND } from './layers/webcams';
import { RiversLayer, RIVER_LEGEND } from './layers/rivers';
import { BuoysLayer, BUOY_LEGEND } from './layers/buoys';
import { WindLayer, WIND_LEGEND } from './layers/wind';
import { RadarLayer, RADAR_LEGEND } from './layers/radar';
import { EvacLayer, EVAC_LEGEND } from './layers/evac';
import { PerimetersLayer, PERIMETER_LEGEND } from './layers/perimeters';
import { RainBar } from './ui/timeline';
import { addRouteShields } from './layers/roads';
import { followTheme, paintTheme } from './layers/theme';
import { IncidentsLayer, INCIDENT_LEGEND } from './layers/incidents';
import { ClosuresLayer, CLOSURE_LEGEND } from './layers/closures';
import { TrafficLayer, TRAFFIC_LEGEND } from './layers/traffic';
import { OutagesLayer, OUTAGE_LEGEND } from './layers/outages';
import { InternetHealth } from './ui/internet';
import { BusesLayer, BUS_LEGEND, RailLayer, RAIL_LEGEND, TrainsLayer, TRAIN_LEGEND } from './layers/transit';

interface BBox {
  south: number;
  north: number;
  west: number;
  east: number;
}
interface AppConfig {
  area: { name: string; bbox: BBox };
  /** Area outline (box clipped to California), lon/lat ring. */
  outline: [number, number][];
  /** Oversized Caltrans closure keys parsed in the browser on Workers Free. */
  rawClosures?: string[];
}

const BASEMAP_STYLE = 'https://tiles.openfreemap.org/styles/dark';
const $ = (id: string) => document.getElementById(id)!;

async function loadConfig(): Promise<AppConfig | null> {
  const res = await fetch('/api/config', { credentials: 'same-origin' });
  if (res.status === 401) {
    location.replace('/login');
    return null;
  }
  if (!res.ok) throw new Error(`config: HTTP ${res.status}`);
  return res.json();
}

function paintThemeButton() {
  const btn = $('theme-toggle');
  const mode = getThemeMode();
  btn.setAttribute('aria-label', THEME_LABELS[mode]);
  btn.title = THEME_LABELS[mode];
  btn.querySelector('path')?.setAttribute('d', THEME_PATHS[mode]);
}

function setupTopBar() {
  $('brand-logo').innerHTML = logoSvg(38);
  everySecond((d) => {
    $('clock-utc').textContent = formatUtc(d);
    $('clock-pt').textContent = formatPacific(d);
  });

  paintThemeButton();
  $('theme-toggle').addEventListener('click', () => {
    cycleThemeMode();
    paintThemeButton();
  });

  $('logout').addEventListener('click', async () => {
    await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
    location.replace('/login');
  });

  $('panel-grab').addEventListener('click', () => lowerSheet(!document.body.classList.contains('sheet-low')));
  attachSheetSwipe($('panel'), $('panel-grab'), {
    threshold: 50,
    onSwipeDown: () => lowerSheet(true),
    onSwipeUp: () => lowerSheet(false),
  });
}

/** Phone only: shrink the menu sheet to show more map, or bring it back. */
function lowerSheet(low: boolean) {
  document.body.classList.toggle('sheet-low', low);
  $('panel-grab').setAttribute('aria-expanded', String(!low));
}

const LINK_TEXT: Record<LinkStatus, [string, string]> = {
  connecting: ['Connecting', ''],
  up: ['Live', 'dot--ok'],
  stale: ['Connection delayed', 'dot--warn'],
  down: ['Offline, trying again', 'dot--bad'],
};

function createMap(bbox: BBox, outline: [number, number][], layers: DataLayer[], initialLink: DeepLinkState) {
  maplibregl.setWorkerUrl(maplibreWorkerUrl);
  // On a phone the sheet covers the lower half, so the map must be able to move further south.
  const pad = { lon: 4, lat: 3, south: window.innerWidth > 760 ? 3 : 12 };
  const hasCenter = typeof initialLink.lat === 'number' && typeof initialLink.lon === 'number';
  const map = new maplibregl.Map({
    container: 'map',
    ...(hasCenter
      ? { center: [initialLink.lon!, initialLink.lat!] as [number, number], zoom: initialLink.z ?? 10 }
      : {
          bounds: [
            [bbox.west, bbox.south],
            [bbox.east, bbox.north],
          ],
          // Leave room for the layer panel on wide screens.
          fitBoundsOptions: { padding: window.innerWidth > 760 ? { top: 30, bottom: 30, right: 30, left: 390 } : { top: 90, bottom: window.innerHeight * 0.5 + 60, left: 10, right: 10 } },
        }),
    maxBounds: [
      [bbox.west - pad.lon, bbox.south - pad.south],
      [bbox.east + pad.lon, bbox.north + pad.lat],
    ],
    minZoom: 4,
    maxZoom: 17,
    attributionControl: { compact: true },
    dragRotate: false,
    pitchWithRotate: false,
  });
  map.touchZoomRotate.disableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
  map.addControl(new maplibregl.ScaleControl({ unit: 'imperial', maxWidth: 110 }), 'bottom-left');

  // On a phone the full credit line would cover what the map moves to; it stays behind the (i) button.
  if (window.innerWidth <= 760)
    map.once('movestart', () => document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'));
  // Recolored before the first tiles show and without fades, so the style's own colors never flash.
  map.setStyle(BASEMAP_STYLE, { transformStyle: (_old, next) => ({ ...next, transition: { duration: 0, delay: 0 } }) });
  map.once('style.load', () => followTheme(map));

  map.on('load', () => {
    // Outline of the area of interest.
    map.addSource('aoi', {
      type: 'geojson',
      data: {
        type: 'Feature',
        properties: {},
        geometry: { type: 'Polygon', coordinates: [outline] },
      },
    });
    map.addLayer({
      id: 'aoi-outline',
      type: 'line',
      source: 'aoi',
      paint: { 'line-color': '#5b7f98', 'line-opacity': 0.6, 'line-width': 1, 'line-dasharray': [4, 3] },
    });
    // Route shields replace the basemap's bare freeway numbers.
    addRouteShields(map);
    // Areas (alerts) go under the roads; points go above roads and road labels,
    // under place names. Layers without an anchor (flights, quakes) go on top.
    const ids = map.getStyle().layers.map((l) => l.id);
    const anchors = {
      area: ids.find((id) => id.startsWith('aeroway') || id.startsWith('road_') || id.startsWith('highway')),
      point: ids.find((id) => id.startsWith('place_')),
    };
    for (const layer of layers) layer.attach(map, anchors);
    paintTheme(map);
    document.body.dataset.ready = 'true';
  });

  return map;
}

async function main() {
  const cfg = await loadConfig();
  if (!cfg) return;
  const { bbox } = cfg.area;

  setupTopBar();

  // Data layers, bottom to top.
  const traffic = new TrafficLayer();
  const radar = new RadarLayer();
  const rainBar = new RainBar(radar);
  const layers: DataLayer[] = [
    new AlertsLayer(),
    new SmokeLayer(),
    radar,
    new PerimetersLayer(),
    new EvacLayer(),
    traffic,
    new AirLayer(),
    new WindLayer(),
    new BuoysLayer(),
    new RiversLayer(),
    new FiresLayer(),
    new CamerasLayer(),
    new WebcamsLayer(),
    new OutagesLayer(),
    new ClosuresLayer(),
    new IncidentsLayer(),
    new BusesLayer(),
    new RailLayer(),
    new TrainsLayer(),
    new QuakesLayer(),
    new CalfireLayer(),
    new FlightsLayer(),
  ];
  const byId = new Map<LayerId, DataLayer>(layers.map((l) => [l.id, l]));

  const initialLink = parseDeepLink(location.hash, bbox);
  const deepLink = new DeepLinkSync(initialLink);
  const map = createMap(bbox, cfg.outline, layers, initialLink);
  const floatingLegend = new FloatingLegend();
  const panel = new LayerPanel($('view-bar'), $('layer-list'), (id, on) => {
    byId.get(id)?.setVisible(on);
    floatingLegend.setVisible(id, on);
  });
  const registerLegend = (id: LayerId, title: string, entries: [string, string][], shape: 'dot' | 'box', float = false) => {
    panel.setLegend(id, entries, shape);
    if (float) floatingLegend.register(id, title, entries, shape);
  };
  registerLegend('quakes', 'Earthquakes', QUAKE_AGE_BANDS, 'dot', true);
  registerLegend('flights', 'Flight altitude', FLIGHT_ALT_BANDS, 'dot', true);
  registerLegend('fires', 'Satellite heat', FIRE_LEGEND, 'dot');
  registerLegend('smoke', 'Smoke', SMOKE_LEGEND, 'box');
  registerLegend('air', 'Air quality (PM2.5)', AIR_LEGEND, 'dot', true);
  registerLegend('cameras', 'Traffic cameras', CAMERA_LEGEND, 'dot');
  registerLegend('calfire', 'CAL FIRE', CALFIRE_LEGEND, 'dot');
  registerLegend('webcams', 'Webcams', WEBCAM_LEGEND, 'dot');
  registerLegend('rivers', 'River stage', RIVER_LEGEND, 'dot', true);
  registerLegend('buoys', 'Buoys', BUOY_LEGEND, 'dot');
  registerLegend('wind', 'Wind gusts', WIND_LEGEND, 'dot', true);
  registerLegend('radar', 'Rain radar', RADAR_LEGEND, 'box', true);
  registerLegend('evac', 'Evacuations', EVAC_LEGEND, 'box', true);
  registerLegend('perimeters', 'Fire perimeters', PERIMETER_LEGEND, 'box');
  registerLegend('incidents', 'CHP incidents', INCIDENT_LEGEND, 'dot');
  registerLegend('closures', 'Closures & chains', CLOSURE_LEGEND, 'dot');
  registerLegend('traffic', 'Traffic speeds', TRAFFIC_LEGEND, 'box', true);
  registerLegend('trains', 'Trains', TRAIN_LEGEND, 'dot');
  registerLegend('rail', 'Metro rail', RAIL_LEGEND, 'dot');
  registerLegend('buses', 'Buses', BUS_LEGEND, 'dot');
  registerLegend('outages', 'Outages', OUTAGE_LEGEND, 'dot', true);
  registerLegend('alerts', 'Weather alerts', SEVERITY_COLORS.slice(0, 4), 'box', true);
  if (initialLink.view) {
    const v = VIEWS.find((x) => x.id === initialLink.view);
    if (v) panel.applyView(v.layers);
  }
  const drawer = new Drawer();
  attachSheetSwipe($('drawer'), $('drawer-grab'), {
    threshold: 72,
    onSwipeDown: () => drawer.close(),
  });
  const internet = new InternetHealth();
  const places = new Places(map);
  const syncZoom = () => panel.setZoom(map.getZoom());
  syncZoom();
  map.on('zoomend', syncZoom);
  map.on('moveend', () => {
    const c = map.getCenter();
    const matched = VIEWS.find((v) => v.layers.every((id) => panel.isOn(id)) && layers.filter((l) => l.id !== 'internet' && panel.isOn(l.id)).length === v.layers.length)?.id;
    deepLink.update({ lat: c.lat, lon: c.lng, z: map.getZoom(), ...(matched ? { view: matched } : { view: undefined }) });
  });

  // ---- insights, worked out again shortly after new data arrives
  const data: Data = {};
  let events: MapEvent[] = [];
  let baselines: Baseline[] = [];
  const nowList = new NowList((item) => {
    if (item.featureId !== null) openFeature(item.layer, item.featureId);
    else if (!panel.isOn(item.layer)) panel.turn(item.layer, true);
  });
  const refreshInsights = () => {
    const now = Date.now();
    events = collectEvents(data, now);
    nowList.set(rankNow(events, places.list, baselines, now), baselines, !data.incidents);
    places.setCounts(
      data.incidents ? new Map(places.list.map((p) => [p.id, eventsNear(events, [p.lon, p.lat]).length])) : new Map(),
      new Map(places.list.flatMap((p): [number, number][] => nearest(data, 'air', [p.lon, p.lat], 25, 1).map((a) => [p.id, Number(a.props.aqi)]))),
    );
  };
  let insightTimer = 0;
  const insightsSoon = () => {
    window.clearTimeout(insightTimer);
    insightTimer = window.setTimeout(refreshInsights, 400);
  };
  places.onChange = () => {
    insightsSoon();
    deepLink.tryRestorePlaces((id) => {
      const p = places.list.find((x) => x.id === id);
      if (!p) return false;
      openPlace(p);
      return true;
    });
  };

  // ---- clicks: topmost clickable layer wins (flights, quakes, cameras, fires, alerts)
  const clickOrder = [...layers].reverse();
  const clickableIds = () => clickOrder.flatMap((l) => l.clickable).filter((id) => map.getLayer(id));
  let selected: DataLayer | null = null;
  /** Reopens what the drawer shows now; earlier ones wait in `trail` for the Back button. */
  let current: (() => void) | null = null;
  let trail: (() => void)[] = [];
  const setTrail = (show: () => void, linked: boolean) => {
    if (!linked) trail = [];
    else if (current) trail.push(current);
    current = show;
    $('drawer-back').hidden = trail.length === 0;
  };
  $('drawer-back').addEventListener('click', () => {
    const show = trail.pop();
    if (!show) return;
    current = null; // going back is not a new step
    const rest = trail;
    show();
    trail = rest;
    $('drawer-back').hidden = trail.length === 0;
  });

  const moveTo = (at: LonLat, zoom: number) => {
    const wide = window.innerWidth > 760;
    map.easeTo({ center: at, zoom: Math.max(map.getZoom(), zoom), offset: wide ? [0, 0] : [0, -window.innerHeight / 5], duration: 700 });
  };

  /** Events get "possibly related" and "nearest cameras" under their own details. */
  const WITH_INSIGHTS: LayerId[] = ['incidents', 'closures', 'outages', 'quakes', 'calfire', 'fires', 'rivers'];
  const showFeatures = (layer: DataLayer, found: maplibregl.MapGeoJSONFeature[], linked: boolean) => {
    const id = found[0].id ?? null;
    setTrail(() => id !== null && openFeature(layer.id, id), linked);
    selected?.select(null);
    selected = layer;
    internet.open = false;
    layer.select(id);
    const { kind, title, body, dispose } = layer.describe(found);
    let content: Node = body;
    const g = found[0].geometry;
    if (WITH_INSIGHTS.includes(layer.id) && g.type === 'Point') {
      const event = events.find((e) => e.key === `${layer.id}:${id}`);
      const follow = (l: LayerId, f: string | number) => openFeature(l, f, true);
      content = el('div', {}, body, event ? relatedSection(event, events, follow) : null, camerasSection(data, g.coordinates as LonLat, follow));
    }
    if (layer.id === 'webcams' && found.some((f) => f.properties.kind === 'river') && g.type === 'Point') {
      content = el('div', {}, body, gaugeSection(data, g.coordinates as LonLat, (l, f) => openFeature(l, f, true)));
    }
    if (id !== null) deepLink.update({ sel: { layer: layer.id, id: String(id) } }, true);
    drawer.open(kind, title, content, dispose, layerIcon(layer.id));
  };

  /** Open a feature from a list: show its layer, move there, open the drawer. */
  function openFeature(layerId: LayerId, id: string | number, linked = false): void {
    const layer = byId.get(layerId);
    const f = layer?.featureById(id);
    if (!layer || !f) return; // gone since the list was made
    if (!panel.isOn(layerId)) panel.turn(layerId, true);
    if (f.geometry?.type === 'Point') moveTo(f.geometry.coordinates as LonLat, 12);
    else if (f.geometry) {
      const b = new maplibregl.LngLatBounds();
      for (const poly of f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.type === 'MultiPolygon' ? f.geometry.coordinates : [])
        for (const p of poly[0]) b.extend(p as LonLat);
      const wide = window.innerWidth > 760;
      if (!b.isEmpty()) map.fitBounds(b, { padding: wide ? { top: 60, bottom: 60, left: 400, right: 400 } : { top: 90, bottom: window.innerHeight * 0.5 + 60, left: 20, right: 20 }, maxZoom: 11 });
    }
    showFeatures(layer, [f], linked);
  }

  const openPlace = (p: Place, linked = false) => {
    setTrail(() => {
      const still = places.list.find((x) => x.id === p.id);
      if (still) openPlace(still);
    }, linked);
    selected?.select(null);
    selected = null;
    internet.open = false;
    const at: LonLat = [p.lon, p.lat];
    moveTo(at, 11);
    const follow = (l: LayerId, f: string | number) => openFeature(l, f, true);
    const near = eventsNear(events, at);
    const air = nearest(data, 'air', at, 25, 1)[0];
    const rows: [string, string][] = [];
    if (p.address) rows.push(['Address', p.address]);
    if (p.approx) rows.push(['Position', 'Approximate. Use Move to set it exactly.']);
    rows.push(['Air quality', air ? `PM2.5 AQI ${air.props.aqi} at ${air.props.name}, ${fmtMiles(air.miles)} away` : 'No monitor reporting within 25 mi']);
    const MAX = 15;
    const ac = new AbortController();
    const wxBox = el('div', { class: 'place-wx' }, el('p', { class: 'drawer__list' }, 'Loading forecast…'));
    const body = el(
      'div',
      {},
      detailTable(rows),
      el('h3', { class: 'drawer__sub' }, 'Next 12 hours'),
      wxBox,
      el('h3', { class: 'drawer__sub' }, `Within ${PLACE_RADIUS_MI} mi`),
      near.length
        ? el('ul', { class: 'events' }, ...near.slice(0, MAX).map((e) => eventRow(e, e.at || e.miles > 0 ? fmtMiles(e.miles) : 'Covers this place', follow)))
        : el('p', { class: 'drawer__list' }, 'Nothing reported nearby.'),
      near.length > MAX ? el('p', { class: 'drawer__note' }, `And ${near.length - MAX} more further out.`) : null,
      camerasSection(data, at, follow),
      el('h3', { class: 'drawer__sub' }, 'This place'),
      places.actions(p),
    );
    deepLink.update({ place: p.id }, true);
    drawer.open(
      p.kind === 'other' ? 'My place' : p.kind === 'home' ? 'My home' : 'My work',
      p.name,
      body,
      () => ac.abort(),
      placeIcon(p),
    );
    void fetch(`/api/places/${p.id}/weather`, { credentials: 'same-origin', signal: ac.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((wx: {
        summary: string;
        lowF: number | null;
        highF: number | null;
        maxGustMph: number | null;
        maxPopPct: number | null;
        hours: { time: number; tempF: number | null; rainIn: number; popPct: number | null }[];
      }) => {
        if (ac.signal.aborted) return;
        const stats = el(
          'div',
          { class: 'place-wx__stats mono' },
          el('div', {}, el('span', {}, 'Low / High'), el('b', {}, wx.lowF !== null && wx.highF !== null ? `${wx.lowF}° / ${wx.highF}°F` : '—')),
          el('div', {}, el('span', {}, 'Peak gust'), el('b', {}, wx.maxGustMph !== null ? `${wx.maxGustMph} mph` : '—')),
          el('div', {}, el('span', {}, 'Rain chance'), el('b', {}, wx.maxPopPct !== null ? `${wx.maxPopPct}%` : '—')),
        );
        const temps = wx.hours.map((h) => h.tempF).filter((t): t is number => t !== null);
        const minT = temps.length ? Math.min(...temps) - 2 : 50;
        const maxT = temps.length ? Math.max(...temps) + 2 : 70;
        const spanT = Math.max(1, maxT - minT);
        const NS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(NS, 'svg');
        svg.setAttribute('viewBox', '0 0 240 46');
        svg.setAttribute('class', 'place-wx__chart');
        svg.setAttribute('aria-hidden', 'true');
        const stepX = wx.hours.length > 1 ? 232 / (wx.hours.length - 1) : 0;
        wx.hours.forEach((h, i) => {
          if (h.rainIn > 0 || (h.popPct !== null && h.popPct >= 20)) {
            const barH = Math.max(4, Math.min(34, h.rainIn > 0 ? h.rainIn * 140 : ((h.popPct ?? 0) / 100) * 20));
            const rect = document.createElementNS(NS, 'rect');
            rect.setAttribute('x', String(4 + i * stepX - 5));
            rect.setAttribute('y', String(42 - barH));
            rect.setAttribute('width', '10');
            rect.setAttribute('height', String(barH));
            rect.setAttribute('rx', '2');
            rect.setAttribute('fill', h.rainIn > 0 ? 'var(--btn)' : 'var(--fill)');
            rect.setAttribute('opacity', h.rainIn > 0 ? '0.65' : '1');
            svg.append(rect);
          }
        });
        const pts = wx.hours
          .map((h, i) => (h.tempF === null ? null : `${(4 + i * stepX).toFixed(1)},${(38 - ((h.tempF - minT) / spanT) * 30).toFixed(1)}`))
          .filter(Boolean)
          .join(' ');
        if (pts) {
          const line = document.createElementNS(NS, 'polyline');
          line.setAttribute('points', pts);
          line.setAttribute('fill', 'none');
          line.setAttribute('stroke', 'var(--focus)');
          line.setAttribute('stroke-width', '2');
          line.setAttribute('stroke-linecap', 'round');
          line.setAttribute('stroke-linejoin', 'round');
          svg.append(line);
        }
        wxBox.replaceChildren(
          el('p', { class: 'place-wx__sum' }, wx.summary),
          stats,
          svg,
          el('p', { class: 'drawer__note' }, 'Forecast from NOAA api.weather.gov (rounded to ~1 km).'),
        );
      })
      .catch(() => {
        if (!ac.signal.aborted) wxBox.replaceChildren(el('p', { class: 'drawer__list' }, 'Forecast temporarily unavailable.'));
      });
  };
  places.onOpen = (p) => openPlace(p);
  places.onForm = (title, body) => {
    setTrail(() => {}, false);
    selected?.select(null);
    selected = null;
    drawer.open('My places', title, body);
  };
  places.onClosed = () => drawer.close();
  const phoneAlerts = new PhoneAlerts(() => places.list);
  phoneAlerts.onBrief = (title, body) => {
    setTrail(() => {}, true);
    drawer.open('Morning brief', title, body, undefined, { glyph: 'sun', color: '#b45309' });
  };
  phoneAlerts.onShow = (body) => {
    setTrail(() => void phoneAlerts.show(), false);
    selected?.select(null);
    selected = null;
    internet.open = false;
    drawer.open('My places', 'Phone alerts', body, undefined, { glyph: 'bell', color: '#c4122f' });
  };

  const showInternet = () => {
    const { kind, title, body } = internet.describe();
    drawer.open(kind, title, body, undefined, layerIcon('internet'));
    internet.open = true;
  };
  panel.setAction('internet', 'Details', () => {
    selected?.select(null);
    selected = null;
    setTrail(showInternet, false);
    showInternet();
  });
  drawer.onClose = () => {
    internet.open = false;
    selected?.select(null);
    selected = null;
    current = null;
    trail = [];
    deepLink.clearSelection();
  };
  new SearchPalette({
    data,
    getEvents: () => events,
    getPlaces: () => places.list,
    panel,
    openPlace: (p) => openPlace(p),
    openFeature: (layer, id) => openFeature(layer, id),
    applyView: (ids) => panel.applyView(ids),
  });
  map.on('click', (e) => {
    if (places.handleClick([e.lngLat.lng, e.lngLat.lat])) return;
    const pad = 4;
    const box: [maplibregl.PointLike, maplibregl.PointLike] = [
      [e.point.x - pad, e.point.y - pad],
      [e.point.x + pad, e.point.y + pad],
    ];
    const mark = map.getLayer('places-icon') && map.queryRenderedFeatures(box, { layers: ['places-icon'] })[0];
    const place = mark && places.list.find((p) => p.id === mark.properties.id);
    if (place) return openPlace(place);
    const hits = map.queryRenderedFeatures(box, { layers: clickableIds() });
    for (const layer of clickOrder) {
      const mine = hits.filter((f) => layer.clickable.includes(f.layer.id));
      if (!mine.length) continue;
      if (layer.handleClick(mine)) return;
      showFeatures(layer, mine, false);
      return;
    }
    drawer.close();
  });
  map.on('mousemove', (e) => {
    const ids = [...clickableIds(), ...(map.getLayer('places-icon') ? ['places-icon'] : [])];
    const hit = map.queryRenderedFeatures(e.point, { layers: ids }).length > 0;
    map.getCanvas().style.cursor = hit ? 'pointer' : '';
  });

  // Ages are relative to now: refresh colors every minute.
  setInterval(() => {
    byId.get('quakes')?.refresh();
    byId.get('fires')?.refresh();
    byId.get('incidents')?.refresh();
    rainBar.tick();
    refreshInsights();
  }, 60_000);

  // One line under the name: the link to the server, then the shown sources.
  let link: LinkStatus = 'connecting';
  const showStatus = () => {
    const [text, cls] = LINK_TEXT[link];
    const bad = link === 'up' ? panel.problems() : 0;
    const line = bad ? `Live, ${bad} source${bad > 1 ? 's' : ''} delayed` : text;
    if ($('link-text').textContent !== line) $('link-text').textContent = line;
    $('link-dot').className = `dot ${bad ? 'dot--warn' : cls}`;
  };
  panel.onStatus = showStatus;

  // Phone: the tab bar picks what the sheet shows.
  const tabs = [...$('tabs').querySelectorAll('button')];
  for (const t of tabs)
    t.addEventListener('click', () => {
      document.body.dataset.tab = t.dataset.tab;
      for (const x of tabs) x.setAttribute('aria-pressed', String(x === t));
      $('panel-scroll').scrollTop = 0;
      lowerSheet(false);
      drawer.close();
    });

  // Client-side parsing cache for oversized Caltrans files (e.g. LA LCS ~13 MB on Workers Free).
  const areaCheck = makeAreaChecker(bbox, cfg.outline);
  const rawClosuresCache = new Map<string, { at: number; etag: string | null; features: GeoJSON.Feature[] }>();
  let rawClosuresInFlight = false;
  let serverClosuresFc: FC | null = cfg.rawClosures?.length ? { type: 'FeatureCollection', features: [] } : null;
  let lastClosuresStatus: LayerStatus | null = null;

  const applyMergedClosures = () => {
    const base = serverClosuresFc;
    if (!base) return;
    const extra = [...rawClosuresCache.values()].flatMap((v) => v.features);
    const merged: FC = { type: 'FeatureCollection', features: [...base.features, ...extra] };
    data.closures = merged;
    byId.get('closures')?.setData(merged);
    if (lastClosuresStatus) panel.update('closures', { ...lastClosuresStatus, count: merged.features.length });
    insightsSoon();
  };

  const refreshRawClosures = (keys: string[]) => {
    if (!keys.length || rawClosuresInFlight) return;
    const now = Date.now();
    const due = keys.filter((k) => {
      const hit = rawClosuresCache.get(k);
      return !hit || now - hit.at > 10 * 60_000;
    });
    if (!due.length) return;
    rawClosuresInFlight = true;
    void (async () => {
      try {
        for (const key of due) {
          const prev = rawClosuresCache.get(key);
          const headers: Record<string, string> = {};
          if (prev?.etag) headers['If-None-Match'] = prev.etag;
          const res = await fetch(`/api/closures-raw/${encodeURIComponent(key)}`, { credentials: 'same-origin', headers }).catch(() => null);
          if (!res) continue;
          if (res.status === 304 && prev) {
            rawClosuresCache.set(key, { ...prev, at: Date.now() });
            continue;
          }
          if (!res.ok) continue;
          const json = (await res.json()) as { data?: unknown[] };
          if (!Array.isArray(json?.data)) continue;
          const d = Number(key.replace(/\D+/g, ''));
          const features = (
            key.startsWith('cc')
              ? parseCcFeatures(d, json.data as CcRecord[], areaCheck)
              : parseLcsFeatures(d, json.data as LcsRecord[], areaCheck)
          ) as GeoJSON.Feature[];
          rawClosuresCache.set(key, { at: Date.now(), etag: res.headers.get('etag'), features });
        }
        applyMergedClosures();
      } finally {
        rawClosuresInFlight = false;
      }
    })();
  };

  if (cfg.rawClosures?.length) refreshRawClosures(cfg.rawClosures);

  connectLink(
    (status) => {
      link = status;
      showStatus();
    },
    (msg) => {
      if (msg.type === 'baselines') {
        baselines = msg.list as Baseline[];
        insightsSoon();
      }
      if (msg.type !== 'layer') return;
      const id = msg.id as LayerId;
      if (id === 'closures') {
        lastClosuresStatus = msg.status as LayerStatus;
        if (msg.data) {
          serverClosuresFc = msg.data as FC;
          const rawKeys = ((msg.data as FC & { rawKeys?: string[] }).rawKeys ?? cfg.rawClosures ?? []);
          applyMergedClosures();
          refreshRawClosures(rawKeys);
          return;
        }
        panel.update(id, { ...lastClosuresStatus, ...(serverClosuresFc ? { count: data.closures?.features.length ?? serverClosuresFc.features.length } : {}) });
        return;
      }
      if (msg.data) {
        data[id] = msg.data as FC;
        insightsSoon();
      }
      const layer = byId.get(id);
      if (msg.data && layer) {
        layer.setData(msg.data as FC);
        deepLink.tryRestoreSelection(id, (l, featId) => {
          const target = byId.get(l);
          if (!target) return false;
          const hit = target.featureById(featId) ? featId : /^\d+$/.test(featId) && target.featureById(Number(featId)) ? Number(featId) : null;
          if (hit === null) return false;
          openFeature(l, hit);
          return true;
        });
        // Keep an open drawer in step with a moving target (aircraft).
        if (layer.liveDetails && selected === layer && layer.selectedId !== null) {
          const f = layer.featureById(layer.selectedId);
          if (f) {
            const { kind, title, body, dispose } = layer.describe([f]);
            drawer.open(kind, title, body, dispose, layerIcon(layer.id));
          }
        }
      }
      if (id === 'internet' && msg.data) {
        internet.setData(msg.data as FC);
        panel.setLegend('internet', internet.legend(), 'dot');
        panel.enableAction('internet');
        if (internet.open) showInternet();
      }
      panel.update(id, msg.status as LayerStatus);
      // Traffic tiles are only requested once the server confirms a key.
      if (id === 'traffic' && (msg.status as LayerStatus).state !== 'nokey') traffic.enable();
    },
  );

  // Expose for debugging in the console.
  (window as unknown as { bw: unknown }).bw = { map };
}

main().catch((err) => {
  console.error(err);
  document.body.insertAdjacentHTML('beforeend', '<p class="fatal">Failed to start. See console.</p>');
});
