export type LinkStatus = 'connecting' | 'up' | 'stale' | 'down';

export interface ServerMessage {
  type: string;
  [k: string]: unknown;
}

/** True unless the server says the session is gone (network errors count as "still ok"). */
async function sessionStillValid(): Promise<boolean> {
  try {
    const r = await fetch('/api/session', { credentials: 'same-origin' });
    return r.status !== 401;
  } catch {
    return true;
  }
}

/**
 * The single WebSocket to the backend. Reconnects with capped exponential
 * backoff; goes to the login page if the session has ended.
 */
export function connectLink(onStatus: (s: LinkStatus) => void, onMessage: (m: ServerMessage) => void): void {
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  let attempt = 0;
  let lastMessage = 0;
  let status: LinkStatus = 'connecting';
  const set = (s: LinkStatus) => {
    if (s !== status) onStatus((status = s));
  };
  onStatus(status);

  function open() {
    set('connecting');
    const ws = new WebSocket(url);
    ws.onopen = () => {
      attempt = 0;
      lastMessage = Date.now();
      set('up');
    };
    ws.onmessage = (e) => {
      lastMessage = Date.now();
      if (status === 'stale') set('up');
      try {
        onMessage(JSON.parse(e.data as string));
      } catch {
        /* ignore malformed frames */
      }
    };
    ws.onclose = async (e) => {
      set('down');
      if (e.code === 4401 || !(await sessionStillValid())) {
        location.replace('/login');
        return;
      }
      const delay = Math.min(30_000, 1000 * 2 ** attempt++) + Math.random() * 500;
      setTimeout(open, delay);
    };
  }

  // The server sends a heartbeat every 15 s; flag the link if they stop.
  setInterval(() => {
    if (status === 'up' && Date.now() - lastMessage > 40_000) set('stale');
  }, 5_000);

  open();
}
