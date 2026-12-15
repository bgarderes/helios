import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

const BACKEND = `127.0.0.1:${process.env.PORT || 8787}`;

/** In dev, serve /login like the backend does in production. */
const cleanUrls: Plugin = {
  name: 'basinwatch-clean-urls',
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      if (req.url === '/login' || req.url?.startsWith('/login?')) req.url = '/login.html';
      next();
    });
  },
};

export default defineConfig({
  root: 'web',
  plugins: [cleanUrls],
  build: {
    outDir: resolve(import.meta.dirname, 'dist/web'),
    emptyOutDir: true,
    chunkSizeWarningLimit: 1500, // MapLibre alone is ~1 MB
    rollupOptions: {
      input: {
        index: resolve(import.meta.dirname, 'web/index.html'),
        login: resolve(import.meta.dirname, 'web/login.html'),
      },
    },
  },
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
