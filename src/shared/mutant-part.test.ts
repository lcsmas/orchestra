// #758: the audit + journal + ladder + ci-read mutant rigs are split in `--part i/N` slices (scripts/lib/mutant-part.mjs). The partition is exact, the wiring (rig PARTS, package.json, ci-rigs.json) has no hole, the rigs fit the budget.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parsePart, partProblem, PART_BUDGET, sliceMutants } from '../../scripts/lib/mutant-part.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RIGS = [{ script: 'scripts/fanout-audit-mutants.mjs', base: 'test:fanout-audit-mutants' }, { script: 'scripts/fanout-journal-mutants.mjs', base: 'test:fanout-journal-mutants' }, { script: 'scripts/fanout-ladder-mutants.mjs', base: 'test:fanout-ladder-mutants' }, { script: 'scripts/fanout-contract-intent-mutants.mjs', base: 'test:fanout-contract-intent-mutants' }, { script: 'scripts/slack-bot-mutants.mjs', base: 'test:slack-bot-mutants' }, { script: 'scripts/fanout-ci-read-mutants.mjs', base: 'test:fanout-ci-read-mutants' }];

test('sliceMutants: the parts partition the list — every mutant in exactly one part, in order, sizes within 1, for every (length, parts)', () => {
  for (let len = 1; len <= 70; len++) for (let parts = 1; parts <= Math.min(len, 9); parts++) {
    const list = Array.from({ length: len }, (_, i) => `m${i}`);
    const slices = Array.from({ length: parts }, (_, p) => sliceMutants(list, p + 1, parts));
    assert.deepEqual(slices.flat(), list, `${len}/${parts}: union in order, no duplicate`);
    const sizes = slices.map((s) => s.length);
    assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1 && Math.min(...sizes) >= 1, `${len}/${parts}: balanced, none empty (${sizes})`);
  }
});

test('parsePart: no flag = the whole list; a malformed or foreign N throws instead of running another slice', () => {
  assert.deepEqual(parsePart(['--only', 'X01'], 3), { part: 1, parts: 1 });
  assert.deepEqual(parsePart(['--part', '2/3'], 3), { part: 2, parts: 3 });
  for (const bad of ['0/3', '4/3', '2', '2/4', 'a/b', '']) assert.throws(() => parsePart(['--part', bad], 3), /--part/, bad);
  assert.throws(() => parsePart(['--part'], 3), /--part/);
});

test('partProblem: over the budget or an empty part is a problem; the budget keeps a part far under its cap', () => {
  assert.equal(partProblem(45, 3), null);
  assert.equal(partProblem(PART_BUDGET * 3, 3), null);
  assert.match(partProblem(PART_BUDGET * 3 + 1, 3) ?? '', /raise PARTS/);
  assert.match(partProblem(2, 3) ?? '', /run none/);
});

for (const { script, base } of RIGS) {
  test(`${base}: PARTS, package.json and .github/ci-rigs.json agree — parts 1..N each wired once, each with a timeout that fits the budget; the rig's own --check-anchors passes (anchors + budget)`, () => {
    const src = fs.readFileSync(path.join(root, script), 'utf8');
    const n = Number(/^const PARTS = (\d+);/m.exec(src)?.[1]);
    assert.ok(Number.isInteger(n) && n >= 2, `${script} declares const PARTS`);
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts as Record<string, string>;
    const rigFile = JSON.parse(fs.readFileSync(path.join(root, '.github', 'ci-rigs.json'), 'utf8')) as { rigs: { id: string; class: string; command: string; timeoutMin?: number; wallSec?: number }[] };
    for (let i = 1; i <= n; i++) {
      const id = i === 1 ? base : `${base}-${i}`;
      assert.equal(pkg[id], `node ${script} --part ${i}/${n}`, `package.json ${id}`);
      const entries = rigFile.rigs.filter((r) => r.id === id);
      assert.equal(entries.length, 1, `ci-rigs.json has ${id} exactly once`);
      assert.equal(entries[0].class, 'RUNS_IN_CI');
      assert.equal(entries[0].command, `pnpm run ${id}`);
      // ~60 s per mutant on a runner (#758 measure) + a control run: the cap is at least 2x what the part's slice needs
      assert.ok((entries[0].timeoutMin ?? 10) * 60 >= 2 * (entries[0].wallSec ?? 0) && (entries[0].wallSec ?? 0) > 0, `${id}: timeoutMin >= 2x wallSec, wallSec measured`);
    }
    const stray = Object.keys(pkg).filter((k) => pkg[k].includes(script) && !(k === base || new RegExp(`^${base}-([2-9]|[1-9][0-9])$`).test(k)));
    assert.deepEqual(stray, [], 'no other script runs the rig');
    assert.ok(!pkg[`${base}-${n + 1}`], `no part past ${n}`);
    const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', path.join(root, script), '--check-anchors'], { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  });
}
