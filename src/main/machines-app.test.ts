// The app's machine list end to end, against REAL attach servers for both machines (the tunnel is the only stand-in).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAttachServer, type AttachServer } from './hostd-server.ts';
import { attachHostdClient, type HostdClient } from './hostd-client.ts';
import { serverHandshake, clientHandshake } from './hostd-handshake-wiring.ts';
import { createAppMachines, MACHINES_CONFIG_CHANNEL, type AppMachines } from './machines-app.ts';
import { addMachine, readMachines, removeMachine } from './machines-store.ts';
import type { Machine, MachineStatus } from '../shared/machines.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-'));
const open: Array<{ close: () => unknown }> = [];
test.after(async () => {
  for (const o of open.reverse()) await Promise.resolve(o.close()).catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
});
const until = async (f: () => boolean, what: string, ms = 8000) => {
  const t = Date.now();
  while (!f()) {
    if (Date.now() - t > ms) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

interface Host {
  server: AttachServer;
  calls: Array<[string, unknown[]]>;
  push(channel: string, ...args: unknown[]): void;
  machines: Machine[];
  family?: Array<{ machine: string; childId: string; parentId: string }>;
}
let n = 0;
async function host(prefix: string, machines: Machine[] = []): Promise<Host> {
  const calls: Array<[string, unknown[]]> = [];
  let tap: (c: string, a: unknown[]) => void = () => {};
  const h = { calls, machines, push: (c: string, ...a: unknown[]) => tap(c, a) } as Host;
  const answers: Record<string, () => unknown> = {
    listMachines: () => h.machines,
    listMachineFamily: () => h.family ?? [],
    listWorkspaces: () => [{ id: `${prefix}1`, repoPath: '/r' }],
    listRepos: () => [{ path: '/r', name: prefix }],
  };
  const names = ['listMachines', 'listMachineFamily', 'listWorkspaces', 'listRepos', 'listRepoSyncStates', 'getWorkspaceAccounts', 'listHumanWaits', 'busHumanGates', 'vagueMarks', 'pauseOverview', 'setActiveWorkspace', 'setFocus', 'notificationsReady', 'notificationClick', 'agentSdkSend'];
  h.server = await createAttachServer({
    socketPath: path.join(tmp, `${prefix}-${n++}.sock`),
    methods: new Map(names.map((m) => [m, (_e: unknown, ...args: unknown[]) => (calls.push([m, args]), answers[m]?.() ?? null)])),
    hostVersion: '1.0.0',
    answerHello: serverHandshake('1.0.0'),
    subscribe: (t) => ((tap = t), () => {}),
  });
  open.push(h.server);
  return h;
}

async function app(local: Host, remote: Host) {
  const identity = { clientId: 'laptop', since: Date.now() };
  const link: HostdClient = await attachHostdClient({ socketPath: local.server.socketPath, ...clientHandshake('1.0.0', process.pid, undefined, identity) });
  const exits: Array<(why: string) => void> = [];
  const closed = { n: 0 };
  open.push(link);
  const statuses: MachineStatus[][] = [];
  const toasts: string[] = [];
  const clicks: Array<() => void> = [];
  const windowOn: Array<() => void> = [];
  let tunnels = 0;
  const removed = { n: 0 };
  const machines: AppMachines = createAppMachines({
    local: link,
    appVersion: '1.0.0',
    home: tmp,
    identity,
    window: { port: { isFocused: () => true, on: (_e, h) => void windowOn.push(h), reveal: () => {} }, toast: (t, click) => (toasts.push(t.title), clicks.push(click)) },
    onStatus: (s) => statuses.push(s),
    onRemoved: () => void removed.n++,
    // an ssh destination « loopback » is this computer: its tunnel ends on the LOCAL host
    openTunnel: async (m) => (tunnels++, { socketPath: (m.ssh === 'loopback' ? local : remote).server.socketPath, token: '', close: () => void closed.n++, onExit: (cb) => void exits.push(cb) }),
  });
  open.push(machines);
  const pushes: Array<[string, any]> = [];
  machines.link.onPush((c, a) => pushes.push([c, a[0]]));
  return { link, machines, statuses, toasts, clicks, windowOn, pushes, removed, exits, closed, tunnels: () => tunnels };
}

test('no machine configured: no tunnel, no status, and the window’s calls and pushes are the local link’s', async () => {
  const local = await host('local');
  const a = await app(local, await host('far'));
  await until(() => local.calls.some(([m]) => m === 'listMachines'), 'the list is read');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(a.tunnels(), 0);
  assert.deepEqual(a.machines.statuses(), []);
  assert.deepEqual(await a.machines.link.call('listWorkspaces', []), [{ id: 'local1', repoPath: '/r' }]);
  assert.equal(a.machines.noteActive('local1'), 'local1');
  local.push('repos:update', [{ path: '/r2' }]);
  await until(() => a.pushes.length > 0, 'push');
  assert.deepEqual(a.pushes, [['repos:update', [{ path: '/r2' }]]]);
});

test('a machine added then removed while the app runs: its workspaces come, are driven, notify, and go', async () => {
  const local = await host('local');
  const far = await host('far');
  const a = await app(local, far);
  await until(() => local.calls.some(([m]) => m === 'listMachines'), 'first read');

  local.machines = [{ name: 'vps', ssh: 'u@h' }];
  local.push(MACHINES_CONFIG_CHANNEL);
  await until(() => a.pushes.some(([c, v]) => c === 'workspace:update' && v.id === 'far1'), 'the remote workspace reaches the window');
  assert.deepEqual(a.machines.statuses(), [{ name: 'vps', state: 'up', version: '1.0.0' }]);
  // the remote host must hear that this app listens, else it queues its notifications and holds its « T'attend » sends
  await until(() => far.calls.some(([m]) => m === 'notificationsReady'), 'notificationsReady reaches the machine');
  assert.ok(far.calls.some(([m]) => m === 'setFocus'));

  await a.machines.link.call('agentSdkSend', ['far1', 'hi']);
  assert.ok(far.calls.some(([m, args]) => m === 'agentSdkSend' && args[0] === 'far1'));
  assert.ok(!local.calls.some(([m]) => m === 'agentSdkSend'));

  assert.equal(a.machines.noteActive('far1'), null, 'the local host is told nothing of a remote workspace');
  far.calls.length = 0;
  a.windowOn.forEach((h) => h());
  await until(() => far.calls.some(([m, args]) => m === 'setActiveWorkspace' && args[0] === 'far1'), 'the machine is told its open workspace');

  far.push('hostd:notify', { epoch: 'e', id: 1, n: { wsId: 'far1', kind: 'finished', title: 'Agent finished', body: 'b' } });
  await until(() => a.toasts.length === 1, 'notification');
  assert.equal(a.toasts[0], 'Agent finished · vps');
  a.clicks[0]();
  await until(() => far.calls.some(([m, args]) => m === 'notificationClick' && args[0] === 'far1'), 'the click goes back to that machine');

  local.machines = [];
  local.push(MACHINES_CONFIG_CHANNEL);
  await until(() => a.pushes.some(([c]) => c === 'workspaces:removed'), 'removed');
  assert.deepEqual(a.machines.statuses(), []);
  assert.equal(a.removed.n, 1, 'the window is told to start over');
});

test('machines.json: its own file, validated, duplicates refused, an unreadable one reads as none', () => {
  const home = path.join(tmp, 'home');
  assert.deepEqual(readMachines(home), []);
  assert.deepEqual(addMachine(home, 'vps', 'u@h'), [{ name: 'vps', ssh: 'u@h' }]);
  assert.deepEqual(addMachine(home, 'two', 'h2', '/srv/o'), [{ name: 'vps', ssh: 'u@h' }, { name: 'two', ssh: 'h2', home: '/srv/o' }]);
  assert.equal(fs.statSync(path.join(home, 'machines.json')).mode & 0o777, 0o600);
  assert.throws(() => addMachine(home, 'vps', 'other'), /exists already/);
  assert.throws(() => addMachine(home, 'x', '-oProxyCommand=y'), /ssh destination/);
  assert.throws(() => removeMachine(home, 'nope'), /no machine/);
  assert.deepEqual(removeMachine(home, 'vps'), [{ name: 'two', ssh: 'h2', home: '/srv/o' }]);
  assert.deepEqual(fs.readdirSync(home), ['machines.json']);
  fs.writeFileSync(path.join(home, 'machines.json'), '{ broken');
  assert.deepEqual(readMachines(home), []);
  // a file that cannot be read is never written over
  assert.throws(() => addMachine(home, 'vps', 'u@h'), /not a valid machine list/);
  assert.throws(() => removeMachine(home, 'two'), /not a valid machine list/);
  assert.equal(fs.readFileSync(path.join(home, 'machines.json'), 'utf8'), '{ broken');
  fs.writeFileSync(path.join(home, 'machines.json'), JSON.stringify({ machines: [{ name: 'ok', ssh: 'h' }, { name: 'bad', ssh: '-x' }] }));
  assert.throws(() => addMachine(home, 'vps', 'u@h'), /not a valid machine list/);
});

test('this computer added as a machine, or one host added twice, never evicts the link already there', async () => {
  const local = await host('local');
  const far = await host('far');
  const a = await app(local, far);
  let lost = 0;
  a.link.onLink((st) => void (st.state !== 'attached' && lost++));
  await until(() => local.calls.some(([m]) => m === 'listMachines'), 'first read');
  local.machines = [{ name: 'me', ssh: 'loopback' }, { name: 'one', ssh: 'h' }, { name: 'two', ssh: 'h' }];
  local.push(MACHINES_CONFIG_CHANNEL);
  await until(() => a.machines.statuses().filter((s) => s.state === 'up').length === 1 && /already attached/.test(a.machines.statuses().find((s) => s.name === 'me')?.error ?? ''), 'one link holds, the others are refused');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(lost, 0, 'the local link never dropped');
  assert.equal(a.link.link().state, 'attached');
});

test('a machine changed in the list is linked again; one that comes back is told the open workspace', async () => {
  const local = await host('local');
  const far = await host('far');
  const a = await app(local, far);
  await until(() => local.calls.some(([m]) => m === 'listMachines'), 'first read');
  local.machines = [{ name: 'vps', ssh: 'u@h' }];
  local.push(MACHINES_CONFIG_CHANNEL);
  await until(() => a.pushes.some(([c, v]) => c === 'workspace:update' && v.id === 'far1'), 'up');

  a.machines.noteActive('far1');
  far.calls.length = 0;
  a.exits.at(-1)!('cut'); // the link is lost and made again, with no focus change in the window
  await until(() => far.calls.some(([m, args]) => m === 'setActiveWorkspace' && args[0] === 'far1'), 'told again');

  const [tunnels, closed] = [a.tunnels(), a.closed.n];
  local.machines = [{ name: 'vps', ssh: 'other@h' }];
  local.push(MACHINES_CONFIG_CHANNEL);
  await until(() => a.tunnels() > tunnels && a.closed.n > closed, 'the old link is closed, a new one opened');
});

test('the list is read again when the local host comes back', async () => {
  const local = await host('local');
  const far = await host('far');
  const a = await app(local, far);
  await until(() => local.calls.some(([m]) => m === 'listMachines'), 'first read');
  local.machines = [{ name: 'vps', ssh: 'u@h' }]; // added while the app was not told
  const socketPath = local.server.socketPath;
  await local.server.close();
  const again = await createAttachServer({ socketPath, methods: new Map([['listMachines', () => local.machines]]), hostVersion: '1.0.0', answerHello: serverHandshake('1.0.0'), subscribe: () => () => {} });
  open.push(again);
  await until(() => a.machines.statuses().some((s) => s.name === 'vps' && s.state === 'up'), 'linked');
});

test('the links of this computer are read with the machine list, and again when they change', async () => {
  const local = await host('local', [{ name: 'vps', ssh: 'u@h' }]);
  local.family = [{ machine: 'vps', childId: 'far1', parentId: 'local1' }];
  const far = await host('far');
  const a = await app(local, far);
  const last = () => a.pushes.filter(([c, v]) => c === 'workspace:update' && v.id === 'far1').at(-1)?.[1];
  await until(() => last()?.parentId === 'local1', 'filed under its local parent');
  local.family = [];
  local.push(MACHINES_CONFIG_CHANNEL);
  await until(() => !!last() && last().parentId === undefined, 'taken out');
});
