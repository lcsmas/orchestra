// #612 — the host's reading of a no-agent workspace's files: the log TAIL is bounded, the journal is read INCREMENTALLY (a torn last line waits), titles come from plan-accepted.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JOURNAL_MAX, createNoAgentPaneReader, readTail } from './noagent-pane.ts';
import { LOG_TAIL_BYTES } from '../shared/noagent-pane.ts';

const ID = '11111111-2222-3333-4444-555555555555';
const mk = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'noagent-pane-'));
  fs.mkdirSync(path.join(home, 'noagent'), { recursive: true });
  fs.mkdirSync(path.join(home, 'fanout', ID), { recursive: true });
  return { home, log: path.join(home, 'noagent', `${ID}.log`), ev: path.join(home, 'fanout', ID, 'events.jsonl'), plan: path.join(home, 'fanout', ID, 'plan-accepted.json') };
};
const line = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`;
const rec = { version: 1 as const, pid: 4242, startTicks: 1, startedAt: '2026-12-15T10:00:00.000Z', command: 'orchestra fanout run --tickets A,B' };

test('a plain script: no journal → no board; the log tail has the noise hidden and counted, newest last', async () => {
  const f = mk();
  fs.rmSync(path.join(f.home, 'fanout'), { recursive: true });
  fs.writeFileSync(f.log, ['one', '[1:ERROR:ozone_platform_x11.cc] no display', 'two', 'EGL x', 'three'].join('\n') + '\n');
  const d = await createNoAgentPaneReader(f.home, () => new Date('2026-12-15T12:00:00.000Z')).read(ID, rec, true);
  assert.equal(d.board, null);
  assert.deepEqual(d.log.lines, ['one', 'two', 'three']);
  assert.equal(d.log.hidden, 2);
  assert.deepEqual([d.running, d.command, d.pid, d.startedAt, d.now], [true, rec.command, 4242, rec.startedAt, '2026-12-15T12:00:00.000Z']);
});

test('no log, no record: an empty view, never a throw', async () => {
  const f = mk();
  const d = await createNoAgentPaneReader(f.home).read(ID, null, false);
  assert.deepEqual(d.log, { lines: [], hidden: 0, cut: false });
  assert.deepEqual([d.running, d.command, d.pid], [false, null, null]);
});

test('the log read is a bounded tail: a 3 MB log reads LOG_TAIL_BYTES, cut, and the first partial line is dropped', async () => {
  const f = mk();
  const big = Array.from({ length: 60000 }, (_, i) => `2026-12-15T00:00:00.000Z line ${i}`).join('\n') + '\n';
  assert.ok(big.length > 1_000_000);
  fs.writeFileSync(f.log, big);
  const t = await readTail(f.log);
  assert.ok(t && t.cut && t.text.length <= LOG_TAIL_BYTES);
  const d = await createNoAgentPaneReader(f.home).read(ID, rec, true);
  assert.equal(d.log.cut, true);
  assert.equal(d.log.lines.length, 200);
  assert.equal(d.log.lines[199], '2026-12-15T00:00:00.000Z line 59999');
  assert.ok(d.log.lines.every((l) => / line \d+$/.test(l)), 'no half line');
});

test('the journal is folded incrementally: a torn last line waits for the next refresh, titles come from plan-accepted.json', async () => {
  const f = mk();
  fs.writeFileSync(f.plan, JSON.stringify({ version: 1, tickets: [{ id: 'A', title: 'ticket a' }, { id: 'B', title: 'ticket b' }] }));
  fs.writeFileSync(f.ev, line({ kind: 'plan', reason: 'plan-accepted', tickets: ['A', 'B'], ts: '2026-12-15T10:00:00.000Z' }) + line({ kind: 'start', ticket: 'A', actor: 'aaaaaaaa-0000', ts: '2026-12-15T10:01:00.000Z' }));
  const r = createNoAgentPaneReader(f.home);
  let d = await r.read(ID, rec, true);
  assert.deepEqual(d.board?.rows.map((x) => [x.ticket, x.title, x.state]), [['A', 'ticket a', 'started'], ['B', 'ticket b', 'planned']]);
  const torn = line({ kind: 'merge', ticket: 'A', pr: 5, ts: '2026-12-15T10:05:00.000Z' });
  fs.appendFileSync(f.ev, torn.slice(0, 20));
  d = await r.read(ID, rec, true);
  assert.equal(d.board?.rows.find((x) => x.ticket === 'A')?.state, 'started', 'a half-written line is not read');
  fs.appendFileSync(f.ev, torn.slice(20) + line({ kind: 'pass', pass: 3, ts: '2026-12-15T10:06:00.000Z' }));
  d = await r.read(ID, rec, true);
  const a = d.board?.rows.find((x) => x.ticket === 'A');
  assert.deepEqual([a?.state, a?.pr, d.board?.merged, d.board?.total, d.board?.passes], ['merged', 5, 1, 2, 3]);
});

test('incremental == a fresh full read, and a journal that shrinks (a new run under the same id) is read again from 0', async () => {
  const f = mk();
  const evs = [line({ kind: 'plan', reason: 'plan-accepted', tickets: ['A', 'B', 'C'], ts: '2026-12-15T10:00:00.000Z' }), line({ kind: 'merge', ticket: 'A', pr: 1, ts: '2026-12-15T10:01:00.000Z' }), line({ kind: 'state', ticket: 'B', status: 'nominated', why: 'w', turn: 't', ts: '2026-12-15T10:02:00.000Z' })];
  const r = createNoAgentPaneReader(f.home);
  for (const e of evs) { fs.appendFileSync(f.ev, e); await r.read(ID, rec, true); }
  const inc = (await r.read(ID, rec, true)).board;
  const full = (await createNoAgentPaneReader(f.home).read(ID, rec, true)).board;
  assert.deepEqual(inc, full);
  fs.writeFileSync(f.ev, line({ kind: 'plan', reason: 'plan-accepted', tickets: ['Z'], ts: '2026-12-15T11:00:00.000Z' }));
  assert.deepEqual((await r.read(ID, rec, true)).board?.rows.map((x) => x.ticket), ['Z']);
});

test('an empty or unreadable journal / an unsafe id leaves the plain view', async () => {
  const f = mk();
  fs.writeFileSync(f.ev, '');
  assert.equal((await createNoAgentPaneReader(f.home).read(ID, rec, true)).board, null);
  assert.equal((await createNoAgentPaneReader(f.home).read('../etc', rec, true)).board, null);
  assert.ok(JOURNAL_MAX >= 8 * 1024 * 1024);
});

test('noAgentPane is a HOST method: under the daemon the attached app has no noagent record, and answered null (« Reading the output… » forever)', async () => {
  const { HOST_API_METHODS, FRONTEND_ONLY_API_METHODS } = await import('../shared/host-api-split.ts');
  assert.ok(HOST_API_METHODS.includes('noAgentPane'));
  assert.ok(!FRONTEND_ONLY_API_METHODS.includes('noAgentPane'));
});

test('#977 the phase comes from the run JOURNAL + the live process — not from the log, not from the record', async () => {
  const f = mk();
  const T0 = '2026-12-18T10:00:00.000Z';
  fs.writeFileSync(f.log, 'run over (exit 0): 0 member(s) released\nmerged 3 · parked 0\n'); // a log that LOOKS finished: it must not decide
  fs.writeFileSync(f.ev, line({ kind: 'deferred', phase: 'start', reason: 'conditions', ts: T0, notBefore: '2026-12-21T09:07:00.000Z', afterClosed: [965], since: T0 }) + line({ kind: 'deferred', phase: 'check', reason: 'waiting', ts: T0, dateHeld: false, open: [965] }));
  const r = createNoAgentPaneReader(f.home, () => new Date('2026-12-18T10:05:00.000Z'));
  const live = await r.read(ID, rec, true);
  assert.equal(live.phase?.kind, 'deferred');
  assert.match(live.phase!.text, /^différée — \d\d\/12 \d\d:\d\d \+ #965 fermé$/);
  assert.equal((await r.read(ID, rec, false)).phase?.text, 'arrêtée', 'the process is gone and the journal never said the end');
  // the loop goes on: released, a plan, one merge — the SAME reader (incremental) follows
  fs.appendFileSync(f.ev, line({ kind: 'deferred', phase: 'release', reason: 'conditions-held', ts: T0 }) + line({ kind: 'plan', reason: 'applied', ts: T0, tickets: ['A', 'B'] }) + line({ kind: 'merge', ticket: 'A', ts: T0, pr: 1 }));
  assert.equal((await r.read(ID, rec, true)).phase?.text, 'en cours — 1/2 fusionnés');
  fs.appendFileSync(f.ev, line({ kind: 'end', phase: 'exit', exit: 0, reason: 'all-settled', ts: T0 }));
  assert.equal((await r.read(ID, rec, false)).phase?.text, 'terminée — all-settled');
  // phaseOnly: the sidebar's poll never reads the log
  const lean = await r.read(ID, rec, false, { phaseOnly: true });
  assert.deepEqual(lean.log, { lines: [], hidden: 0, cut: false });
  assert.equal(lean.phase?.text, 'terminée — all-settled');
});

test('#977 a workspace sans agent with no Boucle (a plain script, no journal) has NO phase', async () => {
  const f = mk();
  fs.rmSync(path.join(f.home, 'fanout'), { recursive: true });
  fs.writeFileSync(f.log, 'hello\n');
  const d = await createNoAgentPaneReader(f.home).read(ID, rec, true);
  assert.equal(d.phase, null);
  assert.equal(d.board, null);
});
