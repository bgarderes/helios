import fs from 'node:fs';
import { resolve } from 'node:path';
import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig, type Plugin } from 'vite';

const BACKEND = `127.0.0.1:${process.env.PORT || 8787}`;
const isLocalMode = process.env.npm_lifecycle_event === 'dev:web' || process.env.npm_lifecycle_event === 'build';

/** In local dev, serve /login like the backend does in production. */
const cleanUrls: Plugin = {
  name: 'helios-clean-urls',
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      if (req.url === '/login' || req.url?.startsWith('/login?')) req.url = '/login.html';
      next();
    });
  },
};

/**
 * `@cloudflare/vite-plugin` loads `cloudflare.config.ts` from Vite's `root`.
 * Keep `root` at the repo root in Cloudflare builds and flatten `web/*.html`
 * back to `/*.html` in the client asset bundle.
 */
const flattenWebHtml: Plugin = {
  name: 'helios-flatten-web-html',
  enforce: 'post',
  writeBundle(options) {
    const dir = options.dir;
    if (!dir) return;
    const webDir = resolve(dir, 'web');
    for (const file of ['index.html', 'login.html']) {
      const from = resolve(webDir, file);
      if (fs.existsSync(from)) fs.renameSync(from, resolve(dir, file));
    }
    if (fs.existsSync(webDir) && fs.readdirSync(webDir).length === 0) fs.rmdirSync(webDir);
  },
};

const htmlInputs = {
  index: resolve(import.meta.dirname, 'web/index.html'),
  login: resolve(import.meta.dirname, 'web/login.html'),
};

export default defineConfig({
  root: isLocalMode ? 'web' : import.meta.dirname,
  publicDir: resolve(import.meta.dirname, 'web/public'),
  plugins: isLocalMode ? [cleanUrls] : [flattenWebHtml, cloudflare()],
  environments: isLocalMode
    ? undefined
    : {
        client: {
          build: {
            outDir: resolve(import.meta.dirname, 'dist/web'),
            emptyOutDir: true,
            chunkSizeWarningLimit: 1500,
            rollupOptions: { input: htmlInputs },
          },
        },
      },
  build: isLocalMode
    ? {
        outDir: resolve(import.meta.dirname, 'dist/web'),
        emptyOutDir: true,
        chunkSizeWarningLimit: 1500, // MapLibre alone is ~1 MB
        rollupOptions: { input: htmlInputs },
      }
    : undefined,
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: `http://${BACKEND}` },
      '/ws': { target: `ws://${BACKEND}`, ws: true },
    },
  },
});
