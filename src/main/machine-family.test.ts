// A workspace of one machine under a workspace of this one: the rules of the link (ADR 0021).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createFleetLink } from './fleet-link.ts';
import type { HostdClient, HostLinkState } from './hostd-client.ts';
import { readFamily, setFamily } from './machine-family.ts';
import { findOnMachines } from './machine-lookup.ts';
import { addMachine } from './machines-store.ts';
import { agentsUnder } from '../shared/pause-ui-view.ts';
import { launcherOfSpawn, spawned } from '../cli/remote-machine.ts';
import type { MachineChild } from '../shared/machines.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fam-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const tick = () => new Promise((r) => setTimeout(r, 20));

interface Fake extends HostdClient {
  calls: Array<[string, unknown[]]>;
  push(channel: string, ...args: unknown[]): void;
}
function fake(answers: Record<string, (...a: any[]) => unknown>): Fake {
  const pushCbs = new Set<(c: string, a: unknown[]) => void>();
  const state: HostLinkState = { state: 'attached', restarted: false, hostPid: 1, hostVersion: 'v' };
  const calls: Array<[string, unknown[]]> = [];
  return {
    calls,
    call: (method, args) => (calls.push([method, args]), Promise.resolve(answers[method]?.(...args) ?? null)),
    onPush: (cb) => (pushCbs.add(cb), () => pushCbs.delete(cb)),
    onLink: () => () => {},
    link: () => state,
    close: () => {},
    push: (channel, ...args) => pushCbs.forEach((cb) => cb(channel, args)),
  };
}

const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, repoPath: '/r', branch: id, ...extra });
async function fleet(links: MachineChild[] = []) {
  const local = fake({
    listWorkspaces: () => [row('boss'), row('old', { archived: true })],
    setMachineParent: (machine: string, childId: string, parentId: string | null) => (parentId ? [{ machine, childId, parentId }] : []),
  });
  const remote = fake({ listWorkspaces: () => [row('loop'), row('member', { parentId: 'loop' }), row('sneaky', { parentId: 'boss' })] });
  const link = createFleetLink(local, { mergeTimeoutMs: 100 });
  const pushes: Array<[string, any]> = [];
  link.onPush((c, a) => pushes.push([c, a[0]]));
  link.setFamily(links);
  link.setMachine('vps', remote);
  await tick();
  const rows = async () => Object.fromEntries(((await link.call('listWorkspaces', [])) as Array<{ id: string; parentId?: string }>).map((w) => [w.id, w.parentId]));
  const lastRow = (id: string) => pushes.filter(([c, w]) => c === 'workspace:update' && w.id === id).at(-1)?.[1];
  return { local, remote, link, pushes, rows, lastRow };
}
const LINK: MachineChild = { machine: 'vps', childId: 'loop', parentId: 'boss' };

test('a linked workspace sits under its local parent, in the lists and in the pushes; its own members stay under it', async () => {
  const { rows, lastRow, remote } = await fleet([LINK]);
  assert.deepEqual(await rows(), { boss: undefined, old: undefined, loop: 'boss', member: 'loop', sneaky: undefined });
  assert.equal(lastRow('loop').parentId, 'boss');
  remote.push('workspace:update', row('loop', { status: 'running' }));
  assert.equal(lastRow('loop').parentId, 'boss', 'an update from over there does not undo the link');
});

test('a Remote machine cannot put a row under a local workspace by itself', async () => {
  const { rows, lastRow, remote } = await fleet();
  assert.equal((await rows()).sneaky, undefined);
  remote.push('workspace:update', row('loop', { parentId: 'boss' }));
  assert.equal(lastRow('loop').parentId, undefined);
});

test('an archived, deleted or unknown parent: the row is at the top level, and comes back with its parent', async () => {
  const { rows, lastRow, local, link } = await fleet([LINK]);
  local.push('workspace:update', row('boss', { archived: true }));
  assert.ok('parentId' in lastRow('loop') && lastRow('loop').parentId === undefined, 'said explicitly, so the window forgets it');
  local.push('workspace:update', row('boss'));
  assert.equal(lastRow('loop').parentId, 'boss');
  local.push('workspace:removed', 'boss');
  assert.equal(lastRow('loop').parentId, undefined);
  link.setFamily([{ ...LINK, parentId: 'old' }]);
  assert.equal((await rows()).loop, undefined, 'an archived parent');
  link.setFamily([{ ...LINK, parentId: 'ghost' }]);
  assert.equal((await rows()).loop, undefined, 'an unknown parent');
});

test('attach and detach across machines are a link here: nothing is written over there', async () => {
  const { local, remote, link, lastRow } = await fleet();
  remote.calls.length = 0;
  local.calls.length = 0;
  await link.call('setWorkspaceParent', ['loop', 'boss']);
  assert.deepEqual(local.calls, [['setMachineParent', ['vps', 'loop', 'boss', 'loop']]]);
  assert.equal(lastRow('loop').parentId, 'boss');
  await link.call('setWorkspaceParent', ['loop', null]);
  assert.deepEqual(local.calls.at(-1), ['setMachineParent', ['vps', 'loop', null, 'loop']]);
  assert.equal(lastRow('loop').parentId, undefined);
  assert.deepEqual(remote.calls, []);
  await assert.rejects(link.call('setWorkspaceParent', ['boss', 'loop']), /local workspace cannot sit under/);
});

test('moving a linked row under one of its own machine drops the link first; without a link it is that machine’s business', async () => {
  const { local, remote, link } = await fleet([LINK]);
  remote.calls.length = 0;
  local.calls.length = 0;
  await link.call('setWorkspaceParent', ['loop', 'member']);
  assert.deepEqual(local.calls, [['setMachineParent', ['vps', 'loop', null]]]);
  assert.deepEqual(remote.calls, [['setWorkspaceParent', ['loop', 'member']]]);
  local.calls.length = 0;
  await link.call('setWorkspaceParent', ['member', null]);
  assert.deepEqual(local.calls, []);
});

test('a Pause counts the agents of its own machine only', () => {
  const ws = [{ id: 'boss' }, { id: 'here', parentId: 'boss' }, { id: 'loop', parentId: 'boss', machine: 'vps' }, { id: 'member', parentId: 'loop', machine: 'vps' }];
  assert.equal(agentsUnder('boss', ws), 2);
  assert.equal(agentsUnder('loop', ws), 2);
});

test('machine-family.json is its own file: one link per workspace, forgotten on demand, never written over when broken', () => {
  const home = path.join(tmp, 'home');
  assert.deepEqual(readFamily(home), []);
  setFamily(home, { machine: 'vps', childId: 'a', parentId: 'p1', branch: 'boucle-a' });
  setFamily(home, { machine: 'vps', childId: 'a', parentId: 'p2' });
  assert.deepEqual(readFamily(home).map((l) => [l.childId, l.parentId, l.branch]), [['a', 'p2', 'boucle-a']]);
  assert.equal(fs.statSync(path.join(home, 'machine-family.json')).mode & 0o777, 0o600);
  setFamily(home, { machine: 'vps', childId: 'a', parentId: null });
  assert.deepEqual(readFamily(home), []);
  assert.deepEqual(fs.readdirSync(home), ['machine-family.json']);
  fs.writeFileSync(path.join(home, 'machine-family.json'), '{ broken');
  assert.deepEqual(readFamily(home), []);
  assert.throws(() => setFamily(home, { machine: 'vps', childId: 'a', parentId: 'p' }), /not a valid list/);
});

test('a workspace this computer does not hold is looked up on the machines, by id or branch', async () => {
  const ssh = path.join(tmp, 'ssh');
  fs.writeFileSync(ssh, `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\ncase "$1" in off) exit 255 ;; a) echo '[{"id":"id-a","branch":"boucle-x"},{"id":"id-b","branch":"twin"}]' ;; b) echo '[{"id":"id-c","branch":"twin"}]' ;; esac\n`, { mode: 0o755 });
  const machines = [{ name: 'one', ssh: 'a' }, { name: 'two', ssh: 'b' }, { name: 'gone', ssh: 'off' }];
  assert.deepEqual(await findOnMachines(machines, 'boucle-x', ssh), { machine: 'one', id: 'id-a', branch: 'boucle-x' });
  assert.deepEqual(await findOnMachines(machines, 'id-c', ssh), { machine: 'two', id: 'id-c', branch: 'twin' });
  await assert.rejects(findOnMachines(machines, 'twin', ssh), /names 2 workspaces.*use the id/);
  await assert.rejects(findOnMachines(machines, 'nope', ssh), /unknown workspace: nope \(not answering: gone\)/);
});

test('which spawns record their launcher', () => {
  const env = { ORCHESTRA_WS_ID: 'me' };
  assert.equal(launcherOfSpawn(['workspace', 'spawn', '--name', 'x', '--task', 'do'], env), 'me');
  for (const args of [['workspace', 'spawn', '--detached'], ['workspace', 'spawn', '--help'], ['workspace', 'list'], ['repo', 'add', '/x']]) assert.equal(launcherOfSpawn(args, env), null, args.join(' '));
  assert.equal(launcherOfSpawn(['workspace', 'spawn'], {}), null, 'a human’s shell');
  assert.deepEqual(spawned('Spawned 0b6a1c2e-1111-2222-3333-444455556666 on branch boucle-x | no agent session\n'), { id: '0b6a1c2e-1111-2222-3333-444455556666', branch: 'boucle-x' });
  assert.equal(spawned('refusing to spawn: …'), null);
});

test('the built CLI: a spawn on a machine is filed here under the caller, with an id of that machine and none of ours sent there', async () => {
  const cli = path.resolve(import.meta.dirname, '../../dist-electron/cli.js');
  assert.ok(fs.existsSync(cli), 'dist-electron/cli.js missing — run `pnpm run build:cli`');
  const home = path.join(tmp, 'cli-home');
  addMachine(home, 'vps', 'u@h');
  const seen = path.join(tmp, 'ssh-argv');
  const ssh = path.join(tmp, 'ssh2');
  fs.writeFileSync(ssh, `#!/bin/sh\necho "$*" >> ${seen}\necho "Spawned 0b6a1c2e-1111-2222-3333-444455556666 on branch boucle-x | running"\n`, { mode: 0o755 });
  const posted: any[] = [];
  const sock = path.join(tmp, 'host.sock');
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => (posted.push([req.url, JSON.parse(body)]), res.end(JSON.stringify({ ok: true, result: [] }))));
  });
  await new Promise<void>((r) => server.listen(sock, () => r()));
  const run = (args: string[]) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(process.execPath, [cli, ...args], { cwd: tmp, env: { PATH: process.env.PATH ?? '', HOME: tmp, ORCHESTRA_HOME: home, ORCHESTRA_SSH: ssh, ORCHESTRA_SOCK: sock, ORCHESTRA_NO_AUTOSTART: '1', ORCHESTRA_WS_ID: 'ws-of-the-caller', ORCHESTRA_SESSION_KEY: 'k' } });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('close', (code) => resolve({ code, out }));
    });
  try {
    const r = await run(['--machine', 'vps', 'workspace', 'spawn', '--no-agent', '--name', 'boucle-x', '--run-command', 'x']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^Spawned 0b6a1c2e/, 'what the machine printed is printed here');
    assert.deepEqual(posted, [['/call', { id: 'ws-of-the-caller', key: 'k', method: 'setMachineParent', args: ['vps', '0b6a1c2e-1111-2222-3333-444455556666', 'ws-of-the-caller', 'boucle-x'] }]]);
    assert.ok(!fs.readFileSync(seen, 'utf8').includes('ws-of-the-caller'), 'the machine never gets an id of this computer');
    posted.length = 0;
    await run(['--machine', 'vps', 'workspace', 'spawn', '--name', 'y', '--task', 't', '--detached']);
    assert.deepEqual(posted, [], '--detached keeps the top level');
  } finally {
    server.close();
  }
});

test('wiring: attach of a workspace not held here goes to the machines before anything else', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, 'workspaces.ts'), 'utf8');
  assert.match(src, /const ws = store\.getWorkspace\(id\);\s*const rawParent = [^\n]*\n\s*if \(!ws\) return attachElsewhere\(id, rawParent\);/);
});
