// #846 F1/F2 — an app ATTACHED to the daemon: « Relancer » is the APP's (never forwarded: in the daemon it would be a unit restart) and the strip compares the installed file
// with the daemon's build that came in the hello, through the product's own seams (clientHandshake → bindDaemonBuild → createAppStrip, installForwarders).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { installForwarders, DAEMON_PUSH_DROPPED } from './hostd-methods.ts';
import { bindDaemonBuild, clientHandshake, serverHandshake } from './hostd-handshake-wiring.ts';
import { createAppStrip } from './app-strip.ts';
import { createAppUpdateMonitor } from './app-update.ts';
import { createRelauncher, relaunchAppAndDaemon } from './app-relaunch.ts';
import { appUpdateTitle, type AppUpdateState, type RelaunchRole } from '../shared/app-update.ts';
import { HOST_API_METHODS } from '../shared/host-api-split.ts';

const root = path.resolve(import.meta.dirname, '../..');
const CH = { appUpdateState: 'appUpdate:state', relaunchInstalled: 'appUpdate:relaunch', listWorkspaces: 'workspaces:list' };

function fakeIpc() {
  const handlers = new Map<string, (e: unknown, ...a: any[]) => unknown>();
  return { handlers, removeHandler: (c: string) => void handlers.delete(c), handle: (c: string, fn: (e: unknown, ...a: any[]) => unknown) => void handlers.set(c, fn) };
}
const NEW: AppUpdateState = { kind: 'installed', version: '0.5.999', key: 'k' };

/** One relauncher per process role, counting what each does. */
function relauncher(role: RelaunchRole) {
  const c = { exec: 0, quits: 0, unit: 0 };
  const r = createRelauncher({
    target: '/opt/Orchestra.AppImage', pid: 1, update: () => NEW, executable: () => true, role: () => role, systemdManaged: () => role === 'hostd',
    restartUnit: () => async () => { c.unit++; return { ok: true }; }, spawnExec: () => { c.exec++; }, quit: () => { c.quits++; }, after: (fn) => fn(), now: () => 1, log: () => {},
  });
  return { c, relaunchInstalled: () => r({ requireUpdate: true, quitDelayMs: 0, by: 'desktop' }) };
}

/** The attached desktop: the app's relauncher in the window process, the daemon's behind the client. */
async function clickRelancer(appLocal: boolean) {
  const app = relauncher('app'), daemon = relauncher('hostd');
  const ipc = fakeIpc();
  const client = { call: async (m: string) => (m === 'relaunchInstalled' ? daemon.relaunchInstalled() : null) };
  installForwarders(ipc, client, CH, appLocal ? { appUpdateState: () => NEW, relaunchInstalled: () => app.relaunchInstalled() } : {});
  const res = await ipc.handlers.get('appUpdate:relaunch')!({});
  await new Promise((r) => setImmediate(r));
  return { res, app: app.c, daemon: daemon.c };
}

test('F1: the desktop « Relancer » of an attached app relaunches THE APP — the daemon unit is not restarted', async () => {
  const r = await clickRelancer(true);
  assert.deepEqual(r.res, { ok: true });
  assert.deepEqual([r.app.exec, r.app.quits], [1, 1], 'the app execs the installed file and quits');
  assert.equal(r.daemon.unit, 0, 'the daemon is untouched');
  assert.deepEqual([r.daemon.exec, r.daemon.quits], [0, 0]);
});

test('F1 (must-FAIL arm): without the app-local override the click is forwarded and the DAEMON restarts its unit, the app stays', async () => {
  const r = await clickRelancer(false);
  assert.equal(r.daemon.unit, 1, 'the forwarded relaunch ran in the daemon');
  assert.deepEqual([r.app.exec, r.app.quits], [0, 0], 'the app was never relaunched');
});

test('F2: the daemon build of the hello reaches the strip through the product wiring — « le daemon tourne encore en v… », cleared when the daemon goes away', () => {
  const files = new Map([['/a/App.AppImage', { ino: 1, size: 10, mtimeMs: 1 }]]);
  const texts = new Map<string, string>();
  const monitor = createAppUpdateMonitor({ path: '/a/App.AppImage', stat: (p) => files.get(p) ?? null, read: (p) => texts.get(p) ?? null, push: () => {} });
  const pushed: AppUpdateState[] = [];
  const strip = createAppStrip({ monitor: () => monitor, push: (s) => pushed.push(s) });
  bindDaemonBuild(strip.setDaemonBuild); // app-update-host does exactly this
  // the daemon (v0.5.400, protocol 1) answers the app's hello; the attach client hands the reply to checkReply, then onDaemonBuild
  const hs = clientHandshake('0.5.999', 4242);
  const reply = serverHandshake('0.5.400', 777)(hs.helloLine()).reply;
  const checked = hs.checkReply(reply);
  assert.equal(checked.ok, true);
  assert.equal(strip.state().kind, 'none', 'nothing installed yet, no daemon known');
  files.set('/a/App.AppImage', { ino: 2, size: 20, mtimeMs: 2 }); // the AppImage replaced; the app already runs … (boot read at monitor creation: still the old file)
  texts.set('/a/App.AppImage.version', '0.5.999 2 20');
  monitor.check();
  pushed.length = 0;
  hs.onDaemonBuild(checked.ok ? checked.build ?? null : null);
  const s = strip.state();
  assert.equal(s.kind === 'installed' && s.version, '0.5.999');
  assert.equal(s.kind === 'installed' && s.daemon, '0.5.400');
  assert.match(appUpdateTitle(s), /0\.5\.999.*daemon.*0\.5\.400/);
  assert.equal(strip.hasDaemon(), true, 'relaunchRole() reads « app »');
  assert.equal(pushed.length, 1, 'the window is told');
  hs.onDaemonBuild(null);
  assert.equal(strip.hasDaemon(), false);
});

test('F2 (must-FAIL arm): an app that never binds the sink keeps a strip blind to the daemon', () => {
  const files = new Map([['/a/App.AppImage', { ino: 1, size: 10, mtimeMs: 1 }]]);
  const monitor = createAppUpdateMonitor({ path: '/a/App.AppImage', stat: (p) => files.get(p) ?? null, read: () => null, push: () => {} });
  const strip = createAppStrip({ monitor: () => monitor, push: () => {} });
  bindDaemonBuild(() => {}); // the unwired product (what the reviewer found)
  clientHandshake('0.5.999', 1).onDaemonBuild('0.5.400');
  assert.equal(strip.hasDaemon(), false);
});

test('index.ts wires it: app-local members override the forwarders, the monitor starts in the client, the daemon\'s own strip push is dropped; both members are HOST methods (so the override is needed)', () => {
  const index = fs.readFileSync(path.join(root, 'src/main/index.ts'), 'utf8');
  assert.match(index, /installForwarders\(ipcMain, fleet, METHOD_IPC_CHANNELS, \{ \.\.\.terminals, \.\.\.appLocal \}\)/);
  assert.match(index, /appLocal[^\n]*appUpdateState: \(\) => appUpdateState\(\), relaunchInstalled: \(\) => relaunchAppAndDaemon\(\{[^\n]*callDaemon: \(\) => link\.call\('relaunchInstalled', \[\]\), relaunchLocal: relaunchInstalled,/);
  assert.match(index, /watchInstalledApp\(\);\n[^\n]*installForwarders/);
  assert.match(index, /if \(DAEMON_PUSH_DROPPED\.includes\(channel\)\) return;/);
  assert.match(index, /stopAppUpdate\(\);\n\s*hostdLink\.close\(\)/);
  assert.deepEqual(DAEMON_PUSH_DROPPED, ['appUpdate:update']);
  for (const m of ['appUpdateState', 'relaunchInstalled']) assert.ok(HOST_API_METHODS.includes(m), `${m} is a host member (forwarded unless overridden)`);
  const host = fs.readFileSync(path.join(root, 'src/main/app-update-host.ts'), 'utf8');
  assert.match(host, /bindDaemonBuild\(setDaemonBuild\)/);
});

test('the REAL table has no channel for relaunchInstalled (registrar-only): the app-local override still takes the click — it rode to the daemon before', async () => {
  const app = relauncher('app'), daemon = relauncher('hostd');
  const ipc = fakeIpc();
  const client = { call: async (m: string) => (m === 'relaunchInstalled' ? daemon.relaunchInstalled() : null) };
  installForwarders(ipc, client, { listWorkspaces: 'workspaces:list' }, { relaunchInstalled: () => app.relaunchInstalled() });
  await ipc.handlers.get('appUpdate:relaunch')!({});
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([app.c.exec, app.c.quits, daemon.c.unit], [1, 1, 0]);
});

test('relaunchAppAndDaemon: with an update the daemon is asked FIRST, then the app relaunches; with none only the local answer', async () => {
  const seq: string[] = [];
  const mk = (kind: AppUpdateState['kind'], fail = false) => relaunchAppAndDaemon({
    updateKind: () => kind,
    callDaemon: async () => { seq.push('daemon'); if (fail) throw new Error('gone'); },
    relaunchLocal: () => { seq.push('app'); return { ok: true }; },
    log: () => {},
  });
  assert.deepEqual(await mk('installed'), { ok: true });
  assert.deepEqual(seq.splice(0), ['daemon', 'app']);
  await mk('installed', true);
  assert.deepEqual(seq.splice(0), ['daemon', 'app'], 'a daemon that does not answer never blocks the app relaunch');
  await mk('none');
  assert.deepEqual(seq.splice(0), ['app']);
});
