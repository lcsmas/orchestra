import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (p: string) => fs.readFileSync(path.join(import.meta.dirname, '../..', p), 'utf8');

test('« Nouvelle version installée » wiring: channels in lockstep, started + stopped with the app, mounted on every screen', () => {
  const host = read('src/main/app-update-host.ts'), preload = read('src/preload/index.ts'), index = (read('src/main/index.ts') + '\n' + read('src/main/host-services.ts')), app = read('src/renderer/App.tsx');
  assert.match(host, /APP_UPDATE_PULL_CHANNEL = 'appUpdate:state'/);
  assert.match(host, /APP_UPDATE_PUSH_CHANNEL = 'appUpdate:update'/);
  assert.match(host, /APP_UPDATE_RELAUNCH_CHANNEL = 'appUpdate:relaunch'/);
  assert.match(preload, /appUpdateState: \(\) => ipcRenderer\.invoke\('appUpdate:state'\)/);
  assert.match(preload, /ipcRenderer\.on\('appUpdate:update', listener\)/);
  assert.match(preload, /relaunchInstalled: \(\) => ipcRenderer\.invoke\('appUpdate:relaunch'\)/);
  assert.match(read('src/main/api-handlers.ts'), /\| 'appUpdateState'\s*\| 'relaunchInstalled'/, 'not in the generic served table');
  assert.match(index, /^ {2}registerAppUpdateIpc\(\);/m);
  assert.match(index, /^\s+startAppUpdate\(\);/m);
  assert.match(index, /^\s+stopAppUpdate\(\);/m);
  assert.match(app, /\{loaded && !active && <AppUpdateBanner \/>\}/);
  assert.match(app, /<MemoryBanner \/>\s*<AppUpdateBanner \/>/);
  // the relaunch execs the INSTALLED file after this process is gone — never app.relaunch() (it would re-exec the old mounted binary)
  // (#846: the decision moved to app-relaunch.ts; the host binds the detached sh ↔ relaunchArgv(process.pid, INSTALLED_APP) there)
  assert.match(host, /spawn\('\/bin\/sh', argv, \{ detached: true/);
  assert.match(read('src/main/app-relaunch.ts'), /d\.spawnExec\(relaunchArgv\(d\.pid, d\.target\)\)/);
  assert.match(host, /target: INSTALLED_APP,\s+pid: process\.pid/);
  assert.doesNotMatch(host, /^(?!\s*\/\/)[^\n]*\bapp\.relaunch\(/m, 'no code line calls app.relaunch()');
  assert.match(read('src/main/acces-mobile-routes.ts'), /appUpdate: \{ version: update\.version \}/, 'the phone is told');
});
