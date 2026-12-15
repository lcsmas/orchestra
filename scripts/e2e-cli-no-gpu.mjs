#!/usr/bin/env node
// #932 — the REAL Electron binary in CLI mode (`electron . cli …`, the packaged `orchestra` shim's exec) on a host with NO display, against a slow fake host (so the CLI lives long enough for
// Chromium's GPU process to start — `--help` exits before it does, which is why only host-reaching commands were noisy). Asserts: stderr is empty (the commands' own messages only) and no
// ANGLE / EGL / viz / X-display line anywhere. MUST-FAIL control: the SAME command with ORCHESTRA_CLI_KEEP_CHROMIUM=1 prints those lines — else the rig is VOID (a dead instrument, never a PASS).
// Needs `vite build` (dist-electron/main.js) + node_modules/electron; run it as `pnpm run test:cli-no-gpu`. A missing precondition is a NAMED failure (exit 2), never a skip.
// Not covered here: `run status` under the real binary (the better-sqlite3 native binding must match Electron's ABI — `pnpm run build:bus-abi`).
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const ELECTRON = path.join(ROOT, 'node_modules/electron/dist/electron');
const MAIN = path.join(ROOT, 'dist-electron/main.js');
const DELAY_MS = 2500; // the host answers late: Chromium's GPU process has started (and failed, unfixed) by then
const NOISE = /ANGLE|EGL|viz_main|gpu|X display|bus\.cc|Display\.cpp/i;

for (const [what, p] of [['the Electron binary', ELECTRON], ['the built main bundle (run `vite build`)', MAIN]]) {
  if (!fs.existsSync(p)) { console.error(`RIG-PRECONDITION: ${what} is missing: ${p}`); process.exit(2); }
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nogpu-'));
const sock = path.join(home, 'slow.sock'); // not the host's `orchestra-<hash>.sock` form: the live-host guard (#934) does not judge a rig's own fake host
const whoami = { ok: true, id: 'ws-1', name: 'rig agent', branch: 'rig', kind: 'worktree', role: 'worker', runId: 'run-1', parentId: null, repoPath: '/r', baseBranch: 'master', browserProfile: null };
const server = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => setTimeout(() => {
    if (req.url === '/watch') { res.writeHead(200, { 'content-type': 'application/x-ndjson' }); res.write(`${JSON.stringify({ type: 'watch-ready', subscriptions: [], ws: 'ws-1', status: 'idle' })}\n`); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/whoami' ? whoami : { ok: true, result: [] }));
  }, DELAY_MS));
});
await new Promise((r) => server.listen(sock, r));

/** Every descendant of `root` (the CLI's own Chromium children). */
function descendants(root) {
  const rows = execSync('ps -eo pid=,ppid=,args=', { encoding: 'utf8' }).split('\n').filter(Boolean).map((l) => { const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l); return { pid: +m[1], ppid: +m[2], args: m[3] }; });
  const keep = new Set([root]);
  for (let grew = true; grew;) { grew = false; for (const r of rows) if (keep.has(r.ppid) && !keep.has(r.pid)) { keep.add(r.pid); grew = true; } }
  return rows.filter((r) => keep.has(r.pid));
}

function runCli(args, extraEnv = {}) {
  return new Promise((resolve) => {
    // A hostile env on purpose: no DISPLAY, no WAYLAND_DISPLAY, no DBUS session — the daemon host's.
    const env = { PATH: process.env.PATH, HOME: home, ORCHESTRA_HOME: home, ORCHESTRA_SOCK: sock, ORCHESTRA_NO_AUTOSTART: '1', ORCHESTRA_WS_ID: 'ws-1', ORCHESTRA_RUN_ID: 'run-1', ELECTRON_OZONE_PLATFORM_HINT: 'headless', ELECTRON_DISABLE_SANDBOX: '1', ...extraEnv };
    const child = spawn(ELECTRON, ['.', 'cli', ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; let gpuProcess = false;
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const t = setInterval(() => { try { if (descendants(child.pid).some((r) => r.args.includes('--type=gpu-process'))) gpuProcess = true; } catch { /* a process vanished mid-scan */ } }, 150);
    const kill = setTimeout(() => child.kill('SIGKILL'), 40_000);
    child.on('close', (code) => { clearInterval(t); clearTimeout(kill); resolve({ code, stdout, stderr, gpuProcess }); });
  });
}

const arms = [];
const arm = (name, ok, detail) => { arms.push({ name, ok }); console.log(`ARM ${name} ${ok ? 'PASS' : 'FAIL'}${ok ? '' : ` — ${detail}`}`); };

for (const key of ['DISPLAY', 'WAYLAND_DISPLAY']) if (process.env[key]) console.log(`note: ${key} is set in the rig's own env; the CLI children run without it`);

const COMMANDS = [
  { name: 'help (exits before Chromium starts a GPU process)', args: ['--help'], code: 0 },
  { name: 'settings list (reaches the host)', args: ['settings', 'list'], code: 0 },
  { name: 'workspace whoami --json', args: ['workspace', 'whoami', '--json'], code: 0, json: true },
  { name: 'agent wait (a stream)', args: ['agent', 'wait', 'ws-1', '--for', 'idle', '--timeout', '10s'], code: 0 },
];
const outputs = [];
for (const c of COMMANDS) {
  const r = await runCli(c.args);
  outputs.push(r);
  const noise = (r.stdout + r.stderr).split('\n').filter((l) => NOISE.test(l));
  arm(`${c.name}: exit ${c.code}, stderr empty, no ANGLE/EGL/viz/X-display/dbus line`, r.code === c.code && r.stderr === '' && noise.length === 0, `exit=${r.code} stderr=${JSON.stringify(r.stderr.slice(0, 300))}`);
  if (c.json) { let ok = false; try { JSON.parse(r.stdout); ok = true; } catch { /* reported below */ } arm(`${c.name}: stdout is one JSON value (what the loop's \`run status --json\` read needs)`, ok, r.stdout.slice(0, 120)); }
}

// MUST-FAIL control: the same command with the fix switched off. If it prints nothing the rig measured nothing.
const control = await runCli(['workspace', 'whoami'], { ORCHESTRA_CLI_KEEP_CHROMIUM: '1' });
const controlNoise = control.stderr.split('\n').filter((l) => /ANGLE|EGL/i.test(l));
console.log(`control (ORCHESTRA_CLI_KEEP_CHROMIUM=1): ${controlNoise.length} ANGLE/EGL stderr lines, exit ${control.code}`);
if (controlNoise.length === 0) {
  console.log('VOID: the control printed no ANGLE/EGL line — this machine does not reproduce #932 (a display is reachable?); the arms above prove nothing');
  server.close(); fs.rmSync(home, { recursive: true, force: true });
  process.exit(2);
}
arm('must-FAIL control: with the fix off the same command DOES print ANGLE/EGL lines (the instrument sees them)', true);
console.log(`info: gpu-process spawned by the CLI — fixed: ${outputs.slice(1).some((o) => o.gpuProcess)}, control: ${control.gpuProcess} (Chromium starts one either way; the fix is that it never initialises GL/EGL)`);

server.close();
fs.rmSync(home, { recursive: true, force: true });
const failed = arms.filter((a) => !a.ok).length;
console.log(`CLI-NO-GPU arms=${arms.length} pass=${arms.length - failed} fail=${failed}`);
process.exit(failed ? 1 : 0);
