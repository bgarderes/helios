import type { Place } from '../insights';
import { el, fmtPacific } from '../layers/base';

interface Settings {
  enabled: boolean;
  kinds: Record<string, boolean>;
  mutedPlaces: number[];
  quiet: { on: boolean; from: number; to: number };
  brief: { on: boolean; time: string };
}
interface State {
  /** What still has to be set up, or null. */
  problem: string | null;
  encrypted: boolean;
  lastError: string | null;
  settings: Settings;
  kinds: { id: string; label: string; rule: string }[];
  recent: { at: number; title: string; text: string; urgent: boolean; test: boolean }[];
}

const hourName = (h: number) => `${h % 12 || 12} ${h < 12 ? 'am' : 'pm'}`;

/** Phone alerts: the line under My places, and their settings in the drawer. */
export class PhoneAlerts {
  private state: State | null = null;
  private button = document.getElementById('notify-open') as HTMLButtonElement;
  private places: () => Place[];
  /** The drawer's content while it shows the settings. */
  private box: HTMLElement | null = null;
  private message = '';
  private saving: Promise<void> = Promise.resolve();

  onShow?: (body: Node) => void;
  onBrief?: (title: string, body: Node) => void;

  constructor(places: () => Place[]) {
    this.places = places;
    this.button.addEventListener('click', () => void this.show());
    document.getElementById('notify-bell')!.addEventListener('click', () => void this.show());
    void this.load();
  }

  async show(): Promise<void> {
    this.message = '';
    await this.load();
    this.box = el('div', {});
    this.render();
    this.onShow?.(this.box);
  }

  private load = () => this.call('GET');

  private async call(method: string, path = '', body?: unknown): Promise<boolean> {
    try {
      const res = await fetch(`/api/notify${path}`, {
        method,
        credentials: 'same-origin',
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      const json = (await res.json().catch(() => ({}))) as State & { error?: string };
      // Later changes may still be on their way: keep what is on screen.
      if (res.ok) this.state = method === 'GET' || !this.state ? json : { ...json, settings: this.state.settings };
      else this.message = (path === '/test' || path === '/brief') && json.error ? json.error : 'Could not save. Try again.';
      return res.ok;
    } catch {
      this.message = 'Could not reach the server. Try again.';
      return false;
    } finally {
      this.summary();
    }
  }

  private summary(): void {
    const s = this.state;
    this.button.textContent = !s ? 'Phone alerts' : s.problem ? 'Phone alerts: not set up' : !s.settings.enabled ? 'Phone alerts: off' : s.lastError ? 'Phone alerts: not sending' : 'Phone alerts: on';
  }

  private async save(change: Partial<Settings>): Promise<void> {
    if (!this.state) return;
    this.message = '';
    // Applied here first and sent in order, so a quick second change builds on this one.
    const settings = (this.state.settings = { ...this.state.settings, ...change });
    this.render();
    this.saving = this.saving.then(async () => {
      if (!(await this.call('PUT', '', settings))) await this.load();
    });
    const mine = this.saving;
    await mine;
    if (mine === this.saving) this.render();
  }

  private check(id: string, label: string, note: string, on: boolean, change: (on: boolean) => void): HTMLElement {
    const box = el('input', { type: 'checkbox', role: 'switch', class: 'switch', id: `notify-${id}` });
    box.checked = on;
    box.addEventListener('change', () => change(box.checked));
    return el('label', { class: 'notify__row' }, el('span', {}, el('b', {}, label), note ? el('span', {}, note) : null), box);
  }

  private hours(label: string, value: number, change: (h: number) => void): HTMLElement {
    const select = el('select', { class: 'field__input', id: `notify-${label.toLowerCase()}` }, ...Array.from({ length: 24 }, (_, h) => el('option', { value: String(h) }, hourName(h))));
    select.value = String(value);
    select.addEventListener('change', () => change(Number(select.value)));
    return el('label', { class: 'field' }, label, select);
  }

  private briefTime(value: string): HTMLElement {
    const input = el('input', { type: 'time', class: 'field__input', id: 'notify-brief-time', required: '' });
    input.value = value;
    input.addEventListener('change', () => {
      if (input.value) void this.save({ brief: { on: true, time: input.value.slice(0, 5) } });
    });
    return el('label', { class: 'field' }, 'At (Pacific time)', input);
  }

  private test(label: string, urgent: boolean): HTMLElement {
    const b = el('button', { type: 'button', class: 'btn' }, label);
    b.disabled = this.state?.problem !== null;
    b.addEventListener('click', async () => {
      b.disabled = true;
      this.message = '';
      if (await this.call('POST', '/test', { urgent })) this.message = 'Sent. It should reach your phone within seconds.';
      this.render();
    });
    return b;
  }

  /** Reading the forecast takes some seconds the first time. */
  private briefButton(label: string, needsPhone: boolean, run: () => Promise<void>): HTMLElement {
    const b = el('button', { type: 'button', class: 'btn' }, label);
    b.disabled = this.working || (needsPhone && this.state?.problem !== null);
    b.addEventListener('click', async () => {
      this.working = true;
      this.message = '';
      this.briefNote = 'Reading the forecast, up to a minute the first time…';
      this.render();
      this.briefNote = '';
      await run();
      this.working = false;
      this.render();
    });
    return b;
  }
  private working = false;
  private briefNote = '';

  private preview = async (): Promise<void> => {
    try {
      const res = await fetch('/api/notify/brief', { credentials: 'same-origin' });
      const json = (await res.json().catch(() => ({}))) as { title?: string; text?: string; error?: string };
      if (res.ok && json.title) {
        // Closed or moved on while it was being made: do not pop up over something else.
        if (this.box?.isConnected) this.onBrief?.(json.title, el('p', { class: 'brief' }, json.text ?? ''));
      } else this.briefNote = json.error ?? 'Could not make the brief. Try again.';
    } catch {
      this.briefNote = 'Could not reach the server. Try again.';
    }
  };

  private sendBrief = async (): Promise<void> => {
    const ok = await this.call('POST', '/brief');
    this.briefNote = ok ? 'Sent. It should reach your phone within seconds.' : this.message;
    this.message = '';
  };

  private render(): void {
    if (!this.box) return;
    const s = this.state;
    if (!s) return this.box.replaceChildren(el('p', { class: 'field__error' }, this.message || 'Could not load the alert settings.'));
    const { settings } = s;
    const focused = document.activeElement?.id;
    const places = this.places();
    const part = (title: string, ...rows: (Node | null)[]) => [el('h3', { class: 'drawer__sub' }, title), ...rows.filter((r) => r !== null)];
    this.box.replaceChildren(
      s.problem ? el('p', { class: 'notify__problem' }, s.problem) : '',
      this.check('enabled', 'Send messages to my phone', 'Alerts and the morning brief. Keeps running in the background while the server is online.', settings.enabled, (enabled) => void this.save({ enabled })),
      el('p', { class: 'field__error', role: 'alert' }, s.lastError && !s.problem ? `Last message failed: ${s.lastError}. It will be tried again.` : ''),
      el('div', { class: 'cam__actions place__actions' }, this.test('Send test', false), this.test('Send urgent test', true)),
      el('p', { class: 'drawer__note', role: 'status' }, this.message),
      ...part(
        'Morning brief',
        this.check('brief', 'Send a brief every morning', 'Weather, air, roads and trouble near your places. Comes even in quiet hours.', settings.brief.on, (on) => void this.save({ brief: { ...settings.brief, on } })),
        settings.brief.on ? el('div', { class: 'notify__hours' }, this.briefTime(settings.brief.time)) : null,
        el('div', { class: 'cam__actions place__actions' }, this.briefButton('Preview', false, this.preview), this.briefButton('Send it now', true, this.sendBrief)),
        el('p', { class: 'drawer__note', role: 'status' }, this.briefNote),
      ),
      ...part('Alert me about', ...s.kinds.map((k) => this.check(k.id, k.label, k.rule, settings.kinds[k.id], (on) => void this.save({ kinds: { ...settings.kinds, [k.id]: on } })))),
      ...part(
        'Near',
        ...places.map((p) =>
          this.check(`place-${p.id}`, p.name, '', !settings.mutedPlaces.includes(p.id), (on) =>
            void this.save({ mutedPlaces: on ? settings.mutedPlaces.filter((x) => x !== p.id) : [...settings.mutedPlaces, p.id] }),
          ),
        ),
        places.length ? null : el('p', { class: 'now__empty' }, 'Add a place first: alerts are only about your places.'),
      ),
      ...part(
        'Quiet hours',
        this.check('quiet', 'Only urgent alerts', 'The rest wait and arrive together afterwards.', settings.quiet.on, (on) => void this.save({ quiet: { ...settings.quiet, on } })),
        settings.quiet.on
          ? el('div', { class: 'notify__hours' }, this.hours('From', settings.quiet.from, (from) => void this.save({ quiet: { ...settings.quiet, from } })), this.hours('To', settings.quiet.to, (to) => void this.save({ quiet: { ...settings.quiet, to } })))
          : null,
      ),
      ...part(
        'Sent recently',
        s.recent.length
          ? el('ul', { class: 'notify__log' }, ...s.recent.map((r) => el('li', {}, el('b', {}, r.title), el('span', {}, `${fmtPacific(r.at)}${r.urgent ? ', urgent' : ''}`), r.test ? null : el('span', {}, r.text))))
          : el('p', { class: 'now__empty' }, 'Nothing sent yet.'),
      ),
      el('p', { class: 'drawer__note' }, `Messages go through Bark${s.encrypted ? ', encrypted so only your phone can read them' : ' and are not end-to-end encrypted'}. They name your places, never their address or position. Not a replacement for official emergency alerts.`),
    );
    if (focused?.startsWith('notify-')) document.getElementById(focused)?.focus();
  }
}
