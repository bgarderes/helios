import type { Map as MlMap, MapGeoJSONFeature, RasterTileSource } from 'maplibre-gl';
import { DataLayer, el, type Description } from './base';

/** TomTom's dark flow style, as a legend (relative speed vs free flow). */
export const TRAFFIC_LEGEND: [string, string][] = [
  ['Free flow', '#1f8a55'],
  ['Slow', '#d99a0b'],
  ['Heavy', '#e2391c'],
  ['Stopped', '#8a0d0d'],
];

/** Matches the server (512 px tiles: a quarter of the requests). */
const TILE_SIZE = 512;
/** Tiles are re-requested this often while the layer is shown. The server caches for 2 min. */
const REFRESH_MS = 5 * 60_000;

/**
 * Live traffic speeds as raster tiles from this server's /api/traffic proxy.
 * The WebSocket only brings its status (key present, daily budget), no data.
 */
export class TrafficLayer extends DataLayer {
  readonly id = 'traffic' as const;
  readonly layerIds = ['traffic-flow'];
  readonly clickable: string[] = [];
  private timer: number | undefined;
  private enabled = false;

  private tileUrl() {
    // The bucket changes every refresh, so the browser asks again instead of reusing its copy.
    return `${location.origin}/api/traffic/{z}/{x}/{y}.png?t=${Math.floor(Date.now() / REFRESH_MS)}`;
  }

  protected addToMap(map: MlMap, beforeId: string | undefined): void {
    // Added only once the server reports a key (see setStatusOk), so no tile is requested without one.
    this.beforeId = beforeId;
  }

  private beforeId: string | undefined;
  /** The server reported a key before the map had loaded: add the layer on attach. */
  private wanted = false;

  attach(map: MlMap, anchors: { area: string | undefined; point: string | undefined }): void {
    super.attach(map, anchors);
    if (this.wanted) this.enable();
  }

  /** Called when the server reports the source is usable. */
  enable(): void {
    this.wanted = true;
    if (this.enabled || !this.map) return;
    this.enabled = true;
    this.map.addSource(this.id, {
      type: 'raster',
      tiles: [this.tileUrl()],
      tileSize: TILE_SIZE,
      minzoom: 6,
      maxzoom: 16,
      attribution: 'Traffic © TomTom',
    });
    this.map.addLayer(
      {
        id: 'traffic-flow',
        type: 'raster',
        source: this.id,
        minzoom: 6,
        paint: { 'raster-opacity': 0.85, 'raster-fade-duration': 0 },
        layout: { visibility: this.visible ? 'visible' : 'none' },
      },
      // Under the road labels and route shields, so they stay readable on top of the colors.
      this.map.getLayer('highway_name_other') ? 'highway_name_other' : this.beforeId,
    );
    this.timer = window.setInterval(() => {
      if (document.hidden || !this.visible) return;
      (this.map?.getSource(this.id) as RasterTileSource | undefined)?.setTiles([this.tileUrl()]);
    }, REFRESH_MS);
  }

  setVisible(on: boolean): void {
    super.setVisible(on);
    // Coming back after a while: fetch current speeds straight away.
    if (on) (this.map?.getSource(this.id) as RasterTileSource | undefined)?.setTiles([this.tileUrl()]);
  }

  /** No GeoJSON behind this layer. */
  protected push(): void {}

  describe(_f: MapGeoJSONFeature[]): Description {
    return { kind: 'Traffic', title: 'Traffic speeds', body: el('div') };
  }
}
