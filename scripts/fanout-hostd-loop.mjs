#!/usr/bin/env node
// #845 rig — the COMMAND of the loop's no-agent workspace (stands in for `orchestra fanout run`'s HOST CALLS: the real loop's decisions all go through the hooks socket the same way). Every NA_POLL_MS it runs the jobs the
// rig drops in NA_OUT/jobs, with THIS process's identity (the env the host gave it at /noagent/start):  { route, body }  = POST <route> on $ORCHESTRA_SOCK with `from` + `key` added to a /fanoutAcceptance body,
//                                                                                                    { argv }  = the built CLI run as this workspace.
// Logs: started.json (once per start), jobs/<n>.out.json. A host that does not answer is an `unreachable` result, never a crash: the same pass FAILS, visibly.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const OUT = process.env.NA_OUT, CLI = process.env.NA_CLI, POLL = Number(process.env.NA_POLL_MS || 300);
if (!OUT || !CLI) { console.error('NA_OUT / NA_CLI unset'); process.exit(2); }
const JOBS = path.join(OUT, 'jobs');
fs.mkdirSync(JOBS, { recursive: true });
fs.appendFileSync(path.join(OUT, 'started.jsonl'), `${JSON.stringify({ pid: process.pid, t: Date.now(), ws: process.env.ORCHESTRA_WS_ID, hasKey: !!process.env.ORCHESTRA_SESSION_KEY, sock: process.env.ORCHESTRA_SOCK, run: process.env.ORCHESTRA_RUN_ID })}\n`);

function post(route, body) {
  return new Promise((resolve) => {
    const payload = JSON.stringify(body);
    const r = http.request({ socketPath: process.env.ORCHESTRA_SOCK, path: route, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, timeout: 120000 }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve({ ok: false, code: 'bad-json' }); } });
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', (e) => resolve({ ok: false, code: 'unreachable', error: String(e.message).slice(0, 80) }));
    r.end(payload);
  });
}

const done = new Set();
for (;;) {
  for (const f of fs.readdirSync(JOBS).filter((n) => n.endsWith('.job.json')).sort()) {
    if (done.has(f)) continue;
    done.add(f);
    const job = JSON.parse(fs.readFileSync(path.join(JOBS, f), 'utf8'));
    let out;
    if (job.argv) {
      const r = spawnSync(process.execPath, [CLI, ...job.argv], { encoding: 'utf8', timeout: job.timeoutMs ?? 120000, killSignal: 'SIGKILL', env: { ...process.env, ...(job.env ?? {}) } });
      out = { code: r.status, stdout: r.stdout, stderr: r.stderr };
    } else {
      const body = job.route === '/fanoutAcceptance' ? { ...job.body, from: process.env.ORCHESTRA_WS_ID, key: process.env.ORCHESTRA_SESSION_KEY } : job.body;
      out = await post(job.route, job.route === '/identity' ? { id: process.env.ORCHESTRA_WS_ID, key: process.env.ORCHESTRA_SESSION_KEY } : body);
    }
    fs.writeFileSync(path.join(JOBS, f.replace('.job.json', '.out.json')), JSON.stringify(out));
  }
  await new Promise((r) => setTimeout(r, POLL));
}
