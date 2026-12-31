import type { Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { readGribAndCrop, renderForecastRgba32 } from '../../../shared/grib';
import { DataLayer, el, type Description, type FC } from './base';

/** NOAA's radar colors. The server draws the forecast in the same ones. */
export const RADAR_LEGEND: [string, string][] = [
  ['Very light', '#435e9f'],
  ['Light', '#52d6a2'],
  ['Moderate', '#0b880f'],
  ['Heavy', '#ffe200'],
  ['Very heavy', '#ff0000'],
];

export interface RainFrame {
  id: string;
  time: number;
  forecast: boolean;
  run?: number;
  hour?: number;
}
type FrameState = 'waiting' | 'ready' | 'failed';

const OPACITY = 0.72;
/** The server reads this many forecast hours at a time. */
const PARALLEL = 4;

/**
 * Rain as one picture per moment, stacked and shown one at a time, so moving
 * the time bar never flickers. Pictures load only while the layer is on.
 */
export class RadarLayer extends DataLayer {
  readonly id = 'radar' as const;
  readonly layerIds: string[] = [];
  readonly clickable: string[] = [];
  protected readonly isArea = true;

  frames: RainFrame[] = [];
  private state = new Map<string, FrameState>();
  private shown: string | null = null;
  private beforeId: string | undefined;
  private corners: [[number, number], [number, number], [number, number], [number, number]] | null = null;
  private box: { west: number; south: number; east: number; north: number } | null = null;
  private clientHrrr = false;
  private blobUrls = new Map<string, string>();
  private loading = 0;
  private scratchCanvas: HTMLCanvasElement | null = null;
  private scratchCtx: CanvasRenderingContext2D | null = null;
  private scratchImg: ImageData | null = null;
  private encodeChain: Promise<unknown> = Promise.resolve();

  /** The frames, or how far they have loaded, changed. */
  onChange?: () => void;
  onVisible?: (on: boolean) => void;

  protected addToMap(_map: MlMap, beforeId: string | undefined): void {
    this.beforeId = beforeId;
  }

  attach(map: MlMap, anchors: { area: string | undefined; point: string | undefined }): void {
    super.attach(map, anchors);
    void this.load();
  }

  stateOf(id: string): FrameState {
    return this.state.get(id) ?? 'waiting';
  }

  /** The newest radar picture: "now" on the time bar. */
  get nowIndex(): number {
    return Math.max(0, this.frames.filter((f) => !f.forecast).length - 1);
  }

  setData(fc: FC): void {
    this.data = fc;
    this.frames = fc.features.map((f) => f.properties as RainFrame);
    const keep = new Set(this.frames.map((f) => f.id));
    for (const [id, s] of this.state) {
      if (keep.has(id) && s !== 'failed') continue; // failed ones get another try
      this.state.delete(id);
      const oldBlob = this.blobUrls.get(id);
      if (oldBlob) {
        URL.revokeObjectURL(oldBlob);
        this.blobUrls.delete(id);
      }
      if (this.map?.getLayer(`radar-${id}`)) {
        this.map.removeLayer(`radar-${id}`);
        this.map.removeSource(`radar-${id}`);
      }
    }
    this.onChange?.();
    void this.load();
  }

  setVisible(on: boolean): void {
    this.visible = on;
    this.paint();
    this.onVisible?.(on);
    void this.load();
  }

  show(id: string | null): void {
    this.shown = id;
    this.paint();
  }

  private paint(): void {
    if (!this.map) return;
    for (const id of this.state.keys())
      if (this.map.getLayer(`radar-${id}`)) this.map.setPaintProperty(`radar-${id}`, 'raster-opacity', this.visible && id === this.shown ? OPACITY : 0);
  }

  private async renderForecastBlob(f: RainFrame): Promise<string | null> {
    if (!this.box || f.run === undefined || f.hour === undefined) return null;
    const res = await fetch(`/api/hrrr/slice?run=${encodeURIComponent(String(f.run))}&hour=${encodeURIComponent(String(f.hour))}&field=reflectivity`, {
      credentials: 'same-origin',
    });
    if (!res.ok) return null;
    const raw = new Uint8Array(await res.arrayBuffer());
    const box = this.box;
    // Serialize decode -> shared scratch canvas -> async toBlob while keeping network fetches parallel.
    const task = this.encodeChain.then(async () => {
      const patch = readGribAndCrop(raw, box);
      const { width, height, rgba32 } = renderForecastRgba32(patch, 900, box);
      if (!this.scratchCanvas || this.scratchCanvas.width !== width || this.scratchCanvas.height !== height) {
        this.scratchCanvas = document.createElement('canvas');
        this.scratchCanvas.width = width;
        this.scratchCanvas.height = height;
        this.scratchCtx = this.scratchCanvas.getContext('2d');
        this.scratchImg = this.scratchCtx ? this.scratchCtx.createImageData(width, height) : null;
      }
      if (!this.scratchCtx || !this.scratchImg || !this.scratchCanvas) return null;
      new Uint32Array(this.scratchImg.data.buffer).set(rgba32);
      this.scratchCtx.putImageData(this.scratchImg, 0, 0);
      const canvas = this.scratchCanvas;
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      return blob ? URL.createObjectURL(blob) : null;
    });
    this.encodeChain = task.catch(() => {});
    return task;
  }

  private async load(): Promise<void> {
    if (!this.map || !this.visible || !this.frames.length) return;
    if (!this.corners) {
      const res = await fetch('/api/radar', { credentials: 'same-origin' }).catch(() => null);
      if (!res?.ok) return;
      const meta = (await res.json()) as { box: { west: number; south: number; east: number; north: number }; mode?: string };
      const b = meta.box;
      this.box = b;
      this.clientHrrr = meta.mode === 'client-hrrr';
      this.corners = [[b.west, b.north], [b.east, b.north], [b.east, b.south], [b.west, b.south]];
    }
    const now = this.nowIndex;
    const order = [...this.frames.filter((f) => f.id === this.shown), ...this.frames.slice(0, now + 1).reverse(), ...this.frames.slice(now + 1)];
    for (const f of order) {
      if (this.loading >= PARALLEL) return;
      if (this.state.has(f.id)) continue;
      this.state.set(f.id, 'waiting');
      this.loading++;

      if (this.clientHrrr && f.forecast) {
        void this.renderForecastBlob(f)
          .catch((err) => {
            console.warn('Forecast frame failed:', f.id, err);
            return null;
          })
          .then((blobUrl) => {
            this.loading--;
            if (this.state.has(f.id)) {
              if (blobUrl) {
                this.blobUrls.set(f.id, blobUrl);
                this.add(f.id, blobUrl);
              }
              this.state.set(f.id, blobUrl ? 'ready' : 'failed');
              this.onChange?.();
            } else if (blobUrl) {
              URL.revokeObjectURL(blobUrl);
            }
            void this.load();
          });
        continue;
      }

      const url = `/api/radar/${f.id}.png`;
      const img = new Image();
      const done = (ok: boolean) => {
        this.loading--;
        if (this.state.has(f.id)) {
          if (ok) this.add(f.id, url);
          this.state.set(f.id, ok ? 'ready' : 'failed');
          this.onChange?.();
        }
        void this.load();
      };
      img.onload = () => done(true);
      img.onerror = () => done(false);
      img.src = url;
    }
  }

  private add(id: string, url: string): void {
    const map = this.map!;
    const name = `radar-${id}`;
    if (map.getSource(name)) return;
    const fullUrl = url.startsWith('blob:') ? url : `${location.origin}${url}`;
    map.addSource(name, { type: 'image', url: fullUrl, coordinates: this.corners! });
    map.addLayer(
      {
        id: name,
        type: 'raster',
        source: name,
        paint: { 'raster-opacity': this.visible && id === this.shown ? OPACITY : 0, 'raster-opacity-transition': { duration: 0, delay: 0 }, 'raster-fade-duration': 0 },
      },
      this.beforeId,
    );
  }

  /** No GeoJSON behind this layer. */
  protected push(): void {}

  describe(_f: MapGeoJSONFeature[]): Description {
    return { kind: 'Rain', title: 'Rain radar', body: el('div') };
  }
}
