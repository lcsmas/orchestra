import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { APP_TERMINALS_REPORT, appTerminalLive, appTerminalsHostMethods, bindTerminalReports, clearAppTerminals } from './hostd-app-terminals.ts';

const report = (ids: unknown) => appTerminalsHostMethods().find(([m]) => m === APP_TERMINALS_REPORT)![1](null, ids);

test('#960 a report REPLACES the daemon\'s view of the app\'s terminals and a detach forgets it', async () => {
  await report(['ws-1:run', 'ws-2:nvim']);
  assert.equal(appTerminalLive('ws-1:run'), true);
  await report(['ws-2:nvim']); // ws-1's Run script ended
  assert.equal(appTerminalLive('ws-1:run'), false, 'a missed exit heals on the next report');
  assert.equal(appTerminalLive('ws-2:nvim'), true);
  clearAppTerminals();
  assert.equal(appTerminalLive('ws-2:nvim'), false);
  await assert.rejects(Promise.resolve(report('ws-1:run')), /list of ids/);
});

test('#960 the app reports at bind, on every PTY change, and a failing call never throws', async () => {
  const calls: string[][] = [];
  let ids = ['ws-1:run'];
  let fire = () => {};
  let fail = false;
  const b = bindTerminalReports(async (m, a) => { calls.push(a[0] as string[]); assert.equal(m, APP_TERMINALS_REPORT); if (fail) throw new Error('link down'); }, (cb) => { fire = cb; return () => { fire = () => {}; }; }, () => ids);
  assert.deepEqual(calls, [['ws-1:run']]);
  ids = [];
  fire();
  fail = true;
  fire();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, [['ws-1:run'], [], []]);
  b.stop();
});

test('#960 wiring: the Veille asks the app\'s terminals too, the app reports them, the daemon forgets them on detach', () => {
  const read = (f: string) => fs.readFileSync(path.join(import.meta.dirname, f), 'utf8');
  assert.match(read('hibernation.ts'), /isRunning\(`\$\{ws\.id\}:run`\) \|\| appTerminalLive\(`\$\{ws\.id\}:run`\)/);
  assert.match(read('index.ts'), /bindTerminalReports\(/);
  assert.match(read('hostd-host.ts'), /appTerminalsHostMethods\(\)/);
  assert.match(read('hostd-host.ts'), /clearAppTerminals\(\)/);
});
