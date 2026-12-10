// #456 criterion 4 — a socket is unlinked only after a connect probe fails (ECONNREFUSED/ENOENT); a live listener is never unlinked.
// Real unix sockets on a scratch dir; the old unconditional unlink is kept as the must-FAIL arm (the same assertion goes RED on it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { prepareSocketForBind, probeSocket, SocketInUseError } from './socket-probe.ts';

function scratch(): string {
  return fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'sp-'));
}
function listen(target: string): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const s = net.createServer((c) => c.end());
    s.once('error', reject);
    s.listen(target, () => resolve(s));
  });
}
const close = (s: net.Server): Promise<void> => new Promise((r) => s.close(() => r()));
/** A socket file with NO listener behind it — what a crashed host leaves: a child binds it and is SIGKILLed (a clean close would unlink it). */
async function staleSocketFile(target: string): Promise<void> {
  const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(target)}, () => console.log('up')); setInterval(() => {}, 1e6)`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((r) => child.stdout.once('data', () => r()));
  child.kill('SIGKILL');
  await new Promise<void>((r) => child.once('exit', () => r()));
  assert.ok(fs.existsSync(target), 'the file is left behind');
}

/** The claim, as one assertion any implementation of "make this path bindable" must satisfy. */
async function assertLiveListenerSurvives(prepare: (target: string) => Promise<unknown>): Promise<void> {
  const dir = scratch();
  const target = path.join(dir, 'host.sock');
  const live = await listen(target);
  const ino = fs.statSync(target).ino;
  try {
    await prepare(target).catch(() => undefined);
    assert.ok(fs.existsSync(target), 'the live listener\'s socket file is still there');
    assert.equal(fs.statSync(target).ino, ino, 'same inode — never unlinked and re-created');
    assert.equal(await probeSocket(target), 'live', 'and it still answers');
  } finally {
    await close(live);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('4a. a LIVE listener is never unlinked: prepare refuses, the file and its inode are untouched', async () => {
  await assertLiveListenerSurvives((t) => prepareSocketForBind(t));
  const dir = scratch();
  const target = path.join(dir, 'host.sock');
  const live = await listen(target);
  await assert.rejects(prepareSocketForBind(target), (e: unknown) => e instanceof SocketInUseError && e.probe === 'live' && /another host is listening/.test(e.message));
  await close(live);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('4b. a STALE socket file (ECONNREFUSED) is unlinked, only after the probe failed', async () => {
  const dir = scratch();
  const target = path.join(dir, 'host.sock');
  await staleSocketFile(target);
  const calls: string[] = [];
  const out = await prepareSocketForBind(target, {
    probe: async (t) => { calls.push('probe'); return probeSocket(t); },
    unlink: (t) => { calls.push('unlink'); fs.unlinkSync(t); },
  });
  assert.equal(out, 'unlinked');
  assert.deepEqual(calls, ['probe', 'unlink'], 'the probe comes first');
  assert.ok(!fs.existsSync(target));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('4c. nothing at the path (ENOENT): free, nothing to unlink', async () => {
  const dir = scratch();
  assert.equal(await prepareSocketForBind(path.join(dir, 'none.sock')), 'free');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('4d. an unprovable state (probe unknown: timeout / EACCES) is refused, never unlinked', async () => {
  const dir = scratch();
  const target = path.join(dir, 'host.sock');
  fs.writeFileSync(target, 'not a socket');
  await assert.rejects(prepareSocketForBind(target, { probe: async () => 'unknown' }), (e: unknown) => e instanceof SocketInUseError && e.probe === 'unknown');
  assert.ok(fs.existsSync(target));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('4e. the probe says dead only for ECONNREFUSED / ENOENT', async () => {
  const dir = scratch();
  const stale = path.join(dir, 'stale.sock');
  await staleSocketFile(stale);
  assert.equal(await probeSocket(stale), 'dead');
  assert.equal(await probeSocket(path.join(dir, 'missing.sock')), 'dead');
  const notSock = path.join(dir, 'file');
  fs.writeFileSync(notSock, 'x');
  assert.equal(await probeSocket(notSock), 'dead', 'a plain file at the path is ECONNREFUSED on Linux — nobody listens, it may go (as before #456)');
  assert.equal(await probeSocket(path.join(notSock, 'below')), 'unknown', 'ENOTDIR proves nothing about a listener — unknown, never unlinked');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('MUST-FAIL arm: the pre-#456 unconditional unlink DOES delete a live listener\'s socket (the assertion goes RED on it)', async () => {
  const legacy = async (t: string): Promise<void> => { try { fs.unlinkSync(t); } catch { /* missing is fine */ } };
  await assert.rejects(assertLiveListenerSurvives(legacy), /still there|same inode/);
});

test('hooks-server.ts wiring: bind goes through prepareSocketForBind, no bare unlink before it, a failed bind owns nothing', () => {
  const raw = fs.readFileSync(path.join(process.cwd(), 'src/main/hooks-server.ts'), 'utf8');
  const code = raw.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  const start = code.slice(code.indexOf('export async function startHooksServer'), code.indexOf('server = http.createServer'));
  assert.ok(/await prepareSocketForBind\(target\)/.test(start), 'startHooksServer probes before bind');
  assert.ok(!/unlinkSync/.test(start), 'no unconditional unlink before bind');
  assert.ok(/server = null;/.test(code.slice(code.indexOf('const onBindError'), code.indexOf('const onBindError') + 300)), 'a failed bind drops `server` so stop never touches the live socket');
  const stop = code.slice(code.indexOf('export function stopHooksServer'));
  assert.ok(stop.indexOf('removePointerFile()') > stop.indexOf('if (socketPath)'), 'the pointer file is removed only by the owner of the socket');
});
