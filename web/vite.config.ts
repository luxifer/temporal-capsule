import { defineConfig } from 'vite';
import { resolve } from 'node:path';

// Multi-page build: web/dist/index.html (collect) and web/dist/archive.html (viewer).
// base './': all assets are referenced relatively so they work under
// /c/<token>/ (collect) as well as under /<openingToken>/ (archive).
export default defineConfig({
  base: './',
  publicDir: 'public',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2020',
    sourcemap: false,
    assetsDir: 'assets',
    rollupOptions: {
      input: {
        index: resolve(import.meta.dirname, 'index.html'),
        archive: resolve(import.meta.dirname, 'archive.html'),
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:8090',
        changeOrigin: false,
      },
    },
  },
});
