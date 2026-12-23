// PROTOTYPE (throwaway): `pnpm proto:row` — the real Sidebar in a browser page, on invented rows.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  root: path.resolve(__dirname, 'src/renderer/prototype-row-right'),
  cacheDir: path.resolve(__dirname, 'node_modules/.vite-proto-row'),
  resolve: { alias: { '@shared': path.resolve(__dirname, 'src/shared') } },
  plugins: [react()],
  server: { host: '127.0.0.1', port: 5207, strictPort: true, fs: { allow: [path.resolve(__dirname)] } },
});
