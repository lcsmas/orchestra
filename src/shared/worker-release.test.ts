// #350 — the pure Congé rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workerReleaseRefusal, inTurn, isAgentSpawned, launcherOf, liveDescendants } from './worker-release.ts';
import { pinFields } from './naming-policy.ts';
import type { Workspace } from './types.ts';

const ws = (id: string, more: Partial<Workspace> = {}): Workspace => ({ id, branch: id, status: 'idle', ...more }) as Workspace;
const spawned = (id: string, parentId: string, more: Partial<Workspace> = {}): Workspace => ws(id, { parentId, namedByParent: parentId, spawnRole: 'implementer', ...more });
const lookupIn = (all: Workspace[]) => (id: string) => all.find((w) => w.id === id);

test('isAgentSpawned: the spawn marks, never parentId alone', () => {
  assert.equal(isAgentSpawned(spawned('w', 'p')), true);
  assert.equal(isAgentSpawned(spawned('w', 'p', { spawnRole: undefined })), true, 'a pre-#489 record never renamed');
  assert.equal(isAgentSpawned(ws('w', { namedByParent: 'detached' })), true, 'a detached spawn');
  assert.equal(isAgentSpawned(ws('w', { parentId: 'p' })), false, 'human-created, attached under an agent');
  assert.equal(isAgentSpawned(spawned('w', 'p', { spawnRole: undefined, formerBranch: 'old' })), false, 'renamed pre-#489: unknown');
});

test('a parent RENAME of a human-created workspace is no spawn mark; renaming a spawned one keeps the mark', () => {
  const pin = { manual: false, bumpAutoCount: false, namedByParent: 'p' };
  const human = ws('w', { parentId: 'p' });
  assert.equal(isAgentSpawned({ ...human, ...pinFields(human, pin) }), false);
  const agent = spawned('w', 'p');
  assert.equal(isAgentSpawned({ ...agent, ...pinFields(agent, pin) }), true);
});

test('launcherOf / workerReleaseRefusal: a live launcher, outside a Boucle, a local spawned worker', () => {
  const lead = ws('lead');
  const gone = ws('gone', { archived: true });
  const boucle = ws('boucle', { parentId: 'lead', noAgent: true });
  const all = [lead, gone, boucle];
  const at = lookupIn(all);
  const why = (w: Workspace | undefined) => workerReleaseRefusal(w, at);
  assert.equal(why(spawned('w', 'lead')), null);
  assert.equal(launcherOf(spawned('w', 'lead'), at), lead);
  assert.match(why(undefined)!, /unknown/);
  assert.match(why(spawned('w', 'lead', { host: { kind: 'sandbox', endpoint: 'ws://x' } }))!, /sandbox/);
  assert.match(why(ws('w', { parentId: 'lead' }))!, /not spawned by an agent/);
  assert.match(why(spawned('w', 'boucle'))!, /member of a Boucle/);
  for (const parent of ['gone', 'missing']) assert.match(why(spawned('w', parent))!, /no live launcher/);
  assert.match(why(ws('w', { namedByParent: 'x' }))!, /no live launcher/);
  assert.match(why(spawned('w', 'lead', { archived: true }))!, /already archived/);
});

test('inTurn: running, waiting on the user, or a queued prompt', () => {
  assert.equal(inTurn(ws('w', { status: 'running' })), true);
  assert.equal(inTurn(ws('w', { status: 'waiting' })), true);
  assert.equal(inTurn(ws('w', { sdkPendingPrompts: ['next'] })), true);
  for (const status of ['idle', 'stopped', 'error'] as const) assert.equal(inTurn(ws('w', { status, sdkPendingPrompts: [] })), false, status);
});

test('liveDescendants: the whole subtree, through an archived one, never looping', () => {
  const all = [ws('a', { parentId: 'c' }), ws('b', { parentId: 'a', archived: true }), ws('c', { parentId: 'b' }), ws('other')];
  assert.deepEqual(liveDescendants('a', all).map((w) => w.id), ['c']);
});
