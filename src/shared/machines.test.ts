import test from 'node:test';
import assert from 'node:assert/strict';
import { bannerCopy, cameBack, machineDownClass, nextStatuses, type MachineStatus } from './machines.ts';

const up = (version?: string): MachineStatus => ({ name: 'vps', state: 'up', ...(version ? { version } : {}) });

test('the banner says nothing of a machine that is up and on the same version', () => {
  assert.equal(bannerCopy(up('1.2.3'), '1.2.3'), null);
  assert.equal(bannerCopy(up(), '1.2.3'), null);
});

test('it names both versions when they differ, and the reason when the machine is unreachable', () => {
  assert.match(bannerCopy(up('1.2.0'), '1.2.3')!.sub, /v1\.2\.0.*v1\.2\.3.*orchestra machine update vps/);
  assert.match(bannerCopy(up('1.3.0'), '1.2.3')!.sub, /Relancez Orchestra sur cet ordinateur/, 'the machine is ahead: nothing to update there');
  const down = bannerCopy({ name: 'vps', state: 'down', error: 'Permission denied (publickey).' }, '1.2.3')!;
  assert.equal(down.title, 'vps injoignable');
  assert.equal(down.tone, 'warn');
  assert.match(down.sub, /le travail local continue.*Permission denied/i);
  assert.equal(bannerCopy({ name: 'vps', state: 'connecting' }, '1.2.3')!.title, 'Connexion à vps…');
});

test('a retry keeps showing why the last attempt failed; coming back is told once', () => {
  const down: MachineStatus[] = [{ name: 'vps', state: 'down', error: 'refused by the host' }];
  const retry = nextStatuses(down, [{ name: 'vps', state: 'connecting' }]);
  assert.equal(retry[0].error, 'refused by the host');
  assert.equal(bannerCopy(retry[0], '1')!.title, 'vps injoignable');
  assert.deepEqual(cameBack(retry, [up()]), ['vps']);
  assert.deepEqual(cameBack([up()], [up()]), []);
  assert.deepEqual(cameBack([], [up()]), [], 'a first attach has nothing stale to read again');
});

test('a row is greyed only while its machine is not up', () => {
  assert.equal(machineDownClass([up()], 'vps'), '');
  assert.equal(machineDownClass([{ name: 'vps', state: 'down' }], 'vps'), ' machine-down');
  assert.equal(machineDownClass([], undefined), '');
});

test('a machine that is off is said calmly; a refusal or a broken set-up stays a warning', () => {
  for (const off of ['ssh: connect to host x port 22: No route to host', 'ssh: connect to host x port 22: Connection timed out', 'ssh: connect to host x port 22: Connection refused', 'ssh ended (255)', 'ssh failed (timeout)', 'the daemon went away']) {
    const c = bannerCopy({ name: 'vps', state: 'down', error: off }, '1')!;
    assert.deepEqual([c.tone, c.title], ['info', 'vps : machine éteinte ou hors réseau'], off);
  }
  for (const fault of ['Permission denied (publickey).', 'Host key verification failed.', 'no Orchestra host is running there (orchestra hostd start)', 'another Orchestra window (pid 1) is already attached to the daemon', 'ssh: Could not resolve hostname vsp: Name or service not known', 'ssh failed (ENOENT)']) {
    assert.equal(bannerCopy({ name: 'vps', state: 'down', error: fault }, '1')!.tone, 'warn', fault);
  }
});
