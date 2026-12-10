// #455 criterion 3 — the role decision is a pure function over {lockRecord, probe, ownIdentity}: lock free, held by a live process, stale (dead pid),
// pid reused (same pid, other start time), record from another boot, torn/unreadable file — for BOTH processes that can start (the app and the windowless host).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decideHostRole,
  lockState,
  parseLockRecord,
  processKindFromEnv,
  serializeLockRecord,
  type HostLockRecord,
  type OwnIdentity,
  type PidProbe,
  type ProcessKind,
} from './host-role.ts';

const BOOT = 'boot-A';
const holder: HostLockRecord = { pid: 4242, startTicks: 1000, bootId: BOOT };
const own = (kind: ProcessKind): OwnIdentity => ({ pid: 9000, startTicks: 5000, bootId: BOOT, kind });
/** A process table: pid → start ticks (absent = dead). */
const table = (t: Record<number, number>) => (pid: number): PidProbe => (pid in t ? { alive: true, startTicks: t[pid] } : { alive: false, startTicks: null });

const CASES: Array<{ name: string; lock: Parameters<typeof decideHostRole>[0]['lockRecord']; procs: Record<number, number>; state: string; app: string; hostd: string }> = [
  { name: 'lock free', lock: null, procs: {}, state: 'free', app: 'host', hostd: 'host' },
  { name: 'held by a live process', lock: holder, procs: { 4242: 1000 }, state: 'live', app: 'client', hostd: 'exit' },
  { name: 'stale: the holder pid is dead', lock: holder, procs: {}, state: 'dead', app: 'host', hostd: 'host' },
  { name: 'pid reused: same pid, other start time', lock: holder, procs: { 4242: 7777 }, state: 'pid-reused', app: 'host', hostd: 'host' },
  { name: 'record from another boot (even with a live process on that pid)', lock: { ...holder, bootId: 'boot-B' }, procs: { 4242: 1000 }, state: 'other-boot', app: 'host', hostd: 'host' },
  { name: 'torn / unreadable file', lock: 'torn', procs: { 4242: 1000 }, state: 'torn', app: 'host', hostd: 'host' },
  { name: 'the record is our own', lock: { pid: 9000, startTicks: 5000, bootId: BOOT }, procs: { 9000: 5000 }, state: 'self', app: 'host', hostd: 'host' },
  { name: 'alive with an unreadable start time (non-Linux) is LIVE, never stale', lock: holder, procs: {}, state: 'live', app: 'client', hostd: 'exit' },
];

for (const c of CASES) {
  test(`decideHostRole — ${c.name}`, () => {
    const probe = c.name.startsWith('alive with an unreadable') ? (): PidProbe => ({ alive: true, startTicks: null }) : table(c.procs);
    assert.equal(lockState(c.lock, probe, own('app')), c.state);
    assert.equal(decideHostRole({ lockRecord: c.lock, probe, ownIdentity: own('app') }), c.app, 'the app');
    assert.equal(decideHostRole({ lockRecord: c.lock, probe, ownIdentity: own('hostd') }), c.hostd, 'the windowless host');
  });
}

test('decideHostRole never probes a pid it can already judge (other boot, torn, free, self)', () => {
  const probe = (): PidProbe => assert.fail('probed');
  for (const lock of [null, 'torn', { ...holder, bootId: 'boot-B' }, { pid: 9000, startTicks: 5000, bootId: BOOT }] as const) {
    assert.equal(decideHostRole({ lockRecord: lock, probe, ownIdentity: own('hostd') }), 'host');
  }
});

test('the lock record round-trips and anything short of a complete record is torn (a bare pid never parses)', () => {
  assert.deepEqual(parseLockRecord(serializeLockRecord(holder)), holder);
  for (const bad of ['', '4242', '4242\n', '{"pid":4242}', '{"pid":4242,"startTicks":1}', '{"pid":-1,"startTicks":1,"bootId":"b"}', '{"pid":1,"startTicks":1.5,"bootId":"b"}', '{"pid":1,"startTicks":1,"bootId":""}', '{"pid":4242,"startTicks":1000,"bootI', 'null', '[]']) {
    assert.equal(parseLockRecord(bad), 'torn', JSON.stringify(bad));
  }
});

test('ORCHESTRA_ROLE=hostd is the windowless role; anything else is the app', () => {
  assert.equal(processKindFromEnv({ ORCHESTRA_ROLE: 'hostd' }), 'hostd');
  assert.equal(processKindFromEnv({}), 'app');
  assert.equal(processKindFromEnv({ ORCHESTRA_ROLE: 'HOSTD' }), 'app');
});
