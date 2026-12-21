// #903 criterion 3 — the codebase map documents the closed CLI surface and CLAUDE.md's routing row points at it. (« on master » = the PR's merge: this test is what the merge carries.)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('criterion 3 — hooks-cli-socket.md documents the registry, the /call route, watch, the journal and the removed old names', () => {
  const doc = read('docs/codebase-map/hooks-cli-socket.md');
  const sec = doc.slice(doc.indexOf('## The generated CLI grammar'), doc.indexOf('## CLI shims'));
  assert.ok(sec.length > 500, 'no « generated CLI grammar » section');
  for (const needle of ['CLI_REGISTRY', '/call', '/watch', 'agent wait', 'WAIT_TIMEOUT_EXIT_CODE', 'journal', 'orchestra log calls', 'VERB_ROUTES', 'refuseSelfApproval', 'refuseArgvSecret', 'HOST_ROLE=hostd', 'cli-surface-closure.test.ts']) {
    assert.ok(sec.includes(needle), `the section does not mention ${needle}`);
  }
});

test('criterion 3 — CLAUDE.md routing row of the local socket / CLI names the grammar, the route, the journal, the removed old names and the rig, and still points at hooks-cli-socket.md', () => {
  const row = read('CLAUDE.md').split('\n').find((l) => l.startsWith('| Local socket (routes incl.'));
  assert.ok(row, 'no « Local socket » routing row');
  for (const needle of ['`/call`', '`/watch`', 'CLI_REGISTRY', 'no pending list', 'call journal', 'old verb names REMOVED', 'test:cli-surface-roles', 'docs/codebase-map/hooks-cli-socket.md']) {
    assert.ok(row!.includes(needle), `the row does not mention ${needle}`);
  }
});
