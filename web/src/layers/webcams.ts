import type { CircleLayerSpecification, ExpressionSpecification, GeoJSONSource, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { detailTable } from '../ui/drawer';
import { DataLayer, el, extLink, fmtAgo, fmtPacific, type Description } from './base';

const KINDS: Record<string, [string, string]> = {
  mountain: ['Mountaintop', '#3fd6c0'],
  ocean: ['Ocean buoy', '#4da3ff'],
  river: ['River', '#c3e84f'],
  beach: ['Beach & harbor (key)', '#ffd98a'],
  airport: ['Airport (key)', '#ff9d6b'],
  other: ['Other (key)', '#b9c4cc'],
};
const COLOR = KINDS.mountain[1];
/** River cameras are few, so they get their own source and never vanish into a cluster. */
const RIVER_SOURCE = 'webcams-rivers';
const isRiver = (f: GeoJSON.Feature) => f.properties?.kind === 'river';
/** As for the traffic cameras: drawn from this zoom on. */
const MIN_ZOOM = 8;
export const WEBCAM_LEGEND: [string, string][] = Object.values(KINDS);

const kindColor = ['match', ['get', 'kind'], ...Object.entries(KINDS).flatMap(([k, [, c]]) => [k, c]), KINDS.other[1]] as unknown as ExpressionSpecification;

interface Cam {
  id: string;
  name: string;
  link: string | null;
}
interface Network {
  refreshMs: number;
  updates: string;
  credit: () => HTMLElement;
}

const credit = (...parts: (Node | string | null)[]) => el('p', { class: 'drawer__note' }, ...parts);
const NETWORKS: Record<string, Network> = {
  alertca: {
    refreshMs: 30_000,
    updates: 'new picture every few seconds, refreshed here every 30 s',
    credit: () =>
      credit(
        extLink('https://cameras.alertcalifornia.org/', 'ALERTCalifornia | UC San Diego'),
        ', shown unaltered under ',
        extLink('https://creativecommons.org/licenses/by-nc-nd/4.0/', 'CC BY-NC-ND 4.0'),
        '. Fire agencies can turn and zoom these cameras at any time. Shown live, never recorded.',
      ),
  },
  ndbc: {
    refreshMs: 15 * 60_000,
    updates: 'one panorama an hour, daylight only',
    credit: () => credit('Picture by NOAA National Data Buoy Center. It joins six views around the buoy: scroll sideways to look around.'),
  },
  usgs: {
    refreshMs: 10 * 60_000,
    updates: 'new picture every 15 to 60 min',
    credit: () => credit('Picture by the U.S. Geological Survey. The camera watches the water beside a river gauge.'),
  },
  windy: {
    refreshMs: 10 * 60_000,
    updates: 'updates every few minutes to hours, depending on the owner',
    credit: () => credit('Webcams provided by ', extLink('https://www.windy.com/', 'windy.com'), ' — ', extLink('https://www.windy.com/webcams/add', 'add a webcam')),
  },
};

export class WebcamsLayer extends DataLayer {
  readonly id = 'webcams' as const;
  readonly layerIds = ['webcams-cluster', 'webcams-count', 'webcams-river', 'webcams-point'];
  readonly clickable = ['webcams-cluster', 'webcams-river', 'webcams-point'];

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    map.addSource(this.id, {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
      promoteId: 'id',
      cluster: true,
      clusterRadius: 34,
      clusterMaxZoom: 11,
    });
    map.addLayer(
      {
        id: 'webcams-cluster',
        type: 'circle',
        source: this.id,
        minzoom: MIN_ZOOM,
        filter: ['has', 'point_count'],
        paint: {
          'circle-color': COLOR,
          'circle-opacity': 0.22,
          'circle-stroke-color': COLOR,
          'circle-stroke-width': 1.25,
          'circle-stroke-opacity': 0.85,
          'circle-radius': ['step', ['get', 'point_count'], 10, 10, 13, 50, 17],
        },
      },
      beforeId,
    );
    map.addSource(RIVER_SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    const point = (id: string, source: string): CircleLayerSpecification => ({
      id,
      type: 'circle',
      source,
      minzoom: MIN_ZOOM,
      ...(source === this.id ? { filter: ['!', ['has', 'point_count']] } : {}),
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 7, 4, 13, 7],
        'circle-color': kindColor,
        'circle-stroke-color': ['case', ['boolean', ['feature-state', 'selected'], false], '#ffffff', 'rgba(0,0,0,0.75)'],
        'circle-stroke-width': ['case', ['boolean', ['feature-state', 'selected'], false], 2.5, 1.25],
      },
    });
    map.addLayer(point('webcams-point', this.id), beforeId);
    map.addLayer(point('webcams-river', RIVER_SOURCE), beforeId);
    map.addLayer({
      id: 'webcams-count',
      type: 'symbol',
      source: this.id,
      minzoom: MIN_ZOOM,
      filter: ['has', 'point_count'],
      layout: {
        'text-field': ['get', 'point_count_abbreviated'],
        'text-font': ['Noto Sans Regular'],
        'text-size': 11,
        'text-allow-overlap': true,
      },
      paint: { 'text-color': '#dffaf5', 'text-halo-color': 'rgba(4,16,14,0.8)', 'text-halo-width': 1 },
    });
  }

  protected push(): void {
    const set = (source: string, features: GeoJSON.Feature[]) => (this.map?.getSource(source) as GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features });
    set(this.id, this.data.features.filter((f) => !isRiver(f)));
    set(RIVER_SOURCE, this.data.features.filter(isRiver));
  }

  select(id: string | number | null): void {
    const before = this.selectedId;
    super.select(id);
    if (before !== null) this.map?.setFeatureState({ source: RIVER_SOURCE, id: before }, { selected: false });
    if (id !== null) this.map?.setFeatureState({ source: RIVER_SOURCE, id }, { selected: true });
  }

  /** Clicking a cluster zooms in until it splits. */
  handleClick(features: MapGeoJSONFeature[]): boolean {
    const point = features.some((f) => f.layer.id !== 'webcams-cluster');
    const cluster = features.find((f) => f.layer.id === 'webcams-cluster');
    if (point || !cluster || !this.map) return false;
    const map = this.map;
    const center = (cluster.geometry as GeoJSON.Point).coordinates as [number, number];
    void (map.getSource(this.id) as GeoJSONSource)
      .getClusterExpansionZoom(Number(cluster.properties.cluster_id))
      .then((zoom) => map.easeTo({ center, zoom: zoom + 0.25 }))
      .catch(() => map.easeTo({ center, zoom: map.getZoom() + 2 }));
    return true;
  }

  describe(features: MapGeoJSONFeature[]): Description {
    const p = features.find((f) => f.layer.id !== 'webcams-cluster')!.properties as Record<string, unknown>;
    // MapLibre hands nested properties back as JSON text.
    const cams = (typeof p.cams === 'string' ? JSON.parse(p.cams) : p.cams) as Cam[];
    const net = NETWORKS[String(p.network)];
    const root = el('div', { class: 'cam' });
    let stop: (() => void) | undefined;

    const show = (cam: Cam) => {
      stop?.();
      const title = document.getElementById('drawer-title');
      if (title) title.textContent = cam.name;
      stop = this.renderCam(root, p, cam, cams, net, show);
    };
    show(cams[0]);
    return { kind: `Webcam · ${(KINDS[String(p.kind)] ?? KINDS.other)[0].replace(' (key)', '')}`, title: cams[0].name, body: root, dispose: () => stop?.() };
  }

  private renderCam(root: HTMLElement, p: Record<string, unknown>, cam: Cam, all: Cam[], net: Network, show: (c: Cam) => void): () => void {
    const img = el('img', { class: 'webcam__img', alt: `Current view: ${cam.name}` });
    const caption = el('p', { class: 'cam__caption mono' }, 'Loading picture…');
    const frame = el('div', { class: `webcam webcam--${p.network}`, ...(p.network === 'ndbc' ? { tabindex: '0' } : {}) });
    // Windy asks for every picture to link back to its page.
    const link = cam.link ? extLink(cam.link, '') : null;
    if (p.network === 'windy' && link) {
      link.append(img);
      frame.append(link);
    } else frame.append(img);

    const ctl = new AbortController();
    let blobUrl = '';
    let timer = 0;
    // Fetched rather than set as img.src, to read when the picture was taken.
    const load = async () => {
      let ok = false;
      try {
        const res = await fetch(`/api/webcams/${encodeURIComponent(cam.id)}/image`, { cache: 'no-store', signal: ctl.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const url = URL.createObjectURL(await res.blob());
        if (ctl.signal.aborted) return URL.revokeObjectURL(url);
        img.src = url;
        URL.revokeObjectURL(blobUrl);
        blobUrl = url;
        const time = Number(res.headers.get('X-Picture-Time'));
        caption.textContent = `${time ? `Taken ${fmtPacific(time)} (${fmtAgo(time)})` : 'Time not given'} · ${net.updates}`;
        ok = true;
      } catch {
        if (ctl.signal.aborted) return;
        caption.textContent = 'Picture unavailable right now. Trying again shortly.';
      }
      frame.classList.toggle('webcam--error', !ok);
      timer = window.setTimeout(tick, ok ? net.refreshMs : Math.min(net.refreshMs, 60_000));
    };
    const tick = () => {
      if (document.hidden) timer = window.setTimeout(tick, 5000);
      else void load();
    };
    void load();

    const rows: [string, string][] = [];
    if (p.place) rows.push(['Where', String(p.place)]);
    if (p.elevationFt) rows.push(['Elevation', `${Number(p.elevationFt).toLocaleString('en-US')} ft`]);
    const parts: Node[] = [frame, caption];
    if (all.length > 1) {
      const pick = el('div', { class: 'webcam__pick' });
      for (const c of all) {
        const b = el('button', { type: 'button', class: 'cam__btn', 'aria-pressed': String(c === cam) }, c.name);
        b.addEventListener('click', () => show(c));
        pick.append(b);
      }
      parts.push(pick);
    }
    if (rows.length) parts.push(detailTable(rows));
    if (cam.link) {
      const page = extLink(cam.link, p.network === 'ndbc' ? 'Wind, waves and water temperature ↗' : 'Camera page ↗');
      if (page) parts.push(el('p', { class: 'drawer__links' }, page));
    }
    parts.push(net.credit());
    root.replaceChildren(...parts);

    return () => {
      ctl.abort();
      window.clearTimeout(timer);
      img.removeAttribute('src');
      URL.revokeObjectURL(blobUrl);
    };
  }
}
