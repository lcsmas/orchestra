// Bot slack (#813): the fil lié table survives a restart; a torn file is an empty table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PENDING_MAX_AGE_MS, configureFilLie, filLieKey, findFilLieByWorkspace, pendingDemandes, recordFilLie, resolveFilLie, setFilLieReply, setPendingDemandes } from './slack-fil-lie.ts';

test('record / reply / reverse lookup, persisted 0600, reloaded from disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fil-lie-'));
  const file = path.join(dir, 'slack', 'fil-lie.json');
  configureFilLie(file);
  const key = filLieKey({ team: 'T1', channel: 'C1', threadTs: '1.2' });
  assert.equal(resolveFilLie(key), undefined);
  recordFilLie(key, 'ws-9');
  setFilLieReply(key, '5.6');
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
  configureFilLie(file); // a restart
  assert.deepEqual(resolveFilLie(key), { workspaceId: 'ws-9', lastReplyTs: '5.6' });
  assert.equal(findFilLieByWorkspace('ws-9')?.key, key);
  assert.equal(findFilLieByWorkspace('ws-other'), undefined);
  assert.equal(filLieKey({ team: 'T1', channel: 'D1' }), 'T1:D1', 'a DM is keyed by its channel');
  assert.throws(() => recordFilLie('bad key', 'x'));
  fs.writeFileSync(file, '{ torn');
  configureFilLie(file);
  assert.equal(resolveFilLie(key), undefined, 'a torn file is an empty table');
  configureFilLie(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('pending demandes persist beside the table (a restart keeps them), stale ones are dropped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fil-lie-pending-'));
  const file = path.join(dir, 'fil-lie.json');
  configureFilLie(file);
  const fresh = { ts: '1700000001.000100', at: Date.now() };
  setPendingDemandes('ws-1', [fresh, { ts: '1700000002.000100', at: Date.now() }]);
  setPendingDemandes('ws-old', [{ ts: '1.1', at: Date.now() - PENDING_MAX_AGE_MS - 1000 }]);
  configureFilLie(file); // a restart
  assert.equal(pendingDemandes('ws-1').length, 2);
  assert.deepEqual(pendingDemandes('ws-1')[0], fresh);
  assert.deepEqual(pendingDemandes('ws-old'), [], 'a day-old demande is never answered');
  setPendingDemandes('ws-1', []);
  configureFilLie(file);
  assert.deepEqual(pendingDemandes('ws-1'), []);
  configureFilLie(null);
  fs.rmSync(dir, { recursive: true, force: true });
});
