import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lastSlackRequestFileIn, readLastSlackRequestIn, recordLastSlackRequestIn } from './slack-last-request.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'slack-last-demande-'));

test('last demande: absent / malformed ⇒ null; recorded ⇒ read back; the newest write wins; no temp file left', () => {
  const dir = tmp();
  assert.equal(readLastSlackRequestIn(dir), null);
  fs.writeFileSync(lastSlackRequestFileIn(dir), '{not json');
  assert.equal(readLastSlackRequestIn(dir), null);
  fs.writeFileSync(lastSlackRequestFileIn(dir), JSON.stringify({ at: 'yesterday' }));
  assert.equal(readLastSlackRequestIn(dir), null);
  recordLastSlackRequestIn(dir, 1000);
  recordLastSlackRequestIn(dir, 2000);
  assert.equal(readLastSlackRequestIn(dir), 2000);
  assert.deepEqual(fs.readdirSync(dir), ['last-demande.json']);
});

test('recording into an unwritable place never throws', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'file'), 'x');
  assert.doesNotThrow(() => recordLastSlackRequestIn(path.join(dir, 'file', 'sub'), 5));
});
