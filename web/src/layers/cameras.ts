import type { GeoJSONSource, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { detailTable } from '../ui/drawer';
import { DataLayer, el, type Description } from './base';

const COLOR_VIDEO = '#c7a6ff';
const COLOR_STILL = '#8a7fa6';

/** Legend entries for the panel. */
export const CAMERA_LEGEND: [string, string][] = [
  ['Still + live video', COLOR_VIDEO],
  ['Still only', COLOR_STILL],
];

/** Further out the clusters hide everything else (the menu row says "zoom in"). */
const MIN_ZOOM = 8;

/** How often an open camera's still is re-requested (Caltrans updates most every 1–2 min). */
const STILL_REFRESH_MS = 60_000;

const timeFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

interface CamProps {
  id: string;
  name: string;
  place: string | null;
  route: string | null;
  direction: string | null;
  district: number;
  video: string;
  refreshMin: number | null;
}

/** Can this browser play HLS without a helper library? (Safari, iOS, recent Chrome.) */
function nativeHls(): boolean {
  return document.createElement('video').canPlayType('application/vnd.apple.mpegurl') !== '';
}

export class CamerasLayer extends DataLayer {
  readonly id = 'cameras' as const;
  readonly layerIds = ['cameras-cluster', 'cameras-count', 'cameras-point'];
  readonly clickable = ['cameras-cluster', 'cameras-point'];

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    map.addSource(this.id, {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
      promoteId: 'id',
      cluster: true,
      clusterRadius: 42,
      clusterMaxZoom: 13,
    });
    map.addLayer(
      {
        id: 'cameras-cluster',
        type: 'circle',
        source: this.id,
        minzoom: MIN_ZOOM,
        filter: ['has', 'point_count'],
        paint: {
          'circle-color': COLOR_VIDEO,
          'circle-opacity': 0.28,
          'circle-stroke-color': COLOR_VIDEO,
          'circle-stroke-width': 1.25,
          'circle-stroke-opacity': 0.85,
          'circle-radius': ['step', ['get', 'point_count'], 11, 10, 14, 50, 18, 200, 23],
        },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: 'cameras-point',
        type: 'circle',
        source: this.id,
        minzoom: MIN_ZOOM,
        filter: ['!', ['has', 'point_count']],
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 3.5, 13, 6],
          'circle-color': ['case', ['!=', ['get', 'video'], ''], COLOR_VIDEO, COLOR_STILL],
          'circle-stroke-color': ['case', ['boolean', ['feature-state', 'selected'], false], '#ffffff', 'rgba(0,0,0,0.7)'],
          'circle-stroke-width': ['case', ['boolean', ['feature-state', 'selected'], false], 2.5, 1],
        },
      },
      beforeId,
    );
    // Counts go on top of everything so basemap labels never hide them.
    map.addLayer({
      id: 'cameras-count',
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
      paint: { 'text-color': '#ece6ff', 'text-halo-color': 'rgba(10,6,20,0.8)', 'text-halo-width': 1 },
    });
  }

  /** Clicking a cluster zooms in until it splits. */
  handleClick(features: MapGeoJSONFeature[]): boolean {
    const cluster = features.find((f) => f.layer.id === 'cameras-cluster');
    if (!cluster || !this.map) return false;
    const map = this.map;
    const src = map.getSource(this.id) as GeoJSONSource;
    const center = (cluster.geometry as GeoJSON.Point).coordinates as [number, number];
    void src
      .getClusterExpansionZoom(Number(cluster.properties.cluster_id))
      .then((zoom) => map.easeTo({ center, zoom: Math.min(zoom + 0.25, 16) }))
      .catch(() => map.easeTo({ center, zoom: map.getZoom() + 2 }));
    return true;
  }

  describe(features: MapGeoJSONFeature[]): Description {
    // Several cameras can share a spot (e.g. both directions): show the first, list the others.
    const seen = new Set<string>();
    const cams = features
      .filter((f) => f.layer.id === 'cameras-point')
      .map((f) => f.properties as unknown as CamProps)
      .filter((p) => !seen.has(p.id) && seen.add(p.id));
    const root = el('div', { class: 'cam' });
    let cleanup: (() => void) | undefined;

    const show = (p: CamProps) => {
      cleanup?.();
      const title = document.getElementById('drawer-title');
      if (title) title.textContent = p.name;
      cleanup = this.renderCamera(root, p, cams, show);
      this.select(p.id);
    };
    show(cams[0]);

    return { kind: 'Traffic camera', title: cams[0].name, body: root, dispose: () => cleanup?.() };
  }

  /** Fill `root` with one camera's view. Returns a cleanup function. */
  private renderCamera(root: HTMLElement, p: CamProps, all: CamProps[], show: (p: CamProps) => void): () => void {
    const base = `/api/cameras/${encodeURIComponent(p.id)}`;
    const img = el('img', { class: 'cam__img', alt: `Current view: ${p.name}` });
    const caption = el('p', { class: 'cam__caption mono' }, 'Loading still…');
    const frame = el('div', { class: 'cam__frame' }, img);
    let video: HTMLVideoElement | null = null;
    let disposed = false;

    // Cache-busting query: the still changes every minute or two. Nothing is kept.
    const loadStill = () => {
      img.src = `${base}/image?t=${Date.now()}`;
    };
    img.addEventListener('load', () => {
      caption.textContent =
        `Still fetched ${timeFmt.format(Date.now())} PT` +
        (p.refreshMin ? ` · camera updates about every ${p.refreshMin} min` : '');
      frame.classList.remove('cam__frame--error');
    });
    img.addEventListener('error', () => {
      if (!img.getAttribute('src')) return;
      caption.textContent = 'Still image unavailable right now. Retrying every minute.';
      frame.classList.add('cam__frame--error');
    });
    loadStill();
    const timer = window.setInterval(() => {
      if (!document.hidden && !video) loadStill();
    }, STILL_REFRESH_MS);

    const stopVideo = () => {
      if (!video) return;
      video.pause();
      video.removeAttribute('src');
      video.load(); // drops the stream connection
      video = null;
    };

    const actions = el('div', { class: 'cam__actions' });
    if (p.video) {
      const btn = el('button', { type: 'button', class: 'cam__btn' }, '▶ Live video');
      btn.addEventListener('click', async () => {
        if (video) {
          stopVideo();
          frame.replaceChildren(img);
          btn.textContent = '▶ Live video';
          loadStill();
          return;
        }
        if (!nativeHls()) {
          caption.textContent =
            'This browser cannot play the live stream directly (HLS). Safari, and recent Chrome and Edge, can.';
          return;
        }
        const src = `${base}/video/${encodeURIComponent(p.video)}`;
        // Many listed streams are offline; check the playlist first so a dead one fails fast.
        btn.disabled = true;
        caption.textContent = 'Connecting to live video…';
        const ok = await fetch(src, { cache: 'no-store' })
          .then((r) => r.ok)
          .catch(() => false);
        btn.disabled = false;
        if (disposed) return;
        if (!ok) {
          caption.textContent = 'Live stream is offline right now (Caltrans). The still keeps updating.';
          return;
        }
        const v = el('video', { class: 'cam__video', controls: '', autoplay: '', playsinline: '' });
        v.muted = true;
        const fail = () => {
          if (video !== v) return;
          stopVideo();
          frame.replaceChildren(img);
          btn.textContent = '▶ Live video';
          caption.textContent = 'Live stream did not start. The still keeps updating.';
          loadStill();
        };
        v.addEventListener('error', fail);
        const startTimer = window.setTimeout(() => {
          if (video === v && v.readyState < 2) fail();
        }, 20_000);
        v.addEventListener('loadeddata', () => window.clearTimeout(startTimer), { once: true });
        v.src = src;
        video = v;
        frame.replaceChildren(v);
        btn.textContent = '■ Back to still';
        caption.textContent = 'Live video from Caltrans, a few seconds behind. Not recorded.';
      });
      actions.append(btn);
    }

    const rows: [string, string][] = [];
    if (p.route) rows.push(['Route', p.route]);
    if (p.direction) rows.push(['Facing', p.direction]);
    if (p.place) rows.push(['Near', p.place]);
    rows.push(['Caltrans district', String(p.district)]);
    rows.push(['Live video', p.video ? 'Available' : 'Not offered for this camera']);
    const parts: Node[] = [frame, caption, actions, detailTable(rows)];

    const others = all.filter((o) => o.id !== p.id);
    if (others.length) {
      const list = el('ul', { class: 'drawer__list' });
      for (const o of others) {
        const b = el('button', { type: 'button', class: 'linklike' }, o.name);
        b.addEventListener('click', () => show(o));
        list.append(el('li', {}, b));
      }
      parts.push(el('h3', { class: 'drawer__sub' }, 'Also at this spot'), list);
    }
    parts.push(el('p', { class: 'drawer__note' }, 'Images and video by Caltrans. Shown live, never recorded.'));
    root.replaceChildren(...parts);

    return () => {
      disposed = true;
      window.clearInterval(timer);
      stopVideo();
      img.removeAttribute('src');
    };
  }
}
