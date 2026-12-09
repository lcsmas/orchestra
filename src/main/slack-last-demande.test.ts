import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lastDemandeFileIn, readLastDemandeIn, recordLastDemandeIn } from './slack-last-demande.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'slack-last-demande-'));

test('last demande: absent / malformed ⇒ null; recorded ⇒ read back; the newest write wins; no temp file left', () => {
  const dir = tmp();
  assert.equal(readLastDemandeIn(dir), null);
  fs.writeFileSync(lastDemandeFileIn(dir), '{not json');
  assert.equal(readLastDemandeIn(dir), null);
  fs.writeFileSync(lastDemandeFileIn(dir), JSON.stringify({ at: 'yesterday' }));
  assert.equal(readLastDemandeIn(dir), null);
  recordLastDemandeIn(dir, 1000);
  recordLastDemandeIn(dir, 2000);
  assert.equal(readLastDemandeIn(dir), 2000);
  assert.deepEqual(fs.readdirSync(dir), ['last-demande.json']);
});

test('recording into an unwritable place never throws', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'file'), 'x');
  assert.doesNotThrow(() => recordLastDemandeIn(path.join(dir, 'file', 'sub'), 5));
});
