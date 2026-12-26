// #1014 — the Avis de fin de boucle, host wiring pinned by source (these modules cannot load under node --test: store / platform seam). The behaviour is src/shared/fanout-end-notice.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = (p: string): string => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const body = (s: string, from: string, len = 1400): string => { const i = s.indexOf(from); assert.ok(i >= 0, `${from} exists`); return s.slice(i, i + len); };

test('the launcher is the Boucle\'s LIVE parent by position (coordinatorOf) — none, archived or deleted is null, never a fallback', () => {
  const h = src('./fanout-end-notice-host.ts');
  const fn = body(h, 'export function launcherOf(', 500);
  assert.match(fn, /coordinatorOf\(ws, \(id\) => store\.getWorkspace\(id\)\)/);
  assert.match(fn, /const parent = ws\?\.noAgent === true \? coordinatorOf\(/, 'only a no-agent workspace is a Boucle: an agent whose own `fanout run` is refused tells its parent nothing');
  assert.match(fn, /return parent && !parent\.archived \? parent\.id : null;/);
});

test('the mail is a `status` filed in the RECIPIENT\'s run, from the Boucle — the ordinary Réveil delivers it (no Relance, no desktop notification)', () => {
  const fn = body(src('./fanout-end-notice-host.ts'), 'export function postEndNotice(', 700);
  assert.match(fn, /send\(db, \{ runId: runIdOf\(ws, \(id\) => store\.getWorkspace\(id\)\), sender, recipient: to, kind: 'status', body \}\);/);
  assert.doesNotMatch(src('./fanout-end-notice-host.ts'), /relance|Notification/i);
});

test('the host\'s acceptance route and its dead-loop reaper both carry the notice (one mark makes it once)', () => {
  const w = src('./fanout-acceptance-wiring.ts');
  assert.match(w, /parentOf: launcherOf, \/\/ #1014/);
  assert.match(body(w, 'export function startFanoutLoopReaper(', 2500), /notice: noticeOf\(endNoticeDeps\(\)\)/);
});

test('archive and delete of a no-agent workspace stop its command through ONE function that tells the launcher — the running state is read BEFORE the stop, and the deletes say `deleted`', () => {
  const n = src('./noagent.ts');
  const fn = body(n, 'export async function stopNoAgentCommand(', 700);
  assert.ok(fn.indexOf('const wasRunning = noAgentRunner().running(id);') > 0 && fn.indexOf('const wasRunning') < fn.indexOf('await noAgentRunner().stop(id);') && fn.indexOf('await noAgentRunner().stop(id);') < fn.indexOf("noticeFanoutLoopStopped(id, by, wasRunning);"));
  const ws = src('./workspaces.ts');
  assert.match(ws, /await stopNoAgentCommand\(ws\.id\); \/\/ #612: its detached command is its only process — an archive stops it/);
  assert.match(ws, /await stopNoAgentCommand\(id, 'deleted'\);/);
  assert.match(ws, /await stopNoAgentCommand\(ws\.id, 'deleted'\);/);
  assert.equal((ws.match(/stopNoAgentCommand\(/g) ?? []).length, 3, 'archive + 2 delete sites');
});
