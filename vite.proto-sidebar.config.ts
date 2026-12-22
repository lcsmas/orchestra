// PROTOTYPE (throwaway): `pnpm proto:sidebar` — the real Sidebar in a browser page, on a READ-ONLY copy of the live store.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const STORE = process.env.ORCHESTRA_PROTO_STORE ?? path.join(os.homedir(), '.config/orchestra/orchestra/store.json');

export default defineConfig({
  root: path.resolve(__dirname, 'src/renderer/prototype-sidebar'),
  resolve: { alias: { '@shared': path.resolve(__dirname, 'src/shared') } },
  plugins: [
    react(),
    {
      name: 'proto-store',
      configureServer(server) {
        server.middlewares.use('/__proto/store.json', (_req, res) => {
          // Only what the sidebar draws: no tokens, no settings.
          const s = JSON.parse(fs.readFileSync(STORE, 'utf8'));
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({
            repos: s.repos,
            workspaces: s.workspaces.filter((w: { archived?: boolean }) => !w.archived),
            accounts: (s.accounts ?? []).map((a: { id: string; label: string }) => ({ id: a.id, label: a.label, configDir: '' })),
          }));
        });
      },
    },
  ],
  server: { host: '127.0.0.1', port: 5199, fs: { allow: [path.resolve(__dirname)] } },
});
