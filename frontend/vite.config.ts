import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

// Built to frontend/dist, which the Express server serves. In `npm run dev` Vite proxies the
// API and the call WebSocket to the backend on :3000.
const backend = 'http://localhost:3000';
export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: { input: { main: fileURLToPath(new URL('index.html', import.meta.url)), app: fileURLToPath(new URL('app.html', import.meta.url)), how: fileURLToPath(new URL('how.html', import.meta.url)) } },
  },
  server: {
    proxy: {
      '/demo-config': backend,
      '/eval': backend,
      '/api': backend,
      '/call': { target: backend, ws: true },
    },
  },
});
