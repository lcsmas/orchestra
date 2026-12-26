// #1045 — the store's own promises to its later callers (window, phone, mécanismes, import): never throws, abandons apart, rebuilt apart and never moving countedSince.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURE_GAPS_FILE, FEATURE_STORE_FILE, openFeatureStore, readFeatureRows, recordAbandon, recordUse } from './feature-store.ts';
import { FEATURE_CATALOGUE } from '../shared/feature-catalogue.ts';
import { buildFeatureReport, dayOf, thrownIsRefusal } from '../shared/feature-report.ts';

const DAY = 86_400_000;
const home = () => fs.mkdtempSync(path.join(os.tmpdir(), 'feature-store-'));
const reportOf = (h: string, id: string) => buildFeatureReport(readFeatureRows(h, Date.now()), FEATURE_CATALOGUE, Date.now()).features.find((f) => f.id === id)!;

test('an abandon is counted apart from emplois and outcomes', () => {
  const h = home();
  recordAbandon(h, { feature: 'voice', part: 'voiceStart', source: 'human' });
  const w = reportOf(h, 'voice').windows[7];
  assert.deepEqual([w.abandoned, w.bySource.human.abandoned, w.ok + w.refused + w.failed], [1, 1, 0]);
});

test('windows are 7 / 30 / 90 days, by source and outcome', () => {
  const h = home();
  const at = (days: number, source: 'human' | 'agent', outcome: 'ok' | 'failed') => recordUse(h, { feature: 'bus', part: 'bus send', source, outcome, at: Date.now() - days * DAY, durationMs: 100 });
  at(0, 'human', 'ok');
  at(10, 'agent', 'failed');
  at(60, 'agent', 'ok');
  const row = reportOf(h, 'bus');
  assert.deepEqual([7, 30, 90].map((w) => [row.windows[w as 7].ok, row.windows[w as 7].failed]), [[1, 0], [1, 1], [2, 1]]);
  assert.equal(row.windows[90].bySource.agent.failed, 1);
  assert.equal(row.lastUse, dayOf(Date.now()));
});

test('rebuilt rows are kept apart, carry no outcome or duration, and never move countedSince', () => {
  const h = home();
  openFeatureStore(h).close();
  recordUse(h, { feature: 'bus', part: 'bus send', source: 'agent', rebuilt: true, at: Date.now() - 40 * DAY, outcome: 'ok', durationMs: 5 });
  const row = reportOf(h, 'bus');
  assert.deepEqual([row.windows[90].rebuilt, row.windows[90].ok, row.windows[90].durations.count], [1, 0, 0]);
  assert.equal(row.countedSince, dayOf(Date.now()));
});

test('a doubled median moves the histogram median', () => {
  const h = home();
  for (const [feature, ms] of [['fork', 600], ['rewind', 1200]] as const) recordUse(h, { feature, part: feature === 'fork' ? 'agent fork' : 'agent rewind', source: 'human', durationMs: ms });
  const [a, b] = ['fork', 'rewind'].map((id) => reportOf(h, id).windows[7].durations.medianMs!);
  assert.ok(b / a > 1.8 && b / a < 2.2, `${a} → ${b}`);
});

test('a word the catalogue does not declare is never written', () => {
  const h = home();
  recordUse(h, { feature: 'bus', part: '/home/me/secret', source: 'agent' });
  recordUse(h, { feature: 'my-branch', part: 'bus send', source: 'agent' });
  recordAbandon(h, { feature: 'bus', part: 'secret text', source: 'human' });
  assert.deepEqual(readFeatureRows(h, Date.now()).daily, []);
});

test('never throws: a store that cannot be opened records the day as a gap, once', () => {
  const h = home();
  fs.mkdirSync(path.join(h, FEATURE_STORE_FILE));
  for (let i = 0; i < 3; i++) recordUse(h, { feature: 'bus', part: 'bus send', source: 'human' });
  recordAbandon(h, { feature: 'voice', part: 'voiceStart', source: 'human' });
  assert.equal(fs.readFileSync(path.join(h, FEATURE_GAPS_FILE), 'utf8'), `${dayOf(Date.now())}\n`);
  assert.equal(readFeatureRows(h, Date.now()).unreadable, true);
  const file = path.join(home(), 'a-file');
  fs.writeFileSync(file, '');
  assert.doesNotThrow(() => recordUse(file, { feature: 'bus', part: 'bus send', source: 'human' }));
});

test('a feature nothing counts yet has no countedSince until a real emploi; a rebuilt row starts nothing', () => {
  const h = home();
  openFeatureStore(h).close();
  assert.equal(reportOf(h, 'veille').countedSince, null);
  recordUse(h, { feature: 'veille', part: 'restartAgent', source: 'human', rebuilt: true });
  assert.equal(reportOf(h, 'veille').countedSince, null);
  recordUse(h, { feature: 'veille', part: 'restartAgent', source: 'human' });
  assert.equal(reportOf(h, 'veille').countedSince, dayOf(Date.now()));
});

test('a bad `at` is dropped, never thrown', () => {
  const h = home();
  assert.doesNotThrow(() => recordUse(h, { feature: 'bus', part: 'bus send', source: 'agent', at: NaN }));
  assert.doesNotThrow(() => recordAbandon(h, { feature: 'bus', part: 'bus send', source: 'agent', at: NaN }));
  assert.equal(reportOf(h, 'bus').windows[90].ok, 0);
});

test('a thrown refusal and a breakage are told apart', () => {
  class SeatRefusal extends Error {}
  assert.equal(thrownIsRefusal(new Error('run en pause — orchestra run resume --run x')), true);
  assert.equal(thrownIsRefusal(new SeatRefusal('no seat')), true);
  assert.equal(thrownIsRefusal(Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' })), false);
  assert.equal(thrownIsRefusal(new TypeError('x is not a function')), false);
  assert.equal(thrownIsRefusal(new Error('git worktree add failed: …')), false);
});

test('a test run never writes the default home; outside a test run the same write counts', () => {
  const fakeHome = home();
  const write = (env: NodeJS.ProcessEnv) =>
    execFileSync(process.execPath, ['--no-warnings', '--experimental-strip-types', '--input-type=module', '-e',
      `const { recordUse } = await import(${JSON.stringify(new URL('./feature-store.ts', import.meta.url).href)});
       recordUse(${JSON.stringify(path.join(fakeHome, '.orchestra'))}, { feature: 'bus', part: 'bus send', source: 'human' });`], { env });
  const { NODE_TEST_CONTEXT: _ctx, ORCHESTRA_HOME: _home, ...outside } = process.env;
  write({ ...outside, HOME: fakeHome, NODE_TEST_CONTEXT: 'child-v8' });
  assert.equal(fs.existsSync(path.join(fakeHome, '.orchestra')), false);
  write({ ...outside, HOME: fakeHome });
  assert.equal(reportOf(path.join(fakeHome, '.orchestra'), 'bus').windows[7].ok, 1);
});
