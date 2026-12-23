// PROTOTYPE (throwaway): serves the real StructuredView with QueueTray swapped for the variant switcher.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
const root = path.resolve(__dirname, '../../..');
export default defineConfig({
  root,
  resolve: { alias: { '@shared': path.join(root, 'src/shared') } },
  plugins: [
    {
      name: 'prototype-queue-swap',
      enforce: 'pre',
      resolveId(id, from) {
        if (id === './agent/QueueTray' && from?.endsWith('/StructuredView.tsx')) return path.join(__dirname, 'PrototypeQueueTray.tsx');
        return null;
      },
    },
    react(),
  ],
  server: { port: 5199, strictPort: true, open: false },
});
