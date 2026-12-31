// #457 — how index.ts wires the two roles over #455/#456's lock decision (source-level pins; the transport itself is driven in hostd-transport.test.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');
const index = fs.readFileSync(path.join(root, 'src/main/index.ts'), 'utf8');
const between = (a: string, b: string): string => index.slice(index.indexOf(a), index.indexOf(b, index.indexOf(a) + 1));

test('#457 — the daemon role captures ipcMain BEFORE it registers the host channels, then serves them once the hooks socket is bound', () => {
  const capture = index.indexOf("ROLE === 'hostd' ? captureIpcHandle(ipcMain)");
  const reg = index.indexOf("if (ROLE === 'hostd') registerHostChannels();");
  assert.ok(capture > 0 && reg > capture, 'capture is installed before registerHostChannels() runs');
  assert.match(index, /await hostdBoot\.bootHostd\(\{ attachHandlers: hostdIpc\?\.handlers \?\? null,/, 'the daemon boot is handed the captured handlers');
  const hostd = fs.readFileSync(path.join(root, 'src/main/hostd.ts'), 'utf8');
  assert.match(hostd, /runHostd\(\{[\s\S]{0,200}afterSocketBound: async \(\) => \{\s*if \(o\.attachHandlers\) await startHostdAttachServer\(o\.attachHandlers\)/);
  assert.match(hostd, /hostdSocketBound\(\)\)\) return;\n\s*await opts\.afterSocketBound\?\.\(\);/, 'the attach server starts only once the hooks socket is ours');
  assert.match(hostd, /void stopHostdAttachServer\(\);\n\s*stopHostServices\(\);/, 'the daemon quit stops the attach server, then every host service');
  // #462: the app registers NO host channel (it forwards them to the daemon); the daemon never registers frontend-only ones
  assert.doesNotMatch(between('function registerFrontend()', 'if (ROLE === \'app\') registerFrontend()'), /registerHostChannels\(\)/);
  const host = between('function registerHostChannels()', 'if (ROLE === \'hostd\') registerHostChannels()');
  for (const must of ['METHOD_IPC_CHANNELS', 'registerBusPaneIpc()', 'registerPauseUiIpc()', 'registerWatchersIpc()', "'bus:setSwitches'", "'bus:resolveHumanGate'"]) assert.ok(host.includes(must), `${must} is a host channel`);
  for (const never of ['initVoice', 'initBrowserPanels', 'registerBlocNavigationIpc', 'dialog:pickDir']) assert.ok(!host.includes(never), `${never} stays frontend-only`);
});

test('#457/#462 — the app ATTACHES to the daemon (started when none runs) and never hosts: no host boot, forwarded channels, quit touches nothing host-side', () => {
  assert.match(index, /const d = ensureDaemonForApp\(\{[\s\S]{0,400}if \(d\.ok\) \{\s*attachAsClient = true;/);
  assert.doesNotMatch(between('const d = ensureDaemonForApp(', "} else {\n    // The windowless host without its lock"), /exitBeforeReady|acquireHostRole/);
  const ready = between("if (ROLE === 'app') {\n        // #462", "hostdBoot = await import('./hostd')");
  assert.match(ready, /if \(!attachAsClient\) \{[\s\S]{0,700}app\.exit\(1\);\s*return;/, 'no daemon (none running, none startable): ONE line, then exit — no hosting fallback');
  assert.match(ready, /hostdLink = await attachHostdClient\(/);
  assert.match(ready, /createClientWindow\(hostdLink\);[\s\S]{0,120}return;/, 'the client returns before the daemon\'s boot');
  assert.doesNotMatch(ready, /createMainWindow|startHostServices|hostPreBoot|bootHostd/);
  assert.match(index, /if \(!hostdLink\) shutdownSubsystems\(\)/);
  assert.match(index, /if \(hostdLink\) \{\n\s*stopAppUpdate\(\);\n\s*hostdLink\.close\(\);\n\s*shutdownFrontend\(\);\n\s*\} else shutdownSubsystems\(\)/);
  const at = index.indexOf('async function createClientWindow');
  const fn = index.slice(at, index.indexOf('\n}\n', at));
  // ADR 0021: the window talks to `fleet`, which IS the local link until a Remote machine is configured (fleet-link.test.ts)
  assert.match(fn, /appMachines = createAppMachines\(\{\s*local: link,[\s\S]{0,400}const fleet = appMachines\.link;/);
  assert.match(fn, /installForwarders\(ipcMain, fleet, METHOD_IPC_CHANNELS, \{ \.\.\.terminals, \.\.\.appLocal \}\)/);
  assert.match(fn, /fleet\.onPush\(\(channel, args\) => \{[\s\S]{0,500}runHostOpen\([\s\S]{0,1200}send\(channel, \.\.\.args\);/);
  assert.match(fn, /fleet\.call\(PARKED_METHOD, \[\]\)/, 'parked requests are pulled once the window has loaded');
  assert.match(fn, /webContents\.reload\(\)/, 'a reattach reloads the window so every slice is re-pulled');
  assert.doesNotMatch(fn, /store\.|startHooksServer|initBus|startHostServices/);
});

test('#457 — a refused / unreachable attach tells the human, frees the client lock and exits', () => {
  assert.match(index, /dialog\.showErrorBox\('Orchestra', msg\);\n\s*releaseClientLock\(lockDeps\);\n\s*app\.exit\(0\)/);
});

// #462 — the app holds no host handler, so EVERY channel of the shared table must have an owner in the app: a host member is forwarded by installForwarders, a frontend-only one is registered by
// registerFrontend's loop. A member in neither set would answer « No handler registered » in the window (the in-app copy that used to catch it is gone).
import { HOST_API_METHODS, FRONTEND_ONLY_API_METHODS } from '../shared/host-api-split.ts';
const tableMembers = (): string[] => {
  const src = fs.readFileSync(path.join(root, 'src/main/api-handlers.ts'), 'utf8');
  const body = src.match(/export const METHOD_IPC_CHANNELS[^{]*\{([\s\S]*?)\n\};/)![1];
  return [...body.matchAll(/^\s+(\w+):\s*'[^']+'/gm)].map((m) => m[1]);
};

test('#462 — every member of the shared table is owned in the app: forwarded (host) or registered by registerFrontend (frontend-only)', () => {
  const host = new Set(HOST_API_METHODS), fe = new Set(FRONTEND_ONLY_API_METHODS);
  const orphans = tableMembers().filter((m) => !host.has(m) && !fe.has(m));
  assert.deepEqual(orphans, [], 'a table member that is neither host nor frontend-only has no handler in the app');
  assert.ok(tableMembers().filter((m) => fe.has(m)).length >= 20, 'control: the table carries the frontend-only members the loop must register');
  const reg = between('function registerFrontend()', "if (ROLE === 'app') registerFrontend()");
  assert.match(reg, /for \(const \[method, channel\] of Object\.entries\(METHOD_IPC_CHANNELS\)\) \{\s*if \(!isFrontendOnlyMethod\(method\)\) continue;[\s\S]{0,260}handle\(channel,/, 'registerFrontend registers the frontend-only members of the table');
  assert.doesNotMatch(reg, /isHostMethod|registerHostChannels/, 'and never a host member');
});

test('MUST-FAIL arm: a frontend-only member dropped from the classification, or the registration loop removed, turns the check above red', () => {
  const fe = new Set(FRONTEND_ONLY_API_METHODS.filter((m) => m !== 'browserShow'));
  const host = new Set(HOST_API_METHODS);
  assert.deepEqual(tableMembers().filter((m) => !host.has(m) && !fe.has(m)), ['browserShow'], 'the orphan scan sees a member nobody owns');
  const reg = between('function registerFrontend()', "if (ROLE === 'app') registerFrontend()").replace(/for \(const \[method, channel\][\s\S]*?\n  \}\n/, '');
  assert.doesNotMatch(reg, /isFrontendOnlyMethod/, 'without the loop the registration pin reads red');
});
