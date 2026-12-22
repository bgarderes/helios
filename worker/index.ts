/**
 * Cloudflare Worker entrypoint for Helios.
 *
 * Serves static assets directly from Cloudflare's edge (free & unlimited) via
 * `runWorkerFirst` config, enforces strict security headers on all dynamic
 * responses, and forwards authenticated traffic, WebSockets, and cron ticks to
 * the singleton SQLite-backed `HeliosHub` Durable Object.
 */
import { HeliosHub, type WorkerEnv } from './hub.ts';

export { HeliosHub };

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self' blob: https://tiles.openfreemap.org",
  "worker-src 'self' blob:",
  "child-src blob:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

function withSecurityHeaders(res: Response): Response {
  // Never clone/wrap 101 WebSocket upgrade responses.
  if (res.status === 101) return res;
  const headers = new Headers(res.headers);
  headers.set('Content-Security-Policy', CSP);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Permissions-Policy', 'geolocation=(), camera=(), microphone=()');
  headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  headers.set('X-Robots-Tag', 'noindex, nofollow');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

const STATIC_PUBLIC = new Set(['/favicon.svg', '/manifest.webmanifest', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png']);

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/favicon.ico') {
      return withSecurityHeaders(new Response(null, { status: 301, headers: { Location: '/favicon.svg' } }));
    }
    if (STATIC_PUBLIC.has(url.pathname) || url.pathname.startsWith('/assets/')) {
      return env.ASSETS.fetch(request);
    }
    const stub = env.HELIOS_HUB.get(env.HELIOS_HUB.idFromName('primary'));
    const res = await stub.fetch(request);
    return withSecurityHeaders(res);
  },

  async scheduled(_event: ScheduledController, env: WorkerEnv): Promise<void> {
    const stub = env.HELIOS_HUB.get(env.HELIOS_HUB.idFromName('primary'));
    await stub.onCron();
  },
} satisfies ExportedHandler<WorkerEnv>;
