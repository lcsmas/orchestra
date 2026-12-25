// PROTOTYPE (throwaway): `pnpm proto:reglages` — the real <App> in a browser page, on invented data.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  root: path.resolve(__dirname, 'src/renderer/prototype-reglages'),
  cacheDir: path.resolve(__dirname, 'node_modules/.vite-proto-reglages'),
  resolve: { alias: { '@shared': path.resolve(__dirname, 'src/shared') } },
  plugins: [
    {
      name: 'proto-settings-slot', // the real settings dialogs mount inside #proto-slot when it exists (variants A, C)
      enforce: 'pre',
      transform: (code, id) =>
        /components\/\w+Settings\.tsx/.test(id) ? code.replace(/document\.body/g, "(document.getElementById('proto-slot') ?? document.body)") : undefined,
    },
    react(),
  ],
  server: { host: '127.0.0.1', port: 5211, strictPort: true, fs: { allow: [path.resolve(__dirname)] } },
});
