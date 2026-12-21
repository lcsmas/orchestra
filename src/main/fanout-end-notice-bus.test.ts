// #1014 — the Avis de fin de boucle against a REAL SQLite bus: a `status` from the Boucle to its launcher, filed in the LAUNCHER's run, makes that idle reader pending (what the Réveil's sweep reads) — and a Boucle whose own run is closed
// does not stop it (the notice lives in the launcher's run). Same runtime note as bus-wake.test.ts (system node, `pnpm run build:bus-abi`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openBus, send, type BusDb } from './bus.ts';
import { closeRunsCoordinatedBy } from './bus-run-close.ts';
import { readPendingReaders } from './bus-wake.ts';

function tmpBus(t: { after: (fn: () => void) => void }): BusDb {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'orchestra-endnotice-bus-'));
  const db = openBus(path.join(dir, 'bus.sqlite'));
  t.after(() => { try { db.close(); } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }); });
  return db;
}

test('the notice makes the idle launcher pending in ITS run — even after the Boucle\'s own run is closed by the same end; nobody else is', (t) => {
  const db = tmpBus(t);
  const before = readPendingReaders(db, [{ reader: 'launcher', runId: 'launcher-run' }])[0];
  assert.equal(before.pending, false, 'the instrument can say nothing');
  closeRunsCoordinatedBy(db, ['boucle-x']); // the loop's end closes the Boucle's run…
  send(db, { runId: 'launcher-run', sender: 'boucle-x', recipient: 'launcher', kind: 'status', body: 'Boucle boucle-x ended: every ticket merged.' }); // …and the notice goes to the launcher, in the launcher's run
  const [mine, other] = readPendingReaders(db, [{ reader: 'launcher', runId: 'launcher-run' }, { reader: 'bystander', runId: 'launcher-run' }]);
  assert.equal(mine.pending, true);
  assert.equal(other.pending, false, 'addressed to the launcher only');
});
