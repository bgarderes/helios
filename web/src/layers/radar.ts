import type { Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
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
  private loading = 0;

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

  private async load(): Promise<void> {
    if (!this.map || !this.visible || !this.frames.length) return;
    if (!this.corners) {
      const res = await fetch('/api/radar', { credentials: 'same-origin' }).catch(() => null);
      if (!res?.ok) return;
      const { box: b } = (await res.json()) as { box: { west: number; south: number; east: number; north: number } };
      this.corners = [[b.west, b.north], [b.east, b.north], [b.east, b.south], [b.west, b.south]];
    }
    // The shown one first, then the past hour (quick), then forward in time.
    const now = this.nowIndex;
    const order = [...this.frames.filter((f) => f.id === this.shown), ...this.frames.slice(0, now + 1).reverse(), ...this.frames.slice(now + 1)];
    for (const f of order) {
      if (this.loading >= PARALLEL) return;
      if (this.state.has(f.id)) continue;
      this.state.set(f.id, 'waiting');
      this.loading++;
      const url = `/api/radar/${f.id}.png`;
      const img = new Image();
      const done = (ok: boolean) => {
        this.loading--;
        // Dropped from the list while it loaded: forget it.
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
    map.addSource(name, { type: 'image', url: `${location.origin}${url}`, coordinates: this.corners! });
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
