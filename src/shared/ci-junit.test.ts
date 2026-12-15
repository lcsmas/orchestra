// #929 — Orchestra's own CI publishes JUnit: the writer (scripts/ci/junit.mjs), the `node --test` reporter that keeps each testcase's FILE, the rig report, and the workflow steps that upload them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { junitVerdicts, parseJUnit } from './junit.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { renderJUnit, rigScriptOf } = (await import(path.join(root, 'scripts/ci/junit.mjs'))) as { renderJUnit: (c: unknown[], n?: string) => string; rigScriptOf: (root: string, command: string) => string };

test('#929 the CI writes what the loop reads: a rig = one testcase whose file is its script; a red rig is a failing testcase; markup in a message is escaped', () => {
  const xml = renderJUnit([
    { file: 'scripts/e2e-cli-grammar.mjs', name: 'test:cli-grammar', status: 'pass', time: 20000 },
    { file: 'scripts/e2e-x.mjs', name: 'test:x', status: 'fail', message: 'arm <3> "red" & more' },
    { file: 'scripts/e2e-y.mjs', name: 'test:y', status: 'skip' },
  ], 'rigs group 7');
  const cases = parseJUnit(xml)!;
  assert.deepEqual(cases.map((c) => [c.file, c.status]), [['scripts/e2e-cli-grammar.mjs', 'pass'], ['scripts/e2e-x.mjs', 'fail'], ['scripts/e2e-y.mjs', 'skip']]);
  const v = junitVerdicts(cases, ['scripts/e2e-cli-grammar.mjs', 'scripts/e2e-x.mjs', 'scripts/e2e-y.mjs']);
  assert.deepEqual([v['scripts/e2e-cli-grammar.mjs'].verdict, v['scripts/e2e-x.mjs'].verdict, v['scripts/e2e-y.mjs']], ['PASS', 'FAIL', undefined]);
});

test('#929 a rig\'s file is the script its package.json command runs (else the command)', () => {
  assert.equal(rigScriptOf(root, 'pnpm run test:cli-grammar'), 'scripts/e2e-cli-grammar.mjs');
  assert.equal(rigScriptOf(root, 'pnpm run no-such-script'), 'pnpm run no-such-script');
});

test('#929 `hermetic-test` with CI_JUNIT_FILE: the TAP on stdout is unchanged and a JUnit file lists each testcase with its FILE, a failing one as a failure (the real node reporter, not a fixture string)', () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'ci-junit-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.test.mjs'), "import t from 'node:test'; t('good one', () => {}); t('bad one', () => { throw new Error('boom'); }); t('skipped one', { skip: true }, () => {});");
    const out = path.join(dir, 'reports', 'junit.xml');
    const r = spawnSync(process.execPath, [path.join(root, 'scripts/hermetic-test.mjs'), path.join(dir, 'a.test.mjs')], { cwd: root, env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'NODE_TEST_CONTEXT')), CI_JUNIT_FILE: out }, encoding: 'utf8' });
    assert.match(r.stdout, /^TAP version/m, 'the TAP stream the suite verdict reads is still on stdout');
    assert.match(r.stdout, /# fail 1/);
    const cases = parseJUnit(fs.readFileSync(out, 'utf8'))!;
    assert.deepEqual(cases.map((c) => [c.name, c.status]), [['good one', 'pass'], ['bad one', 'fail'], ['skipped one', 'skip']]);
    assert.ok(cases.every((c) => c.file && c.file.endsWith('a.test.mjs')), 'every testcase carries its test file');
    assert.equal(junitVerdicts(cases, [cases[0].file!])[cases[0].file!].verdict, 'FAIL');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#929 the workflow uploads the JUnit of both suite shards and of every rig group (artifact names the loop recognises), and run-group writes the rig report', () => {
  const wf = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  const tests = wf.slice(wf.indexOf('\n  tests:'), wf.indexOf('\n  rigs:')), rigs = wf.slice(wf.indexOf('\n  rigs:'), wf.indexOf('\n  suite:'));
  assert.match(tests, /CI_JUNIT_FILE: \$\{\{ runner\.temp \}\}\/junit\/junit-tests-shard-\$\{\{ matrix\.shard \}\}\.xml/);
  assert.match(tests, /name: junit-tests-shard-\$\{\{ matrix\.shard \}\}\n\s+path: \$\{\{ runner\.temp \}\}\/junit/);
  assert.match(rigs, /name: junit-rigs-group-\$\{\{ matrix\.group \}\}\n\s+path: \$\{\{ runner\.temp \}\}\/junit/);
  assert.match(tests.slice(tests.indexOf('name: junit-tests-shard')- 80, tests.indexOf('name: junit-tests-shard')), /if: always\(\)/, 'a red shard still publishes its report');
  assert.match(fs.readFileSync(path.join(root, 'scripts/ci/run-group.mjs'), 'utf8'), /junit-rigs-\$\{MUT \? `mutants-\$\{n\}` : `group-\$\{n\}`\}\.xml/);
});
