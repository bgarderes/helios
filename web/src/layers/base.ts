import type { GeoJSONSource, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import type { LayerId } from '../ui/layers';

export interface FC {
  type: 'FeatureCollection';
  features: GeoJSON.Feature[];
}

export interface Description {
  kind: string;
  title: string;
  body: Node;
  /** Cleanup when the drawer content goes away (timers, video). */
  dispose?: () => void;
}

/**
 * A map layer fed by one server source. Data can arrive before the map has
 * loaded; it is kept and applied on attach().
 */
export abstract class DataLayer {
  abstract readonly id: LayerId;
  /** MapLibre layer ids belonging to this data layer (for visibility and clicks). */
  abstract readonly layerIds: string[];
  /** Layer ids that respond to clicks. */
  abstract readonly clickable: string[];

  protected map: MlMap | null = null;
  protected data: FC = { type: 'FeatureCollection', features: [] };
  protected visible = true;
  private selected: string | number | null = null;

  /**
   * Area layers (polygons) are drawn under the roads so streets stay visible
   * through them; point layers are drawn above roads and road labels.
   */
  protected readonly isArea: boolean = false;

  /** Add sources and layers. `beforeId` is where they go in the basemap stack. */
  protected abstract addToMap(map: MlMap, beforeId: string | undefined): void;

  /** Build the drawer content for the clicked features of this layer. */
  abstract describe(features: MapGeoJSONFeature[]): Description;

  /**
   * Optional click handling before describe(), e.g. zooming into a cluster.
   * Return true when the click was handled and no drawer should open.
   */
  handleClick(_features: MapGeoJSONFeature[]): boolean {
    return false;
  }

  /** When true, an open drawer is rebuilt from fresh data on every update. */
  readonly liveDetails: boolean = false;

  /** The current feature with this id, shaped like a clicked feature. Points come last in `clickable`, after clusters. */
  featureById(id: string | number): MapGeoJSONFeature | null {
    const f = this.prepare(this.data).features.find((x) => x.id === id || x.properties?.id === id);
    if (!f) return null;
    return { ...f, id, layer: { id: this.clickable[this.clickable.length - 1] } } as unknown as MapGeoJSONFeature;
  }

  get isVisible(): boolean {
    return this.visible;
  }

  get selectedId(): string | number | null {
    return this.selected;
  }

  /** Hook to derive display-only properties before data reaches the map. */
  protected prepare(fc: FC): FC {
    return fc;
  }

  attach(map: MlMap, anchors: { area: string | undefined; point: string | undefined }): void {
    this.map = map;
    this.addToMap(map, this.isArea ? anchors.area : anchors.point);
    this.push();
    this.applyVisibility();
  }

  setData(fc: FC): void {
    this.data = fc;
    this.push();
  }

  /** Re-run prepare() on the current data (e.g. to refresh ages). */
  refresh(): void {
    this.push();
  }

  setVisible(on: boolean): void {
    this.visible = on;
    this.applyVisibility();
  }

  select(id: string | number | null): void {
    if (!this.map) return;
    if (this.selected !== null) this.map.setFeatureState({ source: this.id, id: this.selected }, { selected: false });
    this.selected = id;
    if (id !== null) this.map.setFeatureState({ source: this.id, id }, { selected: true });
  }

  protected push(): void {
    const src = this.map?.getSource(this.id) as GeoJSONSource | undefined;
    src?.setData(this.prepare(this.data));
  }

  private applyVisibility() {
    if (!this.map) return;
    for (const l of this.layerIds) if (this.map.getLayer(l)) this.map.setLayoutProperty(l, 'visibility', this.visible ? 'visible' : 'none');
  }
}

// ---------------------------------------------------------------- formatting helpers

const ptFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZoneName: 'short',
});

export function fmtPacific(t: number | string | null | undefined): string {
  if (t === null || t === undefined) return '—';
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? '—' : ptFmt.format(d);
}

export function fmtAgo(t: number): string {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 90) return `${Math.round(s)} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172_800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} d ago`;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: (Node | string | null)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  for (const c of children) if (c !== null) e.append(c);
  return e;
}

/** External link that leaks nothing back to this page. */
export function extLink(href: string, text: string): HTMLAnchorElement | null {
  try {
    const u = new URL(href);
    if (u.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return el('a', { href, target: '_blank', rel: 'noopener noreferrer', class: 'ext' }, text);
}
