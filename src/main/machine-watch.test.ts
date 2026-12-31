// The end notice of a loop that runs on another machine (ADR 0021).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decide, lookAt, noticeBody, watchPass, type FarPane, type FarWorkspace, type WatchDeps } from './machine-watch.ts';
import { patchLink, readFamily, setFamily } from './machine-family.ts';
import type { MachineChild } from '../shared/machines.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const AT = Date.parse('2026-12-31T10:00:00Z');
const NOW = AT + 60 * 60_000;
const link = (extra: Partial<MachineChild> = {}): MachineChild => ({ machine: 'vps', childId: 'loop', parentId: 'boss', branch: 'boucle-x', at: AT, ...extra });
const loop: FarWorkspace = { id: 'loop', noAgent: true };
const end = (exit: number | null, at = '2026-12-31T10:30:00Z'): FarPane => ({ running: false, board: { end: { at, exit, merged: 3, parked: exit === 3 ? 1 : 0, reason: exit === 3 ? '#4: review' : '' } } });

test('a loop that ended is told once, with how and where to read more', () => {
  const look = decide(link(), loop, end(3), NOW);
  assert.equal(look.do, 'tell');
  assert.equal(noticeBody(link(), look as never), 'Boucle boucle-x on vps ended: ended with at least one parked ticket: #4: review.\nMerged 3 · parked 1.\nDetail: orchestra --machine vps fanout audit loop');
  assert.equal(decide(link({ told: NOW }), loop, end(3), NOW).do, 'nothing');
});

test('nothing to say while it runs, when it is paused, when its loop died and not yet ended there, or for an agent', () => {
  assert.deepEqual(decide(link({ told: 1 }), loop, { running: true, board: { end: null } }, NOW), { do: 'nothing', patch: { seenRunning: true, told: undefined, quiet: 0 } }, 'running again: a new end to tell');
  assert.equal(decide(link({ seenRunning: true }), loop, end(4), NOW).do, 'nothing', 'a pause is no end');
  assert.equal(decide(link({ seenRunning: true }), loop, { running: false, board: { end: null } }, NOW).do, 'nothing');
  assert.equal(decide(link({ seenRunning: true }), { id: 'loop' }, null, NOW).do, 'nothing', 'an agent');
});

test('an end older than the link, never seen running, is not news: marked without a mail', () => {
  const old = end(0, '2026-12-31T08:00:00Z');
  assert.deepEqual(decide(link(), loop, old, NOW), { do: 'mark', patch: { told: NOW } });
  assert.equal(decide(link({ seenRunning: true }), loop, old, NOW).do, 'tell');
  assert.equal(decide(link(), loop, end(0, '2026-12-31T09:57:00Z'), NOW).do, 'tell', 'within the clocks’ margin');
});

test('a plain command is told after two looks; a loop archived or deleted over there before its end is told', () => {
  const stopped: FarPane = { running: false, startedAt: '2026-12-31T10:00:05Z', board: null };
  assert.deepEqual(decide(link(), loop, stopped, NOW), { do: 'nothing', patch: { quiet: 1 } });
  assert.equal(decide(link({ quiet: 1 }), loop, stopped, NOW).do, 'tell');
  assert.equal(decide(link({ quiet: 1 }), loop, { ...stopped, startedAt: '2026-12-30T00:00:00Z' }, NOW).do, 'mark');
  for (const [entry, word] of [[{ ...loop, archived: true }, 'archived'], [undefined, 'deleted']] as const) {
    const look = decide(link({ seenRunning: true }), entry, null, NOW);
    assert.equal(look.do === 'tell' && look.how, `${word} there before its end`);
    assert.equal(decide(link(), entry, null, NOW).do, 'nothing', 'never seen running: nothing to say');
  }
});

function deps(over: Partial<WatchDeps> & { links0?: MachineChild[] } = {}) {
  const home = path.join(tmp, `h${Math.random().toString(36).slice(2, 8)}`);
  for (const l of over.links0 ?? [link()]) setFamily(home, { machine: l.machine, childId: l.childId, parentId: l.parentId, branch: l.branch });
  const mails: Array<{ to: string; sender: string; body: string }> = [];
  let pane: FarPane = { running: true, board: { end: null } };
  let on = true;
  const d: WatchDeps = {
    machines: () => [{ name: 'vps', ssh: 'u@h' }],
    links: () => readFamily(home),
    parentLive: () => true,
    post: (m) => void mails.push(m),
    patch: (l, p) => patchLink(home, l, p),
    look: async () => (on ? { list: [loop], panes: new Map([['loop', pane]]) } : null),
    now: () => Date.now(),
    ...over,
  };
  return { d, home, mails, set: (p: FarPane) => (pane = p), power: (v: boolean) => (on = v) };
}
const endNow = (): FarPane => end(0, new Date().toISOString());

test('a pass: one mail, to the parent, from the loop — and a machine that is off says nothing until it is back', async () => {
  const t = deps();
  await watchPass(t.d);
  assert.equal(t.mails.length, 0);
  t.power(false);
  t.set(endNow());
  await watchPass(t.d);
  assert.equal(t.mails.length, 0, 'off: nothing told');
  assert.equal(readFamily(t.home)[0].told, undefined);
  t.power(true);
  await watchPass(t.d);
  await watchPass(t.d);
  assert.deepEqual(t.mails.map((m) => [m.to, m.sender]), [['boss', 'loop']]);
});

test('a parent that is not live is told nothing and nothing is marked; a mail that fails is tried again', async () => {
  const away = deps({ parentLive: () => false });
  away.set(endNow());
  await watchPass(away.d);
  assert.equal(away.mails.length, 0);
  assert.equal(readFamily(away.home)[0].told, undefined);
  let fail = true;
  const mails: string[] = [];
  const t = deps({ post: (m) => (fail ? (() => { throw new Error('bus closed'); })() : void mails.push(m.to)) });
  t.set(endNow());
  await watchPass(t.d);
  assert.equal(readFamily(t.home)[0].told, undefined, 'not marked');
  fail = false;
  await watchPass(t.d);
  assert.deepEqual(mails, ['boss']);
});

test('no link: no machine is asked', async () => {
  let asked = 0;
  await watchPass(deps({ links0: [], look: async () => (asked++, null) }).d);
  assert.equal(asked, 0);
});

test('one ssh per machine: the list, then one state per linked workspace', async () => {
  const bin = path.join(tmp, 'orchestra-home/bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'orchestra'), `#!/bin/sh\ncase "$2" in list) echo '[{"id":"a","noAgent":true}]' ;; output) [ "$3" = a ] && echo '{"running":true}' || exit 1 ;; esac\n`, { mode: 0o755 });
  const ssh = path.join(tmp, 'ssh');
  fs.writeFileSync(ssh, `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift 2\nexec sh -c "$1"\n`, { mode: 0o755 });
  const seen = await lookAt({ name: 'vps', ssh: 'u@h', home: path.join(tmp, 'orchestra-home') }, ['a', 'b', "x'; rm -rf /"], ssh);
  assert.deepEqual(seen!.list, [{ id: 'a', noAgent: true }]);
  assert.deepEqual([...seen!.panes], [['a', { running: true }], ['b', null]], 'an id that is not one is never put on the command line');
  assert.equal(await lookAt({ name: 'vps', ssh: 'u@h', home: '/nowhere' }, ['a'], ssh), null, 'no answer');
});
