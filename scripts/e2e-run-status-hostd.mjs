#!/usr/bin/env node
// #967 — `orchestra run status --json` run by the PACKAGED binary on a DAEMON host with NO display (the fanout loop's `host-pause-unreadable` read, run e15799d8): stdout ONE JSON value, exit 0, stderr empty.
// The daemon is the packaged binary itself (`ORCHESTRA_ROLE=hostd`) on a SCRATCH home (own HOME / CLAUDE_CONFIG_DIR / XDG_RUNTIME_DIR; nothing of the live ~/.orchestra is read or written); the CLI is the same binary in
// `cli` mode, its env stripped of DISPLAY / WAYLAND_DISPLAY / DBUS. MUST-FAIL control: the same command on a home with no bus must exit 1 — else the arm cannot fail and the rig is VOID (exit 3).
// Usage: node scripts/e2e-run-status-hostd.mjs [binary]   (default: $ORCHESTRA_APP_BIN, else the installed AppImage). A missing binary is a NAMED failure (exit 2), never a skip. Local only (needs a packaged build).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHostdChild, pointerSocket, identityOf } from './lib/host-role.mjs';

const BIN = process.argv[2] ?? process.env.ORCHESTRA_APP_BIN ?? path.join(os.homedir(), 'Applications/orchestra/release/Orchestra.AppImage');
if (!fs.existsSync(BIN)) { console.error(`RIG-PRECONDITION: the packaged binary is missing: ${BIN}`); process.exit(2); }

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rs967-')));
for (const live of [path.join(os.homedir(), '.orchestra'), path.join(os.homedir(), '.claude')]) {
  if ((root + path.sep).startsWith(live)) { console.error(`SCRATCH-ONLY: ${root} is inside the live ${live}`); process.exit(2); }
}
const mk = (p) => { fs.mkdirSync(p, { recursive: true, mode: 0o700 }); return p; };
const home = mk(path.join(root, 'orch')); // ORCHESTRA_HOME of the daemon
const emptyHome = mk(path.join(root, 'orch-nobus')); // control: no bus here
// Hostile on purpose: no DISPLAY, no WAYLAND_DISPLAY, no DBUS session — the daemon host's.
const baseEnv = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: mk(path.join(root, 'home')), CLAUDE_CONFIG_DIR: mk(path.join(root, 'cfg')), XDG_RUNTIME_DIR: mk(path.join(root, 'xdg')), LANG: 'C.UTF-8', ELECTRON_OZONE_PLATFORM_HINT: 'headless', ORCHESTRA_NO_AUTOSTART: '1' };

function cli(args, orchHome, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(BIN, ['cli', ...args], { cwd: root, env: { ...baseEnv, ORCHESTRA_HOME: orchHome, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const kill = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('close', (code) => { clearTimeout(kill); resolve({ code, stdout, stderr }); });
  });
}
const arms = [];
const arm = (name, ok, detail = '') => { arms.push(ok); console.log(`ARM ${name} ${ok ? 'PASS' : `FAIL — ${detail}`}`); };
const oneJson = (s) => { try { return JSON.parse(s); } catch { return undefined; } };

let daemon;
let verdict = 1;
try {
  daemon = await startHostdChild({ bin: BIN, env: { ...baseEnv, ORCHESTRA_HOME: home }, home, logFile: path.join(root, 'hostd.log') });
  console.log(`daemon: pid ${daemon.identity.pid} socket ${pointerSocket(home)} bin ${BIN}`);
  const env = fs.readFileSync(`/proc/${daemon.identity.pid}/environ`, 'utf8').split('\0');
  const display = env.filter((l) => /^(DISPLAY|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS)=/.test(l));
  arm('the daemon runs with no DISPLAY / WAYLAND_DISPLAY / DBUS in its env', display.length === 0, display.join(' '));

  for (const run of ['rig-run-1']) {
    const r = await cli(['run', 'status', '--run', run, '--json'], home);
    const v = oneJson(r.stdout);
    arm(`run status --run ${run} --json: exit 0`, r.code === 0, `exit=${r.code} stderr=${JSON.stringify(r.stderr.slice(0, 400))}`);
    arm('  stdout is ONE JSON value (an object carrying runId, pause)', !!v && typeof v === 'object' && v.runId === run && 'pause' in v && r.stdout.trim().split('\n').length >= 1 && r.stdout.endsWith('\n'), r.stdout.slice(0, 200));
    arm('  stderr is empty (no Chromium / native-module noise)', r.stderr === '', JSON.stringify(r.stderr.slice(0, 400)));
    console.log(`stdout: ${r.stdout.replace(/\s+/g, ' ').slice(0, 300)}`);
  }
  const text = await cli(['run', 'status', '--run', 'rig-run-1'], home); // the text form too (the human's read)
  arm('run status (text): exit 0', text.code === 0, `exit=${text.code} stderr=${JSON.stringify(text.stderr.slice(0, 400))}`);

  // The daemon's real shape (run e15799d8): a login-env DISPLAY that points at an X server nobody serves (`:99` here). `fixed` = #932 on (the default); `keep` = ORCHESTRA_CLI_KEEP_CHROMIUM=1, Chromium's own behaviour back.
  const deadX = { DISPLAY: ':99' };
  const fixed = await cli(['run', 'status', '--run', 'rig-run-1', '--json'], home, deadX);
  arm('DISPLAY=:99 (unreachable X): run status --json exit 0, stdout ONE JSON value, stderr empty', fixed.code === 0 && oneJson(fixed.stdout) !== undefined && fixed.stderr === '', `exit=${fixed.code} stderr=${JSON.stringify(fixed.stderr.slice(0, 300))}`);
  const keep = await cli(['run', 'status', '--run', 'rig-run-1', '--json'], home, { ...deadX, ORCHESTRA_CLI_KEEP_CHROMIUM: '1' });
  const noisy = keep.stderr.split('\n').filter((l) => /ANGLE|EGL|X display/i.test(l)).length;
  console.log(`cause probe (DISPLAY=:99 + ORCHESTRA_CLI_KEEP_CHROMIUM=1, #932 off): exit ${keep.code}, stdout one JSON: ${oneJson(keep.stdout) !== undefined}, ANGLE/EGL/X-display stderr lines: ${noisy}, stderr head: ${JSON.stringify(keep.stderr.slice(0, 200))}`);

  const control = await cli(['run', 'status', '--run', 'rig-run-1', '--json'], emptyHome);
  console.log(`control (a home with no bus): exit ${control.code}, stderr ${JSON.stringify(control.stderr.slice(0, 160))}`);
  if (control.code === 0) { console.log('VOID: the control succeeded — the arms above cannot fail'); verdict = 3; } else {
    arm('must-FAIL control: the same command on a home with no bus exits non-zero (the instrument can fail)', true);
    verdict = arms.every(Boolean) ? 0 : 1;
  }
} catch (e) {
  console.log(`ABORT ${e instanceof Error ? e.message : e}`);
  verdict = 1;
} finally {
  if (daemon) {
    const alive = identityOf(daemon.identity.pid);
    daemon.stop('SIGTERM');
    for (let i = 0; i < 40 && alive && identityOf(daemon.identity.pid); i++) await new Promise((r) => setTimeout(r, 250));
    if (identityOf(daemon.identity.pid)) daemon.stop('SIGKILL');
  }
  fs.rmSync(root, { recursive: true, force: true });
}
console.log(`RUN-STATUS-HOSTD arms=${arms.length} pass=${arms.filter(Boolean).length} fail=${arms.filter((a) => !a).length} verdict=${verdict === 0 ? 'PASS' : verdict === 3 ? 'VOID' : 'FAIL'}`);
process.exit(verdict);
