// #845 (B9, spec #448) — the host pieces the fanout loop relies on must run in a WINDOWLESS host (the daemon): none of them may need a window, an attached UI or Electron's own surface, and the reaper is started once
// per host process by the host path. Pinned by source (these modules import the store / Electron seam: not loadable under plain node --test); the behaviour is driven by `pnpm run test:fanout-hostd` (scripts/e2e-fanout-hostd.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string): string => fs.readFileSync(path.join(import.meta.dirname, rel), 'utf8');
const code = (rel: string): string => read(rel).split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

// the loop's host side: its host ops, the no-agent command's start / restart / vouch, the Reprise + its resume turn, the order delivery
const LOOP_HOST_MODULES = ['fanout-acceptance-wiring.ts', 'noagent.ts', 'noagent-runner.ts', 'restart-workspace.ts', 'pause-reprise.ts', 'pause-journal.ts', 'session-identity-host.ts', 'sdk-delivery.ts'];

test('W1 no module of the loop\'s host side needs a window: no electron import, no BrowserWindow / mainWindow, no attached-UI or focus read', () => {
  for (const f of LOOP_HOST_MODULES) {
    const src = code(f);
    assert.doesNotMatch(src, /from 'electron'/, `${f} imports electron`);
    assert.doesNotMatch(src, /\b(BrowserWindow|mainWindow|getMainWindow|webContents)\b/, `${f} reaches a window`);
    assert.doesNotMatch(src, /platform\.(hasAttachedUi|canBroadcast|isFocused)\(/, `${f} asks whether a UI is attached`);
  }
});

test('W2 the Reprise\'s resume turn (#756) goes through the Réveil\'s own delivery + Admission, never a renderer call', () => {
  const host = code('pause-trap-host.ts');
  const turn = host.slice(host.indexOf('resumeTurn: async'), host.indexOf('resumeTurn: async') + 900);
  assert.match(turn, /sdkStartAndDeliver\(wsId, text\)/);
  assert.match(turn, /wakeHeldForMemory\(/);
  assert.doesNotMatch(turn, /platform\.|ipcMain|mainWindow/);
  const order = code('fanout-acceptance-wiring.ts');
  assert.match(order, /deliverOrder: deliverOrderNow/);
  assert.match(order, /async function deliverOrderNow[\s\S]{0,400}sdkStartAndDeliver\(id, text\)/);
});

test('W3 `/noagent/start` is a plain host route: the runner takes the host\'s socket + session-key registry, nothing of a window', () => {
  const na = code('noagent.ts');
  assert.match(na, /sock: \(\) => getHookSocketPath\(\)/);
  assert.match(na, /registerKey: registerSessionKey/);
  assert.match(code('hooks-server.ts'), /route === '\/noagent\/start'[\s\S]{0,400}dispatchNoAgentStart\(msg\)/);
  assert.match(code('restart-workspace.ts'), /noAgent === true\) return restartNoAgent\(ws, fresh, \(wid\) => dispatchNoAgentStart\(\{ id: wid \}\)\)/);
});

test('W4 the dead-loop reaper: exported once, idempotent (a second start is a no-op), stoppable, and the host\'s bus boot block starts it', () => {
  const w = code('fanout-acceptance-wiring.ts');
  assert.match(w, /export function startFanoutLoopReaper\(\): void \{\n\s*if \(reaperTimer\) return;/);
  assert.match(w, /export function stopFanoutLoopReaper\(\): void/);
  assert.match(code('host-services.ts'), /import \{ startFanoutLoopReaper \} from '\.\/fanout-acceptance-wiring\.ts'/);
  assert.match(code('host-services.ts'), /try \{ startFanoutLoopReaper\(\); \}/);
  assert.match(code('host-services.ts'), /startPauseTrap\(pauseTrapDeps\)/);
});
