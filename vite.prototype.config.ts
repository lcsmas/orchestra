// PROTOTYPE, throwaway: `pnpm run prototype:journal`. Reads the real Boucle journals, writes nothing. ?run=<id> another run.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parsePlanNames } from './src/shared/noagent-pane.ts';
import { createNoAgentPaneReader } from './src/main/noagent-pane.ts';

const HOME = path.join(os.homedir(), '.orchestra');
const RUNS = [
  { id: '433315bc-9cc8-4550-9d0b-dde17d9fc2b5', label: 'your screenshot' },
  { id: 'ad50fc84-3aa2-44dc-bb91-8b008b892647', label: 'finished' },
  { id: 'bdfe4982-7482-4d34-99c7-08fe7b08f65c', label: 'parked, then taken up again' },
];
const reader = createNoAgentPaneReader(HOME);
const read = (f: string): string => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };

export default defineConfig({
  root: import.meta.dirname,
  cacheDir: 'node_modules/.vite-prototype',
  resolve: { alias: { '@shared': path.resolve(import.meta.dirname, 'src/shared') } },
  server: { host: '127.0.0.1', port: 5361, strictPort: true, watch: null }, // no watcher: it would follow links and exhaust the host's inotify watches
  plugins: [react(), {
    name: 'proto-data',
    configureServer(s) {
      s.middlewares.use('/proto', (req, res) => void (async () => {
        const u = new URL(req.url!, 'http://x');
        const id = u.searchParams.get('run') ?? RUNS[0].id;
        if (!/^[0-9a-f-]{36}$/.test(id)) { res.statusCode = 400; res.end(); return; }
        const dir = path.join(HOME, 'fanout', id);
        let out: unknown = RUNS;
        if (u.pathname === '/journal') out = {
          events: read(path.join(dir, 'events.jsonl')).split('\n').filter(Boolean).flatMap((l) => { try { const e = JSON.parse(l); return ['skip', 'state', 'stall-wait-start', 'stall-wait-end', 'deliver', 'deferred'].includes(e.kind) ? [] : [e.kind === 'pass' ? { kind: 'pass', pass: e.pass, ts: e.ts } : e]; } catch { return []; } }),
          names: parsePlanNames(read(path.join(dir, 'plan-accepted.json'))),
        };
        else if (u.pathname === '/pane') {
          const rec = JSON.parse(read(path.join(HOME, 'noagent', `${id}.json`)) || 'null');
          out = await reader.read(id, rec, !!rec?.pid && fs.existsSync(`/proc/${rec.pid}`));
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(out));
      })().catch((e) => { res.statusCode = 500; res.end(String(e)); }));
    },
  }],
});
