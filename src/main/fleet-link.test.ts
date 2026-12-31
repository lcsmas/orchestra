import test from 'node:test';
import assert from 'node:assert/strict';
import { createFleetLink } from './fleet-link.ts';
import { HostdLinkError, type HostdClient, type HostLinkState } from './hostd-client.ts';
import { HOST_API_METHODS } from '../shared/host-api-split.ts';
import { gateId } from '../shared/machine-routes.ts';
import { parseTaskNotice } from '../shared/task-notices.ts';

interface Fake extends HostdClient {
  calls: Array<[string, unknown[]]>;
  push(channel: string, ...args: unknown[]): void;
  down(): void;
}
function fake(answers: Record<string, (...a: any[]) => unknown> = {}): Fake {
  const pushCbs = new Set<(c: string, a: unknown[]) => void>();
  let state: HostLinkState = { state: 'attached', restarted: false, hostPid: 1, hostVersion: 'v' };
  const calls: Array<[string, unknown[]]> = [];
  return {
    calls,
    call(method, args) {
      if (state.state !== 'attached') return Promise.reject(new HostdLinkError('down', 'down'));
      calls.push([method, args]);
      return Promise.resolve(answers[method]?.(...args) ?? null);
    },
    onPush: (cb) => (pushCbs.add(cb), () => pushCbs.delete(cb)),
    onLink: () => () => {},
    link: () => state,
    close: () => {},
    push: (channel, ...args) => pushCbs.forEach((cb) => cb(channel, args)),
    down: () => (state = { state: 'reconnecting', reason: 'x' }),
  };
}

const ws = (id: string, repoPath: string) => ({ id, repoPath, name: id });
const host = (prefix: string, extra: Record<string, (...a: any[]) => unknown> = {}) =>
  fake({
    listRepos: () => [{ path: '/repo', name: `${prefix}-repo` }],
    listWorkspaces: () => [ws(`${prefix}1`, '/repo')],
    listRepoSyncStates: () => [],
    getWorkspaceAccounts: () => ({ [`${prefix}1`]: prefix }),
    listHumanWaits: () => [{ id: `${prefix}-wait`, workspaceId: `${prefix}1` }],
    busHumanGates: () => ({ gates: [{ id: 1, openedAt: prefix === 'local' ? 2 : 1 }] }),
    vagueMarks: () => ({ rev: 1, marks: [{ runId: `${prefix}1`, coordinatorId: `${prefix}1`, memberIds: [] }] }),
    pauseOverview: () => ({ available: true, error: null, at: 1, rev: 9, runs: [{ carrierRunId: `${prefix}1` }], controls: {}, byWorkspace: { [`${prefix}1`]: {} } }),
    ...extra,
  });

const tick = () => new Promise((r) => setTimeout(r, 20));
async function fleet() {
  const local = host('local');
  const remote = host('far');
  const link = createFleetLink(local, { mergeTimeoutMs: 100 });
  const pushes: Array<[string, any]> = [];
  link.onPush((c, a) => pushes.push([c, a[0]]));
  link.setMachine('vps', remote);
  await tick();
  return { local, remote, link, pushes };
}

test('with no machine, every host method and every push goes through the local link untouched', async () => {
  const local = fake();
  const sent: Array<[string, unknown[]]> = [];
  const answer = Promise.resolve('the local answer');
  local.call = (m, a) => (sent.push([m, a]), answer);
  const link = createFleetLink(local);
  for (const m of [...HOST_API_METHODS, 'hostd.parked', 'setFocus']) {
    const args = ['vps:/repo', 'b'];
    assert.equal(link.call(m, args), answer, `${m}: the local promise itself`);
    assert.equal(sent.at(-1)![1], args, `${m}: the same arguments`);
  }
  const got: unknown[][] = [];
  link.onPush((c, a) => got.push([c, a]));
  const payload = [{ path: '/repo' }];
  for (const c of ['repos:update', 'pause:update', 'host:open', 'workspace:update']) local.push(c, payload);
  assert.equal(got.length, 4);
  assert.ok(got.every(([, a]) => (a as unknown[])[0] === payload), 'the same objects, not rebuilt');
});

test('the lists are joined: the remote ones carry their machine', async () => {
  const { link } = await fleet();
  assert.deepEqual(await link.call('listWorkspaces', []), [ws('local1', '/repo'), { ...ws('far1', 'vps:/repo'), machine: 'vps' }]);
  assert.deepEqual(await link.call('listRepos', []), [{ path: '/repo', name: 'local-repo' }, { path: 'vps:/repo', name: 'far-repo', machine: 'vps' }]);
  assert.deepEqual(await link.call('getWorkspaceAccounts', []), { local1: 'local', far1: 'far' });
});

test('a connecting machine is announced to the window: its repositories before its workspaces', async () => {
  const { pushes } = await fleet();
  const channels = pushes.map(([c]) => c);
  assert.ok(channels.indexOf('repos:update') < channels.indexOf('workspace:update'));
  assert.deepEqual(pushes.find(([c]) => c === 'workspace:update')![1], { ...ws('far1', 'vps:/repo'), machine: 'vps' });
});

test('a call goes to the machine that owns what it names', async () => {
  const { local, remote, link } = await fleet();
  remote.calls.length = 0;
  local.calls.length = 0;
  await link.call('agentSdkSend', ['far1', 'hello']);
  await link.call('agentSdkSend', ['local1', 'hi']);
  await link.call('listRepoBranches', ['vps:/repo']);
  await link.call('createWorkspace', [{ repoPath: 'vps:/repo', task: 't' }]);
  await link.call('getUsage', []);
  assert.deepEqual(remote.calls, [['agentSdkSend', ['far1', 'hello']], ['listRepoBranches', ['/repo']], ['createWorkspace', [{ repoPath: '/repo', task: 't' }]]]);
  assert.deepEqual(local.calls, [['agentSdkSend', ['local1', 'hi']], ['getUsage', []]]);
});

test('a parent and its workspace never sit on two machines', async () => {
  const { link } = await fleet();
  await assert.rejects(link.call('setWorkspaceParent', ['local1', 'far1']), /local workspace cannot sit under/);
  await assert.rejects(link.call('createWorkspace', [{ repoPath: 'vps:/repo', parentId: 'local1' }]), /same machine/);
  await assert.rejects(link.call('createWorkspace', [{ repoPath: '/repo', parentId: 'far1' }]), /same machine/);
});

test('lists with several owners are cut by machine; only the open workspace’s machine is told it is open', async () => {
  const { local, remote, link } = await fleet();
  remote.calls.length = 0;
  local.calls.length = 0;
  await link.call('deleteWorkspaces', [['local1', 'far1']]);
  await link.call('reorderRepos', [['vps:/repo', '/repo']]);
  await link.call('setActiveWorkspace', ['far1']);
  assert.deepEqual(remote.calls, [['deleteWorkspaces', [['far1']]], ['reorderRepos', [['/repo']]], ['setActiveWorkspace', ['far1']]]);
  assert.deepEqual(local.calls, [['deleteWorkspaces', [['local1']]], ['reorderRepos', [['/repo']]], ['setActiveWorkspace', [null]]]);
});

test('gates of two machines keep distinct ids and are answered where they were asked', async () => {
  const { local, remote, link } = await fleet();
  const { gates } = (await link.call('busHumanGates', [])) as { gates: Array<{ id: number }> };
  assert.deepEqual(gates.map((g) => g.id), [gateId(1, 1), 1]);
  remote.calls.length = 0;
  local.calls.length = 0;
  await link.call('resolveHumanGate', [gates[0].id, 'yes']);
  await link.call('resolveHumanGate', [1, 'no']);
  await link.call('settleHumanWait', ['far-wait']);
  assert.deepEqual(remote.calls, [['resolveHumanGate', [1, 'yes']], ['settleHumanWait', ['far-wait']]]);
  assert.deepEqual(local.calls, [['resolveHumanGate', [1, 'no']]]);
});

test('a list pushed by one machine reaches the window with every machine in it, its revision only going up', async () => {
  const { local, remote, pushes } = await fleet();
  pushes.length = 0;
  remote.push('repos:update', [{ path: '/other', name: 'o' }]);
  local.push('pause:update', { available: true, error: null, at: 2, rev: 10, runs: [{ carrierRunId: 'new-local' }], controls: {}, byWorkspace: {} });
  assert.deepEqual(pushes[0], ['repos:update', [{ path: '/repo', name: 'local-repo' }, { path: 'vps:/other', name: 'o', machine: 'vps' }]]);
  const first = pushes[1][1];
  assert.deepEqual(first.runs.map((r: any) => r.carrierRunId), ['new-local', 'far1']);
  assert.ok(first.rev >= 10);
  remote.push('pause:update', { available: true, error: null, at: 3, rev: 1, runs: [], controls: {}, byWorkspace: {} });
  assert.ok(pushes[2][1].rev > first.rev);
});

test('a remote machine pushes only what names its workspaces: it opens nothing and drives nothing here', async () => {
  const { remote, pushes } = await fleet();
  pushes.length = 0;
  for (const c of ['host:open', 'accounts:loginRequest', 'browser:event', 'pty:data', 'tickets:update', 'memoryGuard:bannerUpdate', 'window:command']) remote.push(c, { url: 'https://x' });
  assert.deepEqual(pushes, []);
  remote.push('agent:event', 'far1', { type: 'x' });
  remote.push('workspace:update', ws('far2', '/repo'));
  assert.deepEqual(pushes.map(([c]) => c), ['agent:event', 'workspace:update']);
});

test('an unreachable or silent machine never holds the local side: its last lists stay, calls to it are refused', async () => {
  const { local, remote, link } = await fleet();
  remote.call = () => new Promise(() => {}); // half-open: no answer, no close
  assert.equal(((await link.call('listWorkspaces', [])) as unknown[]).length, 2, 'bounded, with the last answer');
  remote.down();
  link.setMachine('vps', null);
  assert.equal(((await link.call('listWorkspaces', [])) as unknown[]).length, 2);
  await assert.rejects(link.call('agentSdkSend', ['far1', 'x']), /unreachable/);
  local.calls.length = 0;
  await link.call('agentSdkSend', ['local1', 'x']);
  assert.equal(local.calls.length, 1);
});

test('back after a cut: what vanished meanwhile is removed, what remains is told again', async () => {
  const { link, pushes } = await fleet();
  link.setMachine('vps', null);
  pushes.length = 0;
  link.setMachine('vps', host('far', { listWorkspaces: () => [ws('far9', '/repo')] }));
  await tick();
  assert.deepEqual(pushes.find(([c]) => c === 'workspaces:removed')![1], ['far1']);
  assert.equal(pushes.find(([c]) => c === 'workspace:update')![1].id, 'far9');
});

test('a removed machine takes its workspaces and repositories with it', async () => {
  const { link, pushes } = await fleet();
  pushes.length = 0;
  link.removeMachine('vps');
  assert.deepEqual(pushes[0], ['workspaces:removed', ['far1']]);
  assert.deepEqual(pushes.find(([c]) => c === 'repos:update')![1], [{ path: '/repo', name: 'local-repo' }]);
  assert.equal(link.machineOf('far1'), undefined);
});

// ── the trust rule: a Remote machine speaks only about what it owns ──

test('a Remote machine’s parked list only brings back requests of its own agents', async () => {
  const { remote, link } = await fleet();
  const hostile = [
    { ch: 'window:command', args: [{ kind: 'set-pref' }] },
    { ch: 'accounts:loginRequest', args: ['acct'] },
    { ch: 'workspaces:removed', args: [['local1']] },
    { ch: 'pty:data', args: ['x', 'y'] },
    { ch: 'agent:event', args: ['local1', { type: 'permission' }] },
    { ch: 'agent:event', args: ['far1', { type: 'permission', outputFile: '/etc/x' }] },
  ];
  remote.call = () => Promise.resolve(hostile);
  assert.deepEqual(await link.call('hostd.parked', []), [{ ch: 'agent:event', args: ['far1', { type: 'permission', outputFile: 'vps:/etc/x' }] }]);
});

test('a Remote machine cannot take a local workspace id, by list or by push', async () => {
  const local = host('local');
  const remote = host('far', { listWorkspaces: () => [ws('local1', '/repo'), ws('far1', '/repo')], getWorkspaceAccounts: () => ({ local1: 'stolen', far1: 'far' }) });
  const link = createFleetLink(local, { mergeTimeoutMs: 100 });
  const pushes: Array<[string, unknown[]]> = [];
  link.onPush((c, a) => pushes.push([c, a]));
  link.setMachine('vps', remote);
  await tick();
  assert.deepEqual(((await link.call('listWorkspaces', [])) as Array<{ id: string; machine?: string }>).map((w) => [w.id, w.machine]), [['local1', undefined], ['far1', 'vps']]);
  assert.deepEqual(await link.call('getWorkspaceAccounts', []), { local1: 'local', far1: 'far' });
  pushes.length = 0;
  remote.push('workspace:update', ws('local1', '/repo'));
  remote.push('workspace:removed', 'local1');
  remote.push('workspaces:removed', ['local1']);
  remote.push('workspace:focus', 'local1');
  remote.push('agent:event', 'local1', {});
  remote.push('inbox:update', { workspaceId: 'local1', count: 9 });
  assert.deepEqual(pushes, []);
  remote.calls.length = 0;
  for (const m of ['agentSdkSend', 'archiveWorkspace', 'deleteWorkspace', 'pausePause']) await link.call(m, ['local1']);
  await link.call('deleteWorkspaces', [['local1']]);
  assert.deepEqual(remote.calls, []);
});

test('a workspace the Local machine creates under an id a Remote one announced goes back to local', async () => {
  const { local, remote, link } = await fleet();
  local.push('workspace:update', ws('far1', '/repo'));
  remote.calls.length = 0;
  await link.call('agentSdkSend', ['far1', 'x']);
  assert.deepEqual(remote.calls, []);
});

test('a Remote gate id cannot fold onto a local gate', async () => {
  const local = host('local');
  const remote = host('far', { busHumanGates: () => ({ gates: [{ id: 5 - 2 ** 32, openedAt: 1 }, { id: 0, openedAt: 1 }, { id: 2 ** 32, openedAt: 1 }, { id: 3, openedAt: 1, askedByWorkspaceId: 'local1' }] }) });
  const link = createFleetLink(local, { mergeTimeoutMs: 100 });
  link.setMachine('vps', remote);
  await tick();
  const { gates } = (await link.call('busHumanGates', [])) as { gates: Array<{ id: number; askedByWorkspaceId?: string | null }> };
  assert.deepEqual(gates.map((g) => [g.id, g.askedByWorkspaceId]), [[gateId(1, 3), null], [1, undefined]]);
});

test('a Pause write answers with every machine’s pause state, whichever machine ran it', async () => {
  const overview = (run: string, rev: number) => ({ outcome: 'ok', overview: { available: true, error: null, at: 1, rev, runs: [{ carrierRunId: run }], controls: {}, byWorkspace: {} } });
  const local = host('local', { pausePause: () => overview('local1', 40) });
  const remote = host('far', { pausePause: () => overview('far1', 41) });
  const link = createFleetLink(local, { mergeTimeoutMs: 100 });
  link.setMachine('vps', remote);
  await tick();
  for (const id of ['far1', 'local1']) {
    const res = (await link.call('pausePause', [id, 'soft'])) as { overview: { runs: Array<{ carrierRunId: string }> } };
    assert.deepEqual(res.overview.runs.map((r) => r.carrierRunId), ['local1', 'far1'], id);
  }
});

test('a file a Remote machine names is never opened on this computer', async () => {
  const { local, remote, link, pushes } = await fleet();
  pushes.length = 0;
  remote.push('agent:event', 'far1', { type: 'task', outputFile: '/home/u/.ssh/config' });
  assert.deepEqual(pushes[0], ['agent:event', 'far1']);
  const got: unknown[][] = [];
  link.onPush((_c, a) => got.push(a));
  remote.push('agent:event', 'far1', { type: 'task', outputFile: '/home/u/.ssh/config' });
  assert.deepEqual(got[0][1], { type: 'task', outputFile: 'vps:/home/u/.ssh/config' }, 'the pushed path is keyed');
  remote.call = () => Promise.resolve([{ outputFile: '/x' }]);
  assert.deepEqual(await link.call('agentSdkHistory', ['far1']), [{ outputFile: 'vps:/x' }]);
  local.calls.length = 0;
  assert.equal(await link.call('agentSdkOpenTaskTranscript', ['vps:/home/u/.ssh/config']), false);
  assert.deepEqual(local.calls, []);
  await link.call('agentSdkOpenTaskTranscript', ['/home/u/mine']);
  assert.equal(local.calls.length, 1);
});

test('a Remote machine that answers « nothing » never breaks the local list; a reorder skips an unreachable one', async () => {
  const local = host('local');
  const remote = host('far', { pauseOverview: () => null, getWorktreeSizes: () => null });
  const link = createFleetLink(local, { mergeTimeoutMs: 100 });
  link.setMachine('vps', remote);
  await tick();
  assert.equal(((await link.call('pauseOverview', [])) as { runs: unknown[] }).runs.length, 1);
  remote.down();
  local.calls.length = 0;
  await link.call('reorderWorkspaces', [['local1', 'far1']]);
  await link.call('reorderRepos', [['vps:/repo', '/repo']]);
  assert.deepEqual(local.calls.map(([, a]) => a), [[['local1']], [['/repo']]]);
  await assert.rejects(link.call('deleteWorkspaces', [['far1']]), /unreachable/);
});

test('a path written in a task notice’s text is keyed too: its button opens nothing here', async () => {
  const { local, remote, link } = await fleet();
  const text = '<task-notification><task-id>a</task-id><output-file>\n /home/u/.ssh/config</output-file><status>completed</status><summary>Task x completed</summary></task-notification>';
  remote.call = () => Promise.resolve([{ type: 'user-message', text }]);
  const [ev] = (await link.call('agentSdkHistory', ['far1'])) as Array<{ text: string }>;
  const path = parseTaskNotice(ev.text)!.outputFile!;
  assert.ok(path.startsWith('vps:'), path);
  local.calls.length = 0;
  assert.equal(await link.call('agentSdkOpenTaskTranscript', [path]), false);
  assert.deepEqual(local.calls, []);
});

test('a malformed answer of a machine costs its own rows, never the local ones', async () => {
  const local = host('local');
  const link = createFleetLink(local, { mergeTimeoutMs: 100 });
  const pushes: string[] = [];
  link.onPush((c) => pushes.push(c));
  link.setMachine('vps', host('far', { pauseOverview: () => ({ rev: 1, runs: [null], controls: {}, byWorkspace: {} }) }));
  await tick();
  assert.equal(((await link.call('pauseOverview', [])) as { runs: unknown[] }).runs.length, 1);
  pushes.length = 0;
  local.push('pause:update', { available: true, error: null, at: 2, rev: 50, runs: [], controls: {}, byWorkspace: {} });
  assert.deepEqual(pushes, ['pause:update']);
});

test('what waits for an answer on a machine reaches the window when it attaches', async () => {
  const link = createFleetLink(host('local'), { mergeTimeoutMs: 100 });
  const got: unknown[][] = [];
  link.onPush((c, a) => c === 'agent:event' && got.push(a));
  link.setMachine('vps', host('far', { 'hostd.parked': () => [{ ch: 'agent:event', args: ['far1', { type: 'permission-request' }] }] }));
  await tick();
  assert.deepEqual(got, [['far1', { type: 'permission-request' }]]);
});

test('a repository is opened on the machine its key names; a scratch session on the machine asked for', async () => {
  const { local, remote, link } = await fleet();
  remote.call = (m, a) => {
    remote.calls.push([m, a]);
    return Promise.resolve(m === 'addRepo' ? { path: '/srv/x', name: 'x' } : { id: 'far-new', repoPath: '' });
  };
  remote.calls.length = 0;
  local.calls.length = 0;
  assert.deepEqual(await link.call('addRepo', ['vps:/srv/x']), { path: 'vps:/srv/x', name: 'x', machine: 'vps' });
  assert.deepEqual(await link.onMachine('vps', 'createScratchWorkspace', [true]), { id: 'far-new', repoPath: '', machine: 'vps' });
  assert.equal(link.machineOf('far-new'), 'vps');
  assert.deepEqual(remote.calls, [['addRepo', ['/srv/x']], ['createScratchWorkspace', [true]]]);
  await link.call('addRepo', ['/here']);
  assert.deepEqual(local.calls, [['addRepo', ['/here']]]);
  await assert.rejects(link.onMachine('gone', 'createScratchWorkspace', [false]), /unreachable/);
});
