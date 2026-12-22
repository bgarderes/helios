/**
 * Safe URL-hash deep linking (`#view=fire&lat=34.05&lon=-118.24&z=11.0&sel=quakes:ci123`
 * or `#place=1`). Preserves privacy (never encodes addresses) and handles deferred
 * restore while WebSocket layers or `/api/places` finish loading.
 */
export type DeepLinkLayerId =
  | 'flights' | 'cameras' | 'quakes' | 'fires' | 'alerts' | 'incidents' | 'closures' | 'traffic'
  | 'buses' | 'rail' | 'trains' | 'outages' | 'internet' | 'smoke' | 'air' | 'calfire' | 'webcams'
  | 'rivers' | 'buoys' | 'wind' | 'radar' | 'evac' | 'perimeters';

export interface DeepLinkState {
  view?: string;
  lat?: number;
  lon?: number;
  z?: number;
  sel?: { layer: DeepLinkLayerId; id: string };
  place?: number;
}

interface BBox {
  south: number;
  north: number;
  west: number;
  east: number;
}

const VALID_VIEWS = new Set(['overview', 'commute', 'fire', 'storm', 'transit']);
const VALID_LAYERS = new Set<DeepLinkLayerId>([
  'flights', 'cameras', 'quakes', 'fires', 'alerts', 'incidents', 'closures', 'traffic',
  'buses', 'rail', 'trains', 'outages', 'internet', 'smoke', 'air', 'calfire', 'webcams',
  'rivers', 'buoys', 'wind', 'radar', 'evac', 'perimeters',
]);
const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;

export function parseDeepLink(hash: string, bbox?: BBox): DeepLinkState {
  const clean = hash.replace(/^#/, '');
  if (!clean || clean.length > 240) return {};
  const p = new URLSearchParams(clean);
  const out: DeepLinkState = {};

  const view = p.get('view');
  if (view && VALID_VIEWS.has(view)) out.view = view;

  const lat = Number(p.get('lat'));
  const lon = Number(p.get('lon'));
  const z = Number(p.get('z'));
  if (p.has('lat') && p.has('lon') && Number.isFinite(lat) && Number.isFinite(lon)) {
    const padLat = bbox ? 4 : 90;
    const padLon = bbox ? 5 : 180;
    const minLat = bbox ? bbox.south - padLat : -90;
    const maxLat = bbox ? bbox.north + padLat : 90;
    const minLon = bbox ? bbox.west - padLon : -180;
    const maxLon = bbox ? bbox.east + padLon : 180;
    if (lat >= minLat && lat <= maxLat && lon >= minLon && lon <= maxLon) {
      out.lat = Math.round(lat * 1000) / 1000;
      out.lon = Math.round(lon * 1000) / 1000;
    }
  }
  if (p.has('z') && Number.isFinite(z) && z >= 4 && z <= 17) out.z = Math.round(z * 10) / 10;

  const sel = p.get('sel');
  if (sel) {
    const cut = sel.indexOf(':');
    if (cut > 0) {
      const layer = sel.slice(0, cut) as DeepLinkLayerId;
      const id = sel.slice(cut + 1);
      if (VALID_LAYERS.has(layer) && SAFE_ID_RE.test(id)) out.sel = { layer, id };
    }
  }

  const placeRaw = p.get('place');
  if (placeRaw && /^\d{1,6}$/.test(placeRaw)) {
    const n = Number(placeRaw);
    if (Number.isSafeInteger(n) && n > 0) out.place = n;
  }

  return out;
}

export function formatDeepLink(state: DeepLinkState): string {
  const p = new URLSearchParams();
  if (state.view && VALID_VIEWS.has(state.view)) p.set('view', state.view);
  if (typeof state.lat === 'number' && typeof state.lon === 'number' && Number.isFinite(state.lat) && Number.isFinite(state.lon)) {
    p.set('lat', state.lat.toFixed(3));
    p.set('lon', state.lon.toFixed(3));
  }
  if (typeof state.z === 'number' && Number.isFinite(state.z)) p.set('z', state.z.toFixed(1));
  if (state.sel && VALID_LAYERS.has(state.sel.layer) && SAFE_ID_RE.test(state.sel.id)) {
    p.set('sel', `${state.sel.layer}:${state.sel.id}`);
  } else if (typeof state.place === 'number' && Number.isInteger(state.place) && state.place > 0) {
    p.set('place', String(state.place));
  }
  const s = p.toString();
  return s ? `#${s}` : '';
}

export function sanitizeHashForLogin(hash: string): string {
  return formatDeepLink(parseDeepLink(hash));
}

export class DeepLinkSync {
  private state: DeepLinkState = {};
  private timer = 0;
  private pendingPlace: number | null = null;
  private pendingSel: { layer: DeepLinkLayerId; id: string } | null = null;
  private deadline = 0;

  constructor(initial: DeepLinkState) {
    this.state = { ...initial };
    this.pendingPlace = initial.place ?? null;
    this.pendingSel = initial.sel ?? null;
    this.deadline = Date.now() + 30_000;
  }

  update(patch: Partial<DeepLinkState>, immediate = false): void {
    this.state = { ...this.state, ...patch };
    if ('sel' in patch && patch.sel) delete this.state.place;
    if ('place' in patch && patch.place) delete this.state.sel;
    if (immediate) {
      window.clearTimeout(this.timer);
      this.flush();
      return;
    }
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.flush(), 400);
  }

  clearSelection(): void {
    delete this.state.sel;
    delete this.state.place;
    this.flush();
  }

  private flush(): void {
    const next = formatDeepLink(this.state);
    if (location.hash === next) return;
    history.replaceState(null, '', next || location.pathname + location.search);
  }

  tryRestorePlaces(open: (id: number) => boolean): void {
    if (this.pendingPlace === null) return;
    if (Date.now() > this.deadline) {
      this.pendingPlace = null;
      return;
    }
    if (open(this.pendingPlace)) this.pendingPlace = null;
  }

  tryRestoreSelection(layer: DeepLinkLayerId, open: (layer: DeepLinkLayerId, id: string) => boolean): void {
    if (!this.pendingSel || this.pendingSel.layer !== layer) return;
    if (Date.now() > this.deadline) {
      this.pendingSel = null;
      return;
    }
    if (open(this.pendingSel.layer, this.pendingSel.id)) this.pendingSel = null;
  }
}
