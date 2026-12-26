import test from 'node:test';
import assert from 'node:assert/strict';
import { STORY_MAX, emptyStory, foldStory, waitTree } from './fanout-loop-story.ts';

const at = (sec: number): string => new Date(Date.UTC(2026, 11, 25, 18, 0, sec)).toISOString();
const fold = (...evs: Array<[number, Record<string, unknown>]>) => { const s = emptyStory(); for (const [t, e] of evs) foldStory(s, { ...e, ts: at(t) }); return s; };
const said = (s: ReturnType<typeof fold>) => s.items.map((x) => [x.tickets.join(','), x.text]);
const A = { ticket: '1' };

test('a pass that changes nothing says nothing: pass, skip, state, the same head journaled again', () => {
  const s = fold(
    [0, { kind: 'nominate', reason: 'implementer-nominated', head: 'aaaaaaaaaaaa', ...A }],
    [60, { kind: 'pass', pass: 1 }], [61, { kind: 'skip', reason: 'no-pr', ...A }], [62, { kind: 'state', status: 'started', ...A }],
    [63, { kind: 'head', reason: 'new-head', head: 'aaaaaaaaaaaa', ...A }], [64, { kind: 'nominate', reason: 'nominated', head: 'aaaaaaaaaaaa', ...A }],
    [120, { kind: 'head', reason: 'new-head', head: 'bbbbbbbbbbbb', ...A }],
  );
  assert.deepEqual(said(s), [['1', 'first version handed in'], ['1', 'new version pushed']]);
});

test('the same thing at the same moment is one line for all its tickets; later it is another line', () => {
  const s = fold([0, { kind: 'start', reason: 'first-start', ...A }], [1, { kind: 'start', reason: 'first-start', ticket: '2' }], [40, { kind: 'start', reason: 'first-start', ticket: '3' }]);
  assert.deepEqual(said(s), [['1,2', 'work started'], ['3', 'work started']]);
});

test('a crash, the start after it, agents that could not start then work again (once)', () => {
  const s = fold(
    [0, { kind: 'merge', pr: 9, pass: 40, ...A }],
    [10, { kind: 'end', phase: 'release', reason: 'crashed: unknown field "notice" in ticket 1160: ci', pass: null }],
    [100, { kind: 'error', reason: 'start-failed', error: 'refusing to spawn: (run 433315bc-9cc8-4550-9d0b-dde17d9fc2b5 is closed). The agent was NOT started.', pass: 1, ticket: '2' }],
    [200, { kind: 'choice', ticket: '2', pass: null }], [220, { kind: 'choice', ticket: '2', pass: null }],
  );
  assert.deepEqual(s.items.map((x) => [x.text, x.tone, x.detail]), [
    ['merged (PR #9)', 'ok', undefined],
    ['The Boucle crashed', 'bad', 'unknown field "notice" in ticket 1160: ci'],
    ['The Boucle was started again', '', undefined],
    ['its agent could not start', 'bad', 'refusing to spawn: (run 433315bc is closed)'],
    ['its agent is at work again', '', undefined],
  ]);
});

test('a verdict, a red, a park and the end read as sentences with their detail', () => {
  const s = fold(
    [0, { kind: 'record', verdict: 'changes-requested', blocking: 1, major: 0, minor: 3, ...A }],
    [20, { kind: 'order', order: 'ci', reason: 'ci-red-early', checks: ['rigs (group 3)'], ...A }],
    [40, { kind: 'order', order: 'ci', reason: 'ci-red-rerunning', ...A }], // told with the re-run: not a failure yet
    [60, { kind: 'park', reason: 'deadline', ...A }], [80, { kind: 'reopen', reason: 'refused', ...A }],
    [100, { kind: 'end', phase: 'settled', parked: 1 }], [101, { kind: 'end', phase: 'exit', reason: 'all-settled', exit: 1 }],
  );
  assert.deepEqual(s.items.map((x) => [x.text, x.detail]), [
    ['the reviewer asks for changes', '1 blocking, 3 minor'], ['tests failed, back to its agent', 'rigs (group 3)'],
    ['parked: a person must decide', 'no progress before its deadline'], ['The Boucle finished, 1 ticket parked', undefined],
  ]);
});

test('a fresh state forgets the old story; the list is bounded; an unreadable time is ignored', () => {
  assert.deepEqual(said(fold([0, { kind: 'drop', ...A }], [20, { kind: 'plan', reason: 'state-initialised' }])), []);
  const s = emptyStory();
  for (let i = 0; i < STORY_MAX + 5; i++) foldStory(s, { kind: 'merge', pr: i + 1, ticket: String(i), ts: at(i * 20) });
  assert.equal(s.items.length, STORY_MAX);
  assert.equal(s.items[0].text, 'merged (PR #6)');
  foldStory(s, { kind: 'merge', ticket: 'x', ts: 'nope' });
  assert.equal(s.items.length, STORY_MAX);
});

test('waitTree: who holds the others up first, every open ticket once, circles included', () => {
  const r = (ticket: string, waitsFor: string[] = [], state = 'waiting') => ({ ticket, waitsFor, state });
  const shape = (rows: ReturnType<typeof r>[]) => waitTree(rows).map((n) => `${n.depth}:${n.row.ticket}`);
  assert.deepEqual(shape([r('c', ['b']), r('b', ['a']), r('a', [], 'coding'), r('d', ['a', 'b']), r('m', [], 'merged')]), ['0:a', '1:b', '2:c', '2:d']);
  assert.deepEqual(shape([r('x', ['m']), r('m', [], 'merged')]), ['0:x']);
  assert.deepEqual(shape([r('p', ['q']), r('q', ['p'])]), ['0:p', '1:q']);
});
