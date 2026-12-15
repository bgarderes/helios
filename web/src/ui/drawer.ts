/** Right-hand details drawer (bottom sheet on phones). */
export class Drawer {
  private el: HTMLElement;
  private kind: HTMLElement;
  private title: HTMLElement;
  private body: HTMLElement;
  onClose?: () => void;
  /** Cleanup for the current content (timers, video), run when it is replaced or closed. */
  private dispose: (() => void) | undefined;

  constructor() {
    this.el = document.getElementById('drawer')!;
    this.kind = document.getElementById('drawer-kind')!;
    this.title = document.getElementById('drawer-title')!;
    this.body = document.getElementById('drawer-body')!;
    document.getElementById('drawer-close')!.addEventListener('click', () => this.close());
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !this.el.hidden) this.close();
    });
  }

  /** `body` is a DOM node so callers never build HTML from source data. */
  open(kind: string, title: string, body: Node, dispose?: () => void): void {
    this.runDispose();
    this.dispose = dispose;
    this.kind.textContent = kind;
    this.title.textContent = title;
    this.body.replaceChildren(body);
    this.el.hidden = false;
  }

  close(): void {
    this.el.hidden = true;
    this.runDispose();
    this.body.replaceChildren();
    this.onClose?.();
  }

  private runDispose() {
    const d = this.dispose;
    this.dispose = undefined;
    d?.();
  }
}

/** Small helper for key/value detail tables. */
export function detailTable(rows: [string, string][]): HTMLElement {
  const dl = document.createElement('dl');
  dl.className = 'kv';
  for (const [k, v] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    dl.append(dt, dd);
  }
  return dl;
}
