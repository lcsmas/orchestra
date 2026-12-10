// #455 criteria 3 + 4 — the file locks. (3) the role decision through the real lock FILE for every state a record can be in; (4) the client lock with REAL
// node processes: a second app launch exits and the first is told to focus; the host role is untouched by it (a windowless host with no host lock still becomes host
// while an app holds the client lock; a live host still refuses a second host).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { acquireClientLockWith, acquireHostRole, clientLockPath, hostLockPath, releaseClientLock, releaseHostLock, type HostLockDeps } from './host-lock.ts';
import { parseLockRecord, serializeLockRecord, type HostLockRecord } from '../shared/host-role.ts';

const HERE = import.meta.dirname;
const scratch = (): string => fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'host-lock-'));

/** A fake /proc: pid → start ticks. */
function deps(home: string, pid: number, procs: Record<number, number>, bootId = 'boot-A', killed: Array<[number, string | number]> = []): HostLockDeps {
  procs[pid] ??= 5000;
  return {
    home,
    pid,
    platform: 'linux',
    readStat: (p) => (p in procs ? `${p} (node) S 1 ${'0 '.repeat(17)}${procs[p]} 0 0` : null),
    bootId: () => bootId,
    kill: (p, sig) => { killed.push([p, sig]); },
    log: () => {},
  };
}

const rec = (pid: number, startTicks: number, bootId = 'boot-A'): HostLockRecord => ({ pid, startTicks, bootId });
const write = (home: string, r: HostLockRecord | string): void => {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(hostLockPath(home), typeof r === 'string' ? r : serializeLockRecord(r));
};
const onDisk = (home: string): HostLockRecord | 'torn' | null => (fs.existsSync(hostLockPath(home)) ? parseLockRecord(fs.readFileSync(hostLockPath(home), 'utf8')) : null);

test('host lock file: free → the app takes it and the record is {pid, startTicks, bootId}, never a bare pid', () => {
  const home = scratch();
  const r = acquireHostRole('app', deps(home, 9000, {}));
  assert.equal(r.role, 'host');
  assert.deepEqual(onDisk(home), rec(9000, 5000));
  releaseHostLock(deps(home, 9000, { 9000: 5000 }));
  assert.equal(onDisk(home), null, 'released by its owner');
});

test('host lock file: held by a live process → the app is a client, the windowless host exits, and the record is left untouched', () => {
  const home = scratch();
  write(home, rec(4242, 1000));
  const procs = { 4242: 1000 };
  assert.equal(acquireHostRole('app', deps(home, 9000, procs)).role, 'client');
  assert.equal(acquireHostRole('hostd', deps(home, 9001, procs)).role, 'exit');
  assert.deepEqual(onDisk(home), rec(4242, 1000));
});

for (const [name, setup] of [
  ['stale: dead pid', (home: string) => { write(home, rec(4242, 1000)); return {} as Record<number, number>; }],
  ['pid reused: same pid, other start time', (home: string) => { write(home, rec(4242, 1000)); return { 4242: 7777 }; }],
  ['record from another boot', (home: string) => { write(home, rec(4242, 1000, 'boot-OLD')); return { 4242: 1000 }; }],
  ['torn: a bare pid', (home: string) => { write(home, '4242\n'); return { 4242: 1000 }; }],
  ['torn: truncated JSON', (home: string) => { write(home, '{"pid":4242,"startTi'); return { 4242: 1000 }; }],
  ['torn: empty file', (home: string) => { write(home, ''); return {}; }],
] as const) {
  test(`host lock file: ${name} → taken over by either process kind`, () => {
    for (const kind of ['app', 'hostd'] as const) {
      const home = scratch();
      const procs = setup(home);
      const r = acquireHostRole(kind, deps(home, 9000, procs));
      assert.equal(r.role, 'host', kind);
      assert.deepEqual(onDisk(home), rec(9000, 5000), `${kind}: the stale record is replaced by ours`);
      assert.deepEqual(fs.readdirSync(home).sort(), ['host.lock'], 'no stale / tmp file left behind');
    }
  });
}

test('host lock file: a record that vanished between the read and the takeover does not crash it', () => {
  const home = scratch();
  const d = deps(home, 9000, {});
  assert.equal(acquireHostRole('hostd', d).role, 'host');
  assert.equal(acquireHostRole('hostd', d).role, 'host', 're-entrant for the same process');
});

test('client lock: refused while a live app holds it, and the holder (identity from its record) is the one told to focus', () => {
  const home = scratch();
  const procs: Record<number, number> = {};
  const killed: Array<[number, string | number]> = [];
  assert.deepEqual(acquireClientLockWith(deps(home, 100, procs, 'boot-A', killed)), { acquired: true, focused: null });
  const second = acquireClientLockWith(deps(home, 200, procs, 'boot-A', killed));
  assert.deepEqual(second, { acquired: false, focused: 100 });
  assert.deepEqual(killed, [[100, 'SIGUSR2']]);
  // a pid reused by something else must never be signalled: the record says start 5000, the live process started later
  const reused = { 100: 99999 };
  const k2: Array<[number, string | number]> = [];
  const r = acquireClientLockWith(deps(home, 300, reused, 'boot-A', k2));
  assert.equal(r.acquired, true, 'a reused pid is a stale holder');
  assert.deepEqual(k2, [], 'and nobody is signalled');
  releaseClientLock(deps(home, 300, reused));
  assert.equal(fs.existsSync(clientLockPath(home)), false);
});

// ── real processes ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const CHILD = `
import { acquireClientLock, acquireClientLockWith, acquireHostRole, defaultHostLockDeps, setClientFocusHandler } from ${JSON.stringify(path.join(HERE, 'host-lock.ts'))};
const [home, kind, wantClient] = process.argv.slice(1);
const deps = defaultHostLockDeps(home);
setClientFocusHandler(() => console.log('FOCUS'));
if (wantClient === 'client') {
  if (!acquireClientLock(deps)) { console.log('CLIENT-REFUSED'); process.exit(3); }
  console.log('CLIENT-ACQUIRED');
}
const r = acquireHostRole(kind, deps);
console.log('ROLE ' + r.role);
if (r.role === 'exit') process.exit(4);
console.log('READY');
setInterval(() => {}, 1000);
`;

function launch(home: string, kind: 'app' | 'hostd', withClientLock: boolean): { child: ChildProcess; out: () => string; exited: Promise<number | null> } {
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', CHILD, home, kind, withClientLock ? 'client' : 'none'], { stdio: ['ignore', 'pipe', 'inherit'] });
  let buf = '';
  child.stdout!.on('data', (d: Buffer) => { buf += d.toString(); });
  const exited = new Promise<number | null>((res) => child.on('exit', (c) => res(c)));
  return { child, out: () => buf, exited };
}

async function until(cond: () => boolean, what: string, ms = 20000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('real processes — a second app launch exits and focuses the first; the host role is untouched by the client lock', async () => {
  const home = scratch();
  const live: ChildProcess[] = [];
  try {
    const a = launch(home, 'app', true);
    live.push(a.child);
    await until(() => a.out().includes('READY'), 'the first app (client lock + host role)');
    assert.match(a.out(), /CLIENT-ACQUIRED[\s\S]*ROLE host/);
    const hostRecord = onDisk(home);
    assert.ok(hostRecord && hostRecord !== 'torn' && hostRecord.pid === a.child.pid, 'the first app holds the host lock');

    // the second app launch: refused, told the first to focus, exits — and touches neither lock
    const b = launch(home, 'app', true);
    assert.equal(await b.exited, 3);
    assert.match(b.out(), /CLIENT-REFUSED/);
    await until(() => a.out().includes('FOCUS'), 'the first app being told to focus');
    assert.deepEqual(onDisk(home), hostRecord, 'the host lock is untouched by the refused client');

    // a windowless host launched while an app is the live host: refused (one host at a time), the app untouched
    const h = launch(home, 'hostd', false);
    assert.equal(await h.exited, 4);
    assert.match(h.out(), /ROLE exit/);
    assert.deepEqual(onDisk(home), hostRecord);

    // the app dies without releasing anything (SIGKILL): both records are stale, the next launches take over
    a.child.kill('SIGKILL');
    await a.exited;
    const d = launch(home, 'hostd', false); // the windowless host takes the host lock; it never reads the client lock
    live.push(d.child);
    await until(() => d.out().includes('READY'), 'the windowless host after the app died');
    assert.match(d.out(), /ROLE host/);
    const dRecord = onDisk(home);
    assert.ok(dRecord && dRecord !== 'torn' && dRecord.pid === d.child.pid);

    // an app launched next gets the client lock (the dead app's is stale) and, finding a live host, is its client — and does not touch the host record
    const c = launch(home, 'app', true);
    live.push(c.child);
    await until(() => c.out().includes('ROLE client'), 'the new app becoming a client of the live host');
    assert.match(c.out(), /CLIENT-ACQUIRED[\s\S]*ROLE client/);
    assert.deepEqual(onDisk(home), dRecord, 'the client lock never touches the host lock');
  } finally {
    for (const c of live) c.kill('SIGKILL');
  }
});

test('real processes — 8 windowless hosts racing for a STALE lock: exactly one becomes host, the rest exit, the record is the winner\'s', async () => {
  const home = scratch();
  write(home, rec(2147483000, 1)); // a dead pid of this boot's: stale
  const all = Array.from({ length: 8 }, () => launch(home, 'hostd', false));
  try {
    await until(() => all.filter((p) => p.out().includes('ROLE')).length === 8, 'every racer deciding');
    const winners = all.filter((p) => p.out().includes('ROLE host'));
    assert.equal(winners.length, 1, all.map((p) => p.out().replace(/\n/g, ' ')).join(' | '));
    const r = onDisk(home);
    assert.ok(r && r !== 'torn' && r.pid === winners[0].child.pid, 'the record is the winner\'s');
    assert.deepEqual(fs.readdirSync(home).sort(), ['host.lock'], 'no mutex / tmp file left behind');
  } finally {
    for (const p of all) p.child.kill('SIGKILL');
  }
});
