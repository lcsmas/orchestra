// PROTOTYPE, throwaway — `pnpm run prototype:boucle`. Reads the real Boucle journals, writes nothing. ?run=<id> another run, ?at=0.5 the run cut at half its duration.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boardView, bouclePhase, emptyBoard, filterLog, foldEvent, parsePlanTitles } from './src/shared/noagent-pane.ts';

const HOME = path.join(os.homedir(), '.orchestra');
const RUN = 'ad50fc84-3aa2-44dc-bb91-8b008b892647';
const T = (e: any) => Date.parse(e.ts);
const events = (id: string): any[] => fs.readFileSync(path.join(HOME, 'fanout', id, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });

function timing(ev: any[], cut: number | null) {
  const start = T(ev[0]);
  const last = ev.filter((e) => e.kind === 'end').at(-1);
  const end = cut ?? T(last ?? ev.at(-1));
  const tickets: Record<string, any> = {};
  for (const e of ev) {
    if (!e.ticket) continue;
    const at = T(e);
    if (e.kind === 'start' && !tickets[e.ticket]) { tickets[e.ticket] = { start: at, end, segs: [{ p: 'impl', a: at, b: end }], done: false }; continue; }
    const x = tickets[e.ticket];
    if (!x || x.done) continue;
    const cur = x.segs.at(-1);
    const to = (p: string) => { if (cur.p !== p) { cur.b = at; x.segs.push({ p, a: at, b: end }); } };
    if (e.kind === 'nominate' && cur.p === 'impl') to('wait'); // the loop re-journals `nominate`: only the first one ends the implementation
    else if (e.kind === 'review-brief') to('review');
    else if (e.kind === 'record') to(e.verdict === 'approve' ? 'merge' : 'fix');
    else if (['merge', 'park', 'drop'].includes(e.kind)) { cur.b = at; x.end = at; x.done = true; }
  }
  return { start, end, running: cut !== null, tickets };
}

export default defineConfig({
  root: import.meta.dirname,
  cacheDir: 'node_modules/.vite-prototype',
  resolve: { alias: { '@shared': path.resolve(import.meta.dirname, 'src/shared') } },
  server: { host: '127.0.0.1', port: 5347, strictPort: true },
  plugins: [react(), {
    name: 'proto-data',
    configureServer(s) {
      s.middlewares.use('/proto', (req, res) => {
        const u = new URL(req.url!, 'http://x');
        const id = u.searchParams.get('run') ?? RUN;
        if (!/^[0-9a-f-]{36}$/.test(id)) { res.statusCode = 400; res.end(); return; }
        let ev = events(id);
        const at = Number(u.searchParams.get('at')) || null;
        const full = timing(ev, null);
        const cut = at ? full.start + at * (full.end - full.start) : null;
        if (cut) ev = ev.filter((e) => T(e) <= cut);
        let out: unknown;
        if (u.pathname === '/timing') {
          const history = fs.readdirSync(path.join(HOME, 'fanout')).flatMap((d) => {
            try {
              const e = events(d), merged = e.filter((x) => x.kind === 'merge').length;
              if (!merged || (d !== id && !e.some((x) => x.kind === 'end'))) return [];
              const t = d === id ? timing(ev, cut) : timing(e, null);
              return [{ id: d, at: t.start, ms: t.end - t.start, tickets: Object.keys(t.tickets).length, merged, current: d === id }];
            } catch { return []; }
          }).sort((a, b) => a.at - b.at).slice(-15);
          out = { ...timing(ev, cut), history };
        } else {
          const b = emptyBoard();
          for (const e of ev) foldEvent(b, e);
          const log = filterLog(fs.readFileSync(path.join(HOME, 'noagent', `${id}.log`), 'utf8'), false);
          out = { running: !!cut, command: 'orchestra fanout run --tickets 1045,1046,1047,1048,1049,1050 --criteria-tests', startedAt: ev[0].ts, pid: 3577106, now: new Date(cut ?? Date.now()).toISOString(), log: cut ? { ...log, report: null } : log, board: boardView(b, parsePlanTitles(fs.readFileSync(path.join(HOME, 'fanout', id, 'plan-accepted.json'), 'utf8'))), phase: bouclePhase(b, !!cut) };
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(out));
      });
    },
  }],
});
