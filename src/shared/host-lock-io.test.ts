// #456 criterion 3 (lock layer) — a second host started while the daemon runs EXITS and leaves the lock record, the socket (path + inode) and the pointer file unchanged.
// Real OS processes: a "daemon" child takes the lock and listens on the fixed socket; second hosts are fresh node processes running the daemon's own start sequence
// (judge → take). The must-FAIL arm removes the lock + probe guards and the live socket IS replaced (inode changes).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHostLock, ownHostIdentity } from './host-lock-io.ts';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const home = (): string => fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'hl-'));
const portsOf = (h: string) => ({ lockPath: () => path.join(h, 'host.lock'), socketPath: () => path.join(h, 's.sock') });

// A host process, in miniature: the daemon's start sequence (verdict → take lock → bind the fixed socket → write the pointer file), parameterised by which guard is on.
const HOST_SRC = `
import fs from 'node:fs'; import net from 'node:net'; import path from 'node:path';
import { createHostLock, ownHostIdentity } from ${JSON.stringify(path.join(HERE, 'host-lock-io.ts'))};
import { prepareSocketForBind } from ${JSON.stringify(path.join(HERE, 'socket-probe.ts'))};
const h = process.env.H; const noLock = process.env.NO_LOCK === '1'; const noProbe = process.env.NO_PROBE === '1';
const sock = path.join(h, 's.sock'); const pointer = path.join(h, 'sock');
const lock = createHostLock({ lockPath: () => path.join(h, 'host.lock'), socketPath: () => sock });
const own = ownHostIdentity();
if (!noLock) { const r = await lock.takeHostLock(own); if (r !== 'taken') { console.log('REFUSED lock'); process.exit(0); } }
try { if (noProbe) { try { fs.unlinkSync(sock); } catch {} } else await prepareSocketForBind(sock); }
catch (e) { console.log('REFUSED socket ' + e.message); if (!noLock) lock.releaseHostLock(own); process.exit(3); }
net.createServer((c) => c.end()).listen(sock, () => { fs.writeFileSync(pointer, sock); console.log('HOSTING'); });
setInterval(() => {}, 1e6);
`;

function startHost(h: string, env: Record<string, string> = {}): { p: ChildProcess; first: Promise<string> } {
  const script = path.join(h, 'host-proc.mjs');
  fs.writeFileSync(script, HOST_SRC);
  const p = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', script], { env: { PATH: process.env.PATH ?? '', H: h, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  const first = new Promise<string>((r) => { let buf = ''; p.stdout!.on('data', (d) => { buf += d; if (buf.includes('\n')) r(buf.trim()); }); p.once('exit', () => r(buf.trim() || 'EXIT')); });
  return { p, first };
}
const exited = (p: ChildProcess): Promise<number | null> => new Promise((r) => (p.exitCode !== null ? r(p.exitCode) : p.once('exit', (c) => r(c))));
const snapshot = (h: string) => ({ lock: fs.readFileSync(path.join(h, 'host.lock'), 'utf8'), sockIno: fs.statSync(path.join(h, 's.sock')).ino, pointer: fs.readFileSync(path.join(h, 'sock'), 'utf8'), pointerIno: fs.statSync(path.join(h, 'sock')).ino });

test('3a. a second host started while the daemon runs exits; lock record, socket path + inode and the pointer file are unchanged', async () => {
  const h = home();
  const daemon = startHost(h);
  assert.equal(await daemon.first, 'HOSTING');
  const before = snapshot(h);
  const second = startHost(h);
  const said = await second.first;
  assert.equal(await exited(second.p), 0, 'the second host exits');
  assert.match(said, /REFUSED lock/);
  assert.deepEqual(snapshot(h), before, 'record, socket inode, pointer file: untouched');
  assert.equal(JSON.parse(before.lock).pid, daemon.p.pid, 'the record is still the daemon\'s');
  daemon.p.kill('SIGKILL'); await exited(daemon.p);
});

test('3b. N hosts racing for a FREE lock: exactly one hosts, the others exit', async () => {
  const h = home();
  const hosts = Array.from({ length: 6 }, () => startHost(h));
  const said = await Promise.all(hosts.map((x) => x.first));
  assert.equal(said.filter((s) => s === 'HOSTING').length, 1, JSON.stringify(said));
  assert.equal(said.filter((s) => /REFUSED/.test(s)).length, 5);
  for (const x of hosts) { x.p.kill('SIGKILL'); await exited(x.p); }
});

test('3c. N hosts racing for a STALE record (its pid is dead): exactly one takes over', async () => {
  const h = home();
  const first = startHost(h); assert.equal(await first.first, 'HOSTING');
  first.p.kill('SIGKILL'); await exited(first.p); // record + socket file left behind
  const hosts = Array.from({ length: 6 }, () => startHost(h));
  const said = await Promise.all(hosts.map((x) => x.first));
  assert.equal(said.filter((s) => s === 'HOSTING').length, 1, JSON.stringify(said));
  for (const x of hosts) { x.p.kill('SIGKILL'); await exited(x.p); }
});

test('3d. with the lock guard OFF the socket probe alone still refuses a second host and the live socket keeps its inode', async () => {
  const h = home();
  const daemon = startHost(h); assert.equal(await daemon.first, 'HOSTING');
  const before = snapshot(h);
  const second = startHost(h, { NO_LOCK: '1' });
  assert.match(await second.first, /REFUSED socket .*another host is listening/);
  assert.equal(await exited(second.p), 3);
  assert.deepEqual(snapshot(h), before);
  daemon.p.kill('SIGKILL'); await exited(daemon.p);
});

test('MUST-FAIL arm: with BOTH guards removed a second host replaces the live socket — the 3a assertion (inode unchanged) goes RED on it', async () => {
  const h = home();
  const daemon = startHost(h); assert.equal(await daemon.first, 'HOSTING');
  const before = snapshot(h);
  const second = startHost(h, { NO_LOCK: '1', NO_PROBE: '1' });
  assert.equal(await second.first, 'HOSTING', 'the unguarded second host happily "hosts"');
  assert.notEqual(snapshot(h).sockIno, before.sockIno, 'the socket inode changed — the live host\'s socket was deleted under it');
  daemon.p.kill('SIGKILL'); second.p.kill('SIGKILL'); await Promise.all([exited(daemon.p), exited(second.p)]);
});

test('lock record: a pid reused by another process / another boot / a torn file is stale (never read as a live host); release only removes our own record', async () => {
  const h = home();
  const lock = createHostLock(portsOf(h));
  const me = ownHostIdentity();
  fs.writeFileSync(path.join(h, 'host.lock'), JSON.stringify({ pid: process.pid, startTicks: me.startTicks + 7, bootId: me.bootId }));
  assert.equal((await lock.judgeHostLock({ ...me, pid: process.pid + 1 })).verdict, 'host', 'same pid, other start time = a reused pid');
  fs.writeFileSync(path.join(h, 'host.lock'), JSON.stringify({ ...me, pid: 1, bootId: 'another-boot' }));
  assert.equal((await lock.judgeHostLock({ ...me, pid: process.pid + 1 })).verdict, 'host', 'another boot');
  fs.writeFileSync(path.join(h, 'host.lock'), '{"pid": 12');
  assert.equal((await lock.judgeHostLock(me)).record, 'torn');
  assert.equal(await lock.takeHostLock(me), 'taken', 'a torn record with no listener is replaced');
  lock.releaseHostLock({ ...me, pid: me.pid + 1 });
  assert.ok(fs.existsSync(path.join(h, 'host.lock')), 'another process\'s release leaves our record');
  lock.releaseHostLock(me);
  assert.ok(!fs.existsSync(path.join(h, 'host.lock')));
});
