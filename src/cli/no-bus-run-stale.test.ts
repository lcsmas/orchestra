// #460 criterion 8 — « the ADR 0008 fallback is gone (grep gate on `bus-run-stale`); ADR 0008's note updated ».
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GATE = path.join(ROOT, 'scripts/check-no-bus-run-stale.mjs');

test('#460 the grep gate passes on the tree: no bus-run-stale marker, no refuseIfStaleRun / env-fallback guard in src/ or scripts/', () => {
  const r = spawnSync(process.execPath, [GATE], { encoding: 'utf8', cwd: ROOT });
  assert.equal(r.status, 0, r.stderr);
});

test('#460 must-FAIL: the gate reddens when the fallback comes back (a planted marker read in the CLI), and ignores a test that opts in to assert absence', async () => {
  const { scan } = await import(GATE);
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'gate-'));
  try {
    fs.mkdirSync(path.join(root, 'src/cli'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/cli/index.ts'), "const m = path.join(wt, '.orchestra', 'bus-run-stale');\n");
    fs.writeFileSync(path.join(root, 'src/cli/x.test.ts'), "// gate: asserts-absence\nassert.ok(!src.includes('bus-run-stale'));\n");
    const hits = scan(root) as string[];
    assert.equal(hits.length, 1, hits.join('\n'));
    assert.match(hits[0], /^src\/cli\/index\.ts:1:/);
    fs.writeFileSync(path.join(root, 'src/cli/index.ts'), 'const m = 1;\n');
    assert.deepEqual(scan(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('#460 ADR 0008 says the fallback was removed, by which ticket, and what replaces it', () => {
  const adr = fs.readFileSync(path.join(ROOT, 'docs/adr/0008-bus-identity-resolved-by-the-host-per-call.md'), 'utf8');
  assert.match(adr, /Removed by \[#460\]/);
  assert.match(adr, /ensureHostd/);
  assert.match(adr, /REFUSED/);
  assert.doesNotMatch(adr, /This fallback is transitional/);
});

test('#460 the CLI refuses a keyed session the host cannot vouch for (the replacement of the fallback): the verb refuses before any bus is opened', () => {
  const cli = fs.readFileSync(path.join(ROOT, 'src/cli/index.ts'), 'utf8');
  assert.match(cli, /if \(e instanceof HostCannotVouchError\) fail\(`refused: \$\{e\.message\}`\);/);
  assert.ok(!cli.includes('refuseIfStaleRun'));
});
