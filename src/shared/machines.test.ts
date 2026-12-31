import test from 'node:test';
import assert from 'node:assert/strict';
import { bannerCopy, cameBack, machineDownClass, nextStatuses, type MachineStatus } from './machines.ts';

const up = (version?: string): MachineStatus => ({ name: 'vps', state: 'up', ...(version ? { version } : {}) });

test('the banner says nothing of a machine that is up and on the same version', () => {
  assert.equal(bannerCopy(up('1.2.3'), '1.2.3'), null);
  assert.equal(bannerCopy(up(), '1.2.3'), null);
});

test('it names both versions when they differ, and the reason when the machine is unreachable', () => {
  assert.match(bannerCopy(up('1.2.0'), '1.2.3')!.sub, /v1\.2\.0.*v1\.2\.3/);
  const down = bannerCopy({ name: 'vps', state: 'down', error: 'No route to host' }, '1.2.3')!;
  assert.equal(down.title, 'vps injoignable');
  assert.match(down.sub, /le travail local continue.*No route to host/i);
  assert.equal(bannerCopy({ name: 'vps', state: 'connecting' }, '1.2.3')!.title, 'Connexion à vps…');
});

test('a retry keeps showing why the last attempt failed; coming back is told once', () => {
  const down: MachineStatus[] = [{ name: 'vps', state: 'down', error: 'refused' }];
  const retry = nextStatuses(down, [{ name: 'vps', state: 'connecting' }]);
  assert.equal(retry[0].error, 'refused');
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
