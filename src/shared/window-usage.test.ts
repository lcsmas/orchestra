import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { channelMembers, createWindowUsage, instrumentIpc, outcomeOfResult, USAGE_REPORT_CHANNEL, type UsageOutcome } from './window-usage.ts';
import { FRONTEND_ONLY_API_METHODS, HOST_API_METHODS, HOST_REGISTRAR_CHANNELS } from './host-api-split.ts';

// The decision rules alone, with a recording port. The catalogue + store wired for real: src/main/window-usage.wiring.test.ts.
function rig(kinds: Record<string, string> = {}) {
  const emplois: string[] = [];
  const abandons: string[] = [];
  const usage = createWindowUsage({
    partOf: (_s, name) => ({ feature: name, part: name, kind: kinds[name] ?? 'act' }),
    emploi: (x) => emplois.push(`${x.part}:${x.outcome}`),
    abandon: (x) => abandons.push(x.part),
  });
  return { usage, emplois, abandons };
}

test('a background or plumbing call is not an emploi', async () => {
  const { usage, emplois } = rig({ sampleResources: 'background', listWorkspaces: 'plumbing' });
  await usage.call('sampleResources', () => ({}));
  await usage.call('listWorkspaces', () => []);
  assert.deepEqual(emplois, []);
});

test('the call result and throw pass through, and are counted by what they report', async () => {
  const { usage, emplois } = rig();
  assert.equal(await usage.call('createWorkspace', () => 7), 7);
  await assert.rejects(usage.call('switchBranch', () => Promise.reject(new Error('nope'))), /nope/);
  await assert.rejects(usage.call('switchBranch', () => Promise.reject(new Error('Command failed: git switch x'))), /switch/);
  await usage.call('flushQueuedPrompts', () => ({ ok: false, delivered: 0 }));
  await usage.call('voiceStart', () => false);
  assert.deepEqual(emplois, ['createWorkspace:ok', 'switchBranch:refused', 'switchBranch:failed', 'flushQueuedPrompts:refused', 'voiceStart:refused']);
});

test('outcomes of the typed failure shapes', () => {
  const cases: Array<[string, unknown, UsageOutcome]> = [
    ['setBlocHtmlEnabled', false, 'ok'],
    ['pausePause', { outcome: 'paused', explain: null }, 'ok'],
    ['pauseResume', { outcome: 'not-paused', explain: { text: 'x' } }, 'refused'],
    ['pausePause', { outcome: 'bus-unavailable', explain: { text: 'x' } }, 'failed'],
    ['pauseRelease', { result: { error: 'not-paused' }, explain: [] }, 'refused'],
    ['pauseRelease', { result: { error: null }, explain: [] }, 'ok'],
    ['relanceVague', 'sent', 'ok'],
    ['relanceVague', 'held', 'refused'],
    ['relanceVague', 'failed', 'failed'],
    ['releaseAllInboxMessages', { released: 0, remaining: 2, error: 'no session' }, 'failed'],
    ['runClaudeCodeUpdate', { kind: 'failed', error: 'x' }, 'failed'],
    ['createWorkspace', { id: 'w' }, 'ok'],
  ];
  for (const [member, result, want] of cases) assert.equal(outcomeOfResult(member, result), want, `${member} ${JSON.stringify(result)}`);
});

test('a gesture backed by a call is skipped where the catalogue counts the call itself', () => {
  const a = rig({ sampleResources: 'background' });
  a.usage.report([{ kind: 'gesture', name: 'resources-page', at: 1 }]);
  assert.deepEqual(a.emplois, ['sampleResources:ok']);
  const b = rig({ sampleResources: 'act' });
  b.usage.report([{ kind: 'gesture', name: 'resources-page', at: 1 }]);
  assert.deepEqual(b.emplois, []);
});

test('a report only records names of the fixed tables', () => {
  const { usage, emplois, abandons } = rig({ sampleResources: 'background' });
  usage.report([{ kind: 'gesture', name: '/home/x/secret' }, { kind: 'abandon', name: 'toString' }, { kind: 'gesture', name: '__proto__' }, null]);
  usage.report('nope');
  assert.deepEqual([emplois, abandons], [[], []]);
});

test('removing a queued prompt is an abandon only when it removed something', async () => {
  const { usage, abandons } = rig();
  await usage.call('agentSdkQueueRemove', () => true);
  await usage.call('removeQueuedPrompt', () => ({}));
  await usage.call('agentSdkQueueRemove', () => false);
  await usage.call('agentSdkQueueEdit', () => true);
  assert.deepEqual(abandons, ['agentSdkQueueRemove', 'removeQueuedPrompt']);
});

test('a counter that throws never changes the call', async () => {
  const usage = createWindowUsage({ partOf: () => { throw new Error('catalogue'); }, emploi: () => {}, abandon: () => {} });
  assert.equal(await usage.call('createWorkspace', () => 1), 1);
  await usage.call('agentSdkQueueRemove', () => true);
});

test('every registration after instrumentIpc is counted, re-registrations included', async () => {
  const handlers = new Map<string, (event: unknown, ...args: any[]) => unknown>();
  const ipc = { handle: (c: string, fn: (event: unknown, ...args: any[]) => unknown) => void handlers.set(c, fn) };
  const { usage, emplois } = rig();
  instrumentIpc(ipc, usage, () => channelMembers({ createWorkspace: 'workspaces:create' }));
  ipc.handle('workspaces:create', () => 'table');
  ipc.handle('workspaces:create', (_e, x: string) => `forwarded ${x}`); // installForwarders: removeHandler + handle
  assert.equal(await handlers.get('workspaces:create')!(null, 'a'), 'forwarded a');
  assert.deepEqual(emplois, ['createWorkspace:ok']);
  assert.ok(handlers.has(USAGE_REPORT_CHANNEL));
});

test('every channel the preload invokes maps to its member', () => {
  const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  const table = read('../main/api-handlers.ts').split('export const METHOD_IPC_CHANNELS')[1].split('\n};')[0];
  const tableChannels = Object.fromEntries([...table.matchAll(/^\s+(\w+): '([^']+)',/gm)].map((m) => [m[1], m[2]]));
  const members = channelMembers(tableChannels, HOST_REGISTRAR_CHANNELS);
  const invoked = [...read('../preload/index.ts').matchAll(/^\s+(\w+): \([^)]*\) =>\s*(?:\n\s*)?ipcRenderer\.invoke\(\s*'([^']+)'/gm)];
  const known = new Set([...HOST_API_METHODS, ...FRONTEND_ONLY_API_METHODS]);
  assert.ok(invoked.length > 150, `only ${invoked.length} invoke members parsed`);
  for (const [, member, channel] of invoked) {
    if (member === 'reportUsage' || !known.has(member)) continue;
    assert.equal(members.get(channel), member, channel);
  }
});

test('a follow-up call of an act already counted adds no emploi, unless it fails', async () => {
  const { usage, emplois } = rig();
  usage.report([{ kind: 'follow-up', name: 'agentSdkQueueEdit' }, { kind: 'follow-up', name: 'saveAccountApiKey' }, { kind: 'follow-up', name: 'not-a-member' }]);
  await usage.call('agentSdkQueueEdit', () => true);
  await usage.call('agentSdkQueueEdit', () => true);
  await assert.rejects(usage.call('saveAccountApiKey', () => Promise.reject(new Error('x'))));
  assert.deepEqual(emplois, ['agentSdkQueueEdit:ok', 'saveAccountApiKey:refused']);
});

test('a second removal of the same queued prompt is not a second abandon', async () => {
  const { usage, abandons } = rig();
  await usage.call('removeQueuedPrompt', () => ({}), ['w', 'p1']);
  await usage.call('removeQueuedPrompt', () => ({}), ['w', 'p1']);
  await usage.call('removeQueuedPrompt', () => ({}), ['w', 'p2']);
  assert.equal(abandons.length, 2);
});

test('queued prompts dropped by interrupt / clear are one abandon each', async () => {
  const { usage, abandons } = rig();
  await usage.call('agentSdkInterrupt', () => ({ droppedPrompts: 2 }));
  await usage.call('agentSdkClear', () => ({ droppedPrompts: 1 }));
  await usage.call('agentSdkInterrupt', () => ({ droppedPrompts: 0 }));
  assert.equal(abandons.length, 3);
});

test('a forwarded error is classified by the daemon verdict, not by its message', async () => {
  const { usage, emplois } = rig();
  const forwarded = (message: string, failed: boolean) => () => Promise.reject(Object.assign(new Error(message), { failed }));
  await assert.rejects(usage.call('switchBranch', forwarded('spawn git ENOENT', true)));
  await assert.rejects(usage.call('switchBranch', forwarded('the branch failed the naming rule', false)));
  assert.deepEqual(emplois, ['switchBranch:failed', 'switchBranch:refused']);
});
