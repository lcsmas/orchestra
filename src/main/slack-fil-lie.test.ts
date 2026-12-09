// Bot slack (#813): the fil lié table survives a restart; a torn file is an empty table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureFilLie, filLieKey, findFilLieByWorkspace, recordFilLie, resolveFilLie, setFilLieReply } from './slack-fil-lie.ts';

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
