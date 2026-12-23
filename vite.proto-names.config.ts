// PROTOTYPE (throwaway): `pnpm proto:names` — the real Sidebar in a browser page, on a READ-ONLY copy of the live store.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import readline from 'node:readline';

const STORE = process.env.ORCHESTRA_PROTO_STORE ?? path.join(os.homedir(), '.config/orchestra/orchestra/store.json');

// Real titles: the one Claude Code itself writes in each transcript (`ai-title`), else the first prompt's first words.
async function nameInfo(w: { worktreePath: string; branch: string; statusText?: string }) {
  if (w.branch === process.env.PROTO_PRIVATE) return { title: w.branch, history: [], now: '' }; // private: its transcript is never read
  const home = os.homedir();
  const enc = w.worktreePath.replace(/[^a-zA-Z0-9]/g, '-');
  const files = new Set<string>();
  for (const d of fs.readdirSync(home).filter((n) => n.startsWith('.claude'))) {
    const dir = path.join(home, d, 'projects', enc);
    if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) if (f.endsWith('.jsonl')) files.add(fs.realpathSync(path.join(dir, f)));
  }
  let title = '', first = '';
  const slug = /-([a-z]+-[a-z]+)-[0-9a-f]{8}$/.exec(w.worktreePath)?.[1];
  const history: string[] = slug ? [slug] : [];
  for (const f of [...files].sort((a, b) => fs.statSync(a).birthtimeMs - fs.statSync(b).birthtimeMs)) {
    for await (const l of readline.createInterface({ input: fs.createReadStream(f) })) {
      const isTitle = l.includes('"ai-title"'), isRen = l.includes('Renamed to ') && l.includes('"tool_result"');
      if (!isTitle && !isRen && (first || !l.includes('"type":"user"'))) continue;
      let j: any;
      try { j = JSON.parse(l); } catch { continue; }
      if (j.type === 'ai-title') title ||= j.aiTitle;
      else if (isRen) { const m = /Renamed to ([\w./-]+)/.exec(JSON.stringify(j.message?.content).replace(/\\n/g, ' ')); if (m && !history.includes(m[1])) history.push(m[1]); }
      else if (j.type === 'user' && !first) {
        const c = j.message?.content;
        const t: string = typeof c === 'string' ? c : (c ?? []).map((b: any) => b.text ?? '').join(' ');
        first = (/<command-args>([\s\S]*?)<\/command-args>/.exec(t)?.[1] ?? t).trim().slice(0, 60);
      }
    }
  }
  return { title: title || first, history, now: (w.statusText ?? '').replace(/^[0-9a-f-]{36} /, '') };
}

export default defineConfig({
  root: path.resolve(__dirname, 'src/renderer/prototype-names'),
  resolve: { alias: { '@shared': path.resolve(__dirname, 'src/shared') } },
  plugins: [
    react(),
    {
      name: 'proto-store',
      configureServer(server) {
        server.middlewares.use('/__proto/store.json', async (_req, res) => {
          // Only what the sidebar draws: no tokens, no settings.
          const s = JSON.parse(fs.readFileSync(STORE, 'utf8'));
          const live = s.workspaces.filter((w: { archived?: boolean }) => !w.archived);
          const names = Object.fromEntries(await Promise.all(live.map(async (w: any) => [w.id, await nameInfo(w)])));
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({
            repos: s.repos,
            workspaces: live, names,
            accounts: (s.accounts ?? []).map((a: { id: string; label: string }) => ({ id: a.id, label: a.label, configDir: '' })),
          }));
        });
      },
    },
  ],
  server: { host: '127.0.0.1', port: 5198, fs: { allow: [path.resolve(__dirname)] } },
});
