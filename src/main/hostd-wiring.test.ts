// #457 — how index.ts wires the two roles (source-level pins; the transport itself is driven in hostd-transport.test.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');
const index = fs.readFileSync(path.join(root, 'src/main/index.ts'), 'utf8');

test('#457 — the daemon role captures ipcMain BEFORE the first registration and serves it after the hooks server', () => {
  const capture = index.indexOf("process.env.ORCHESTRA_ROLE === 'hostd' ? captureIpcHandle(ipcMain)");
  const firstHandle = index.indexOf('ipcMain.handle(channel');
  assert.ok(capture > 0 && firstHandle > 0 && capture < firstHandle, 'capture is installed before the handle() wrapper registers');
  assert.match(index, /await startHooksServer\(\);[\s\S]{0,400}if \(hostdIpc\) await startHostdAttachServer\(hostdIpc\.handlers\)/);
  assert.match(index, /void stopHostdAttachServer\(\)/);
});

test('#457 — an app with a daemon behind its socket is a CLIENT: no single-instance lock of its own, no host boot, forwarded channels, quit touches nothing host-side', () => {
  assert.match(index, /if \(!maybeClient && !app\.requestSingleInstanceLock\(\)\)/);
  assert.match(index, /hostdLink = await attachHostdClient\(/);
  const clientBranch = index.slice(index.indexOf('if (hostdLink) {\n      try {\n        await createClientWindow'), index.indexOf('checkDependencies().catch') );
  assert.match(clientBranch, /return;/, 'the client returns before createMainWindow / startHostServices');
  assert.doesNotMatch(clientBranch, /createMainWindow|store\.load|startHooksServer/);
  assert.match(index, /if \(hostdLink\) hostdLink\.close\(\);\n\s*else shutdownSubsystems\(\);/g);
  const fn = index.slice(index.indexOf('async function createClientWindow'), index.indexOf('function getMainWindow'));
  assert.match(fn, /installForwarders\(ipcMain, link, METHOD_IPC_CHANNELS\)/);
  assert.match(fn, /link\.onPush\(\(channel, args\) => \{[\s\S]{0,500}runHostOpen\([\s\S]{0,400}send\(channel, \.\.\.args\);/);
  assert.match(fn, /webContents\.reload\(\)/, 'a reattach reloads the window so every slice is re-pulled');
  assert.doesNotMatch(fn, /store\.|startHooksServer|initBus/);
});

test('#457 — a refused attach tells the human and exits; a stale socket file falls back to hosting', () => {
  assert.match(index, /e\.reason === 'refused'[\s\S]{0,200}dialog\.showErrorBox\('Orchestra', e\.message\)[\s\S]{0,60}app\.exit\(0\)/);
  assert.match(index, /no daemon behind \$\{hostdSocket\}[\s\S]{0,200}requestSingleInstanceLock/);
});
