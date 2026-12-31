import test from 'node:test';
import assert from 'node:assert/strict';
import { createFleetLink } from './fleet-link.ts';
import { HostdLinkError, type HostdClient, type HostLinkState } from './hostd-client.ts';
import { HOST_API_METHODS } from '../shared/host-api-split.ts';
import { gateId } from '../shared/machine-routes.ts';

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
    listHumanWaits: () => [{ id: `${prefix}-wait` }],
    busHumanGates: () => ({ gates: [{ id: 1, openedAt: prefix === 'local' ? 2 : 1 }] }),
    vagueMarks: () => ({ rev: 1, marks: [prefix] }),
    pauseOverview: () => ({ available: true, error: null, at: 1, rev: 9, runs: [prefix], controls: {}, byWorkspace: { [`${prefix}1`]: {} } }),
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
  await assert.rejects(link.call('setWorkspaceParent', ['local1', 'far1']), /same machine/);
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
  local.push('pause:update', { available: true, error: null, at: 2, rev: 10, runs: ['new-local'], controls: {}, byWorkspace: {} });
  assert.deepEqual(pushes[0], ['repos:update', [{ path: '/repo', name: 'local-repo' }, { path: 'vps:/other', name: 'o', machine: 'vps' }]]);
  const first = pushes[1][1];
  assert.deepEqual(first.runs, ['new-local', 'far']);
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
