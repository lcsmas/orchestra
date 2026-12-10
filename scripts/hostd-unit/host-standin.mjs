// #460 rig — the HOST STAND-IN a rig's systemd unit runs in place of the Electron daemon (#456's `runHostd` is not on this branch). It is NOT a mock of the code under test: the unit
// (renderHostdUnit), systemd, the CLI and ensureHostd are real. What it does is what the host does that these criteria observe: take the process env through the REAL login-env capture
// (src/main/login-env.ts), serve the `/identity` route with the REAL session-key registry (src/main/session-identity.ts) from the persisted `session-keys.json` (a cold daemon vouches),
// spawn detached keepers / a Reliquat in ITS cgroup, spawn an agent child with the env the app gives agents, and write the facts the rig reads.
// With ORCHESTRA_HOSTD_BIN pointing at the real packaged app, the rig runs without this file.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { applyLoginEnv } = await import(path.join(ROOT, 'src/main/login-env.ts'));
const { createSessionKeyRegistry, resolveSessionIdentity } = await import(path.join(ROOT, 'src/main/session-identity.ts'));

const home = process.env.ORCHESTRA_HOME;
if (!home) throw new Error('ORCHESTRA_HOME is required');
const factsFile = path.join(home, 'standin-facts.json');
const argvFacts = process.argv.slice(2);
const before = { DISPLAY: process.env.DISPLAY ?? null, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY ?? null, ORCHESTRA_ROLE: process.env.ORCHESTRA_ROLE ?? null, ORCHESTRA_HOSTD_UNIT: process.env.ORCHESTRA_HOSTD_UNIT ?? null, PATH: process.env.PATH ?? null };

// the app's own env bootstrap, before anything spawns
applyLoginEnv(process.env);

const startTime = (pid) => fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[19];
const kids = [];
function detached(cmd, args) {
  const c = spawn(cmd, args, { detached: true, stdio: 'ignore', env: process.env });
  c.unref();
  return { pid: c.pid, start: startTime(c.pid) };
}
if (!process.env.STANDIN_NO_KEEPERS) {
  kids.push({ kind: 'keeper', ...detached('sleep', ['100000']) });
  kids.push({ kind: 'keeper', ...detached('sleep', ['100001']) });
  // a Reliquat: a double-forked process whose parent exits at once (re-parented to init, still in this unit's cgroup)
  spawn('sh', ['-c', 'setsid sleep 100002 >/dev/null 2>&1 &'], { stdio: 'ignore', detached: true }).unref();
}

let wakes = 0;
const wakeFile = path.join(home, 'standin-mail');
setInterval(() => { // « the daemon keeps waking a member »: a mail file is consumed and counted
  if (fs.existsSync(wakeFile)) { fs.rmSync(wakeFile); wakes++; fs.appendFileSync(path.join(home, 'standin-wakes.log'), `${Date.now()}\n`); }
}, 100);

const registry = createSessionKeyRegistry(path.join(home, 'session-keys.json'), { warn: () => {} });
const runs = JSON.parse(process.env.STANDIN_RUNS || '{}');
const sockPath = path.join(home, 'standin.sock');
fs.rmSync(sockPath, { force: true });
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let msg = {};
    try { msg = JSON.parse(raw || '{}'); } catch { /* {} */ }
    let reply = { ok: false, error: `unknown route ${req.url}` };
    if (req.url === '/identity') reply = resolveSessionIdentity(msg, { registry, runIdFor: (id) => runs[id] ?? null, generationOf: () => null });
    else if (req.url === '/peers') reply = { ok: true, peers: [] };
    else if (req.url === '/standin/agent-env') { // an « agent » the host spawns: it prints its env
      const child = spawn('/usr/bin/env', [], { env: process.env });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.on('close', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, env: out })); });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply));
  });
});
server.listen(sockPath, () => {
  fs.writeFileSync(path.join(home, 'sock'), sockPath); // the pointer file the CLI reads
  fs.writeFileSync(factsFile, JSON.stringify({ pid: process.pid, start: startTime(process.pid), argv: argvFacts, before, after: { PATH: process.env.PATH, DISPLAY: process.env.DISPLAY ?? null, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY ?? null }, windows: 0, kids }));
});
const bye = () => { try { server.close(); fs.rmSync(sockPath, { force: true }); } catch { /* */ } process.exit(0); };
process.on('SIGTERM', bye);
process.on('SIGINT', bye);
void wakes;
