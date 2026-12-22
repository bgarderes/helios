import { bindings, defineConfig, exports, triggers } from 'cf/config';
import * as entrypoint from './worker/index.ts' with { type: 'cf-worker' };

export default defineConfig({
  worker: {
    name: 'helios',
    entrypoint,
    compatibilityDate: '2026-12-21',
    compatibilityFlags: ['nodejs_compat', 'fetch_redirect_error'],
    observability: {
      enabled: true,
      redactQueryString: true,
      traces: {
        enabled: false,
      },
    },
    assets: {
      notFoundHandling: 'none',
      runWorkerFirst: ['/', '/login', '/index.html', '/login.html', '/*.html', '/api/*', '/ws', '/favicon.ico'],
    },
    env: {
      ASSETS: bindings.assets(),
      HELIOS_HUB: bindings.durableObject({
        worker: 'helios',
        exportName: 'HeliosHub',
      }),
      COOKIE_SECURE: bindings.text('true'),
      TRUST_PROXY: bindings.text('true'),
      PUBLIC_URL: bindings.text('https://helios.bgarderes.workers.dev'),
      SESSION_TTL_HOURS: bindings.text('12'),
      TOMTOM_DAILY_TILE_LIMIT: bindings.text('6000'),
      LOG_LEVEL: bindings.text('info'),
      NWS_CONTACT: bindings.secret(),
      OPENSKY_CLIENT_ID: bindings.secret(),
      OPENSKY_CLIENT_SECRET: bindings.secret(),
      FIRMS_MAP_KEY: bindings.secret(),
      TOMTOM_API_KEY: bindings.secret(),
      METROLINK_API_KEY: bindings.secret(),
      MTS_API_KEY: bindings.secret(),
      WINDY_WEBCAMS_KEY: bindings.secret(),
      BARK_KEY: bindings.secret(),
      BARK_ENCRYPTION_KEY: bindings.secret(),
    },
    exports: {
      HeliosHub: exports.durableObject({
        storage: 'sqlite',
      }),
    },
    triggers: [
      triggers.scheduled({ schedule: '*/15 * * * *' }),
    ],
  },
});
