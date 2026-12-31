// The link to a Remote machine against the REAL attach server: a restart of that host (new token) and a restart of this app both end attached.
// The SSH tunnel runs against a stand-in `ssh` (the forward = a symlink to the socket, the probe = the command run here).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createAttachServer, type AttachServer } from './hostd-server.ts';
import { attachHostdClient, type HostdClient } from './hostd-client.ts';
import { clientHandshake, serverHandshake } from './hostd-handshake-wiring.ts';
import { createMachineLink } from './machine-link.ts';
import { openSshTunnel, probeCommand, type Tunnel } from './machine-tunnel.ts';
import type { MachineStatus } from '../shared/machines.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-'));
const open: Array<{ close: () => unknown }> = [];
test.after(async () => {
  for (const o of open.reverse()) await Promise.resolve(o.close()).catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
});

const until = async (f: () => boolean, ms = 8000, what = 'condition') => {
  const t = Date.now();
  while (!f()) {
    if (Date.now() - t > ms) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** A host on a « remote machine »: an attach server with its own token file, restartable. */
async function remoteHost(name: string) {
  const home = path.join(tmp, name);
  fs.mkdirSync(home, { recursive: true });
  const socketPath = path.join(home, 'hostd-attach.sock');
  let server: AttachServer;
  const start = async () => {
    const token = crypto.randomBytes(8).toString('hex');
    fs.writeFileSync(path.join(home, 'hostd-attach.token'), token);
    server = await createAttachServer({ socketPath, token, hostVersion: '9.9.9', methods: new Map([['listWorkspaces', () => [name]]]), subscribe: () => () => {}, answerHello: serverHandshake('9.9.9', 77) });
  };
  await start();
  open.push({ close: () => server.close() });
  const tunnel = async (): Promise<Tunnel> => ({ socketPath, token: fs.readFileSync(path.join(home, 'hostd-attach.token'), 'utf8'), close: () => {}, onExit: () => {} });
  return { home, socketPath, tunnel, stop: () => server.close(), start };
}

function link(tunnel: () => Promise<Tunnel>, since = Date.now()) {
  const seen: MachineStatus[] = [];
  const state: { client: HostdClient | null } = { client: null };
  const l = createMachineLink({ name: 'vps', ssh: 'x' }, { openTunnel: tunnel, appVersion: '9.9.9', identity: { clientId: 'laptop', since }, onClient: (c) => (state.client = c), onStatus: (s) => seen.push(s), retryMinMs: 20, retryMaxMs: 100 });
  open.push(l);
  return { l, seen, state };
}

test('the remote host restarts (new token): the link is made again and answers', async () => {
  const h = await remoteHost('restart');
  const { state, seen } = link(h.tunnel);
  await until(() => !!state.client, 8000, 'first attach');
  assert.deepEqual(seen.at(-1), { name: 'vps', state: 'up', version: '9.9.9' });
  assert.deepEqual(await state.client!.call('listWorkspaces', []), ['restart']);
  await h.stop();
  await until(() => seen.at(-1)?.state === 'down' || seen.at(-1)?.state === 'connecting', 8000, 'down');
  assert.equal(state.client, null);
  await h.start();
  await until(() => !!state.client, 8000, 'attached again');
  assert.deepEqual(await state.client!.call('listWorkspaces', []), ['restart']);
});

test('the app restarts while the host still holds the old link: the new one attaches', async () => {
  const h = await remoteHost('halfopen');
  const first = link(h.tunnel, 1000);
  await until(() => !!first.state.client, 8000, 'first attach');
  const second = link(h.tunnel, 2000); // a new process of the same install; the first never closed
  await until(() => !!second.state.client, 8000, 'the new process is attached');
  assert.deepEqual(await second.state.client!.call('listWorkspaces', []), ['halfopen']);
  first.l.close();
});

test('a tunnel that cannot open reads « down » with its reason, and is tried again', async () => {
  let tries = 0;
  const { seen, l } = link(async () => {
    tries++;
    throw new Error('ssh: connect to host x port 22: No route to host');
  });
  await until(() => tries >= 3, 8000, 'retries');
  assert.ok(seen.some((s) => s.state === 'down' && /No route to host/.test(s.error ?? '')));
  l.close();
  const at = tries;
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(tries <= at + 1, 'closed: no more tries');
});

/** `ssh` stand-in: the probe command runs in a shell here, `-N -L a:b` = a symlink a → b that stays until killed. */
function fakeSsh(body = ''): string {
  const file = path.join(tmp, `ssh-${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\nwhile [ "$1" != "--" ]; do [ "$1" = "-L" ] && fwd="$2"; shift; done\nshift 2\nif [ -n "$fwd" ]; then ln -s "\${fwd#*:}" "\${fwd%%:*}"; exec sleep 60; fi\nexec sh -c "$1"\n`, { mode: 0o755 });
  return file;
}

test('openSshTunnel reads the home and token of the machine and forwards its attach socket', async () => {
  const h = await remoteHost('tunnelled');
  const t = await openSshTunnel({ name: 'vps', ssh: 'u@h', home: h.home }, { dir: path.join(tmp, 'ends'), ssh: fakeSsh() });
  open.push(t);
  assert.equal(t.token, fs.readFileSync(path.join(h.home, 'hostd-attach.token'), 'utf8'));
  assert.equal(fs.readlinkSync(t.socketPath), h.socketPath);
  assert.equal(fs.statSync(path.dirname(t.socketPath)).mode & 0o777, 0o700);
  const { state } = link(async () => t);
  await until(() => !!state.client, 8000, 'attached through the tunnel');
  t.close();
  assert.equal(fs.existsSync(t.socketPath), false);
});

test('openSshTunnel: ssh’s own reason is reported; a host that is not running says so; nothing of the token leaks', async () => {
  const dir = path.join(tmp, 'ends2');
  await assert.rejects(openSshTunnel({ name: 'vps', ssh: 'u@h' }, { dir, ssh: fakeSsh('echo "Permission denied (publickey)." >&2; exit 255') }), /Permission denied \(publickey\)/);
  await assert.rejects(openSshTunnel({ name: 'vps', ssh: 'u@h', home: path.join(tmp, 'nobody') }, { dir, ssh: fakeSsh() }), /no Orchestra host is running there/);
  await assert.rejects(openSshTunnel({ name: 'vps', ssh: '-oProxyCommand=true' }, { dir, ssh: fakeSsh() }), /ssh destination/);
  assert.match(probeCommand('/a/b'), /^d='\/a\/b'; /);
  assert.match(probeCommand(), /^d="\$\{ORCHESTRA_HOME:-\$HOME\/\.orchestra\}"; /);
});

test('a link that falls silent is dropped by the remote host; one that beats stays; a local client is never dropped', async () => {
  const home = path.join(tmp, 'beat');
  fs.mkdirSync(home, { recursive: true });
  let detached = 0;
  const server = await createAttachServer({ socketPath: path.join(home, 's.sock'), hostVersion: '1', methods: new Map([['listWorkspaces', () => []]]), subscribe: () => () => {}, answerHello: serverHandshake('1'), onDetach: () => detached++ });
  open.push(server);
  const raw = (hello: Record<string, unknown>) => {
    const s = net.createConnection(server.socketPath);
    s.on('error', () => {});
    open.push({ close: () => s.destroy() });
    s.once('connect', () => s.write(`${JSON.stringify({ hello: { build: '1', protocol: 1 }, pid: 1, ...hello })}\n`));
    return s;
  };
  // a laptop that vanished: it announced a beat and says nothing more
  raw({ clientId: 'laptop', since: 1, beatMs: 40 });
  await until(() => server.clientCount() === 1, 4000, 'attached');
  await until(() => detached === 1, 4000, 'dropped');
  assert.equal(server.clientCount(), 0, 'no longer « attached »: notifications are queued, not sent into the void');
  // no beat announced (a local app, an older one): silence is normal
  const quiet = raw({ clientId: 'laptop', since: 2 });
  await until(() => server.clientCount() === 1, 4000, 'attached');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(server.clientCount(), 1);
  quiet.destroy();
  await until(() => server.clientCount() === 0, 4000, 'gone');
  // the real client with a beat stays attached well past three of them
  const before = detached;
  const c = await attachHostdClient({ socketPath: server.socketPath, heartbeatMs: 40, ...clientHandshake('1', process.pid, undefined, { clientId: 'laptop', since: 3, beatMs: 40 }) });
  open.push(c);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(detached, before);
  assert.deepEqual(await c.call('listWorkspaces', []), []);
});

test('a Remote host that asks this computer to do something is refused', async () => {
  const home = path.join(tmp, 'rq');
  fs.mkdirSync(home, { recursive: true });
  const replies: unknown[] = [];
  let ask: (f: unknown) => void = () => {};
  const server = await createAttachServer({ socketPath: path.join(home, 's.sock'), hostVersion: '9.9.9', methods: new Map(), subscribe: () => () => {}, answerHello: serverHandshake('9.9.9'), onAttach: (write) => (ask = write), onClientFrame: (f) => replies.push(f) });
  open.push(server);
  const { state } = link(async () => ({ socketPath: server.socketPath, token: '', close: () => {}, onExit: () => {} }));
  await until(() => !!state.client, 8000, 'attached');
  ask({ rq: 1, method: 'browser.call', payload: {} });
  await until(() => replies.length === 1, 4000, 'refused');
  assert.match(JSON.stringify(replies[0]), /"rp":1,"error":"refused/);
});

test('a host that itself stalled does not drop a client it has not had time to hear', async () => {
  const home = path.join(tmp, 'stall');
  fs.mkdirSync(home, { recursive: true });
  let detached = 0;
  const server = await createAttachServer({ socketPath: path.join(home, 's.sock'), hostVersion: '1', methods: new Map(), subscribe: () => () => {}, answerHello: serverHandshake('1'), onDetach: () => detached++ });
  open.push(server);
  const c = await attachHostdClient({ socketPath: server.socketPath, heartbeatMs: 40, ...clientHandshake('1', process.pid, undefined, { clientId: 'laptop', since: 1, beatMs: 40 }) });
  open.push(c);
  await new Promise((r) => setTimeout(r, 100));
  for (const t = Date.now(); Date.now() - t < 500; ); // this process does nothing: neither side can beat or read
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(detached, 0);
});

test('ssh is never allowed to prompt, nor to forward our agent or display', async () => {
  const h = await remoteHost('argv');
  const seen = path.join(tmp, 'argv.txt');
  const t = await openSshTunnel({ name: 'vps', ssh: 'u@h', home: h.home }, { dir: path.join(tmp, 'ends3'), ssh: fakeSsh(`echo "$*" >> ${seen}`) });
  open.push(t);
  const runs = fs.readFileSync(seen, 'utf8').split('\n').filter((l) => l.includes(' -- '));
  assert.equal(runs.length, 2);
  for (const argv of runs) for (const must of ['-a -x', 'BatchMode=yes', ' -- u@h ']) assert.ok(argv.includes(must), `${must} in ${argv}`);
  assert.ok(runs[1].endsWith(' -- u@h cat >/dev/null'), 'the forward ends with our stdin');
});
