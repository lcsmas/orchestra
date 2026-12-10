// #568 — the PR CI's rig list can never silently lose a rig: every package.json test:*/canary:* script and every standalone scripts/e2e-*.{mjs,sh}
// is in .github/ci-rigs.json as RUNS_IN_CI or LOCAL_ONLY + reason. Each guard has a must-FAIL arm; the log parsers + the "no silent green" judge are pinned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assignGroups, isMutantRig, isOffPrRig, rigWeight, judgeTimeout, mutantParts, mutantVerdict, groupsOf, jobCount, judgeArm, judgeShards, tapFails, tapFailBlocks, judge, MAX_JOBS, parseRigCounts, parseTapSummary, readRigFile, requiredRigIds, suiteShardsOf, tapSkips, validateRigs, type RigFile, type ShardResult } from './ci-rigs.ts';
import { spawnSync } from 'node:child_process';
import os from 'node:os';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const mk = (rigs: RigFile['rigs']): RigFile => ({ rigs });
const ok = { class: 'RUNS_IN_CI' as const, command: 'x' };

test('the repo: every rig is classified, no stale or duplicate entry (the guard a new rig trips)', () => {
  const { ids } = requiredRigIds(root);
  assert.ok(ids.length > 100, `inventory looks truncated: ${ids.length} rigs`);
  assert.deepEqual(validateRigs(readRigFile(root), ids), []);
});

test('the inventory finds package.json rigs and the standalone e2e entry points', () => {
  const { ids } = requiredRigIds(root);
  assert.ok(ids.includes('test:fanout-open') && ids.includes('canary:pause'));
  assert.ok(ids.some((i) => /^scripts\/e2e-.*\.(mjs|sh)$/.test(i)));
  // a helper reached from a rig is not its own entry: test:hung-cli runs e2e-hung-cli-teardown.sh, which names the .mjs
  assert.ok(!ids.includes('scripts/e2e-hung-cli-teardown.sh'));
});

test('must-FAIL: a rig missing from the data file is reported by name', () => {
  const p = validateRigs(mk([{ id: 'test:a', ...ok }]), ['test:a', 'test:new-rig']);
  assert.equal(p.length, 1);
  assert.match(p[0], /test:new-rig/);
});

test('must-FAIL: LOCAL_ONLY without a reason, empty command, stale and duplicate entries, bad class/regex', () => {
  const p = validateRigs(mk([
    { id: 'test:a', command: 'x', class: 'LOCAL_ONLY' },
    { id: 'test:b', command: ' ', class: 'RUNS_IN_CI' },
    { id: 'test:gone', ...ok },
    { id: 'test:b', ...ok },
    { id: 'test:c', command: 'x', class: 'MAYBE' as never },
    { id: 'test:d', ...ok, passPattern: '(' },
  ]), ['test:a', 'test:b', 'test:c', 'test:d']);
  for (const re of [/test:a: LOCAL_ONLY without a reason/, /test:b: empty command/, /stale entry.*test:gone/, /duplicate entry: test:b/, /test:c: class must be/, /test:d: passPattern is not a valid regex/]) {
    assert.ok(p.some((x) => re.test(x)), `${re} not reported in ${JSON.stringify(p)}`);
  }
});

test('a LOCAL_ONLY rig with a reason is valid', () => {
  assert.deepEqual(validateRigs(mk([{ id: 'test:a', command: 'x', class: 'LOCAL_ONLY', reason: 'needs user systemd' }]), ['test:a']), []);
});

test('TAP summary: counts, last summary wins, absent summary is null (a truncated run is not green)', () => {
  const tap = '# tests 10\n# suites 2\n# pass 8\n# fail 1\n# cancelled 1\n# skipped 0\n# todo 0\n';
  assert.deepEqual(parseTapSummary(tap), { run: 10, pass: 8, fail: 2, skipped: 0, todo: 0, source: 'TAP summary' });
  assert.equal(parseTapSummary('ok 1 - a\nok 2 - b\n'), null);
});

test('TAP skips are named with their reason', () => {
  assert.deepEqual(tapSkips('    ok 3 - needs cli # SKIP dist-electron/cli.js absent\nok 4 - fine\n'), [{ name: 'needs cli', reason: 'dist-electron/cli.js absent' }]);
});

test('rig counts: PASS/FAIL lines, ✓, custom pattern; zero arms is zero', () => {
  assert.deepEqual(parseRigCounts('  PASS  a\n  PASS  b\n  FAIL  c\n').pass, 2);
  assert.equal(parseRigCounts('  PASS  a\n  FAIL  c\n').fail, 1);
  assert.equal(parseRigCounts('✓ one\n✓ two\n').pass, 2);
  assert.equal(parseRigCounts('{"arm":"a","ok":true}\n{"arm":"b","ok":false}\nKILLED  M1\n').pass, 2);
  assert.equal(parseRigCounts('arm A ok\narm B ok\n', { passPattern: ' ok$' }).pass, 2);
  assert.equal(parseRigCounts('nothing useful printed\n').run, 0);
});

test('judge — no silent green: exit 0 with zero arms is red; failed, skipped and non-zero exit are red', () => {
  const c = (run: number, pass: number, fail = 0, skipped = 0) => ({ run, pass, fail, skipped, source: 't' });
  assert.equal(judge(0, c(5, 5)).ok, true);
  assert.equal(judge(0, c(0, 0)).ok, false);
  assert.match(judge(0, c(0, 0)).why, /0 tests/);
  assert.equal(judge(0, { ...c(5, 4, 1), source: 'TAP summary' }).ok, false);
  assert.equal(judge(0, c(5, 4, 1)).ok, true, 'a non-TAP rig prints FAIL for the arms a mutant is meant to break: its exit code decides');
  assert.equal(judge(0, c(5, 4, 0, 1)).ok, false);
  assert.equal(judge(0, c(5, 4, 0, 1), { skippedAllowed: 1 }).ok, true);
  assert.equal(judge(1, c(5, 5)).ok, false);
});

test('ci.yml is read-only, secret-free and fans out through the data file', () => {
  const wf = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(wf, /^name: CI$/m);
  assert.match(wf, /^permissions:\n  contents: read\n/m);
  assert.ok(!/secrets\.|write-all|contents: write|pull-requests: write/.test(wf), 'a secret or write permission crept into ci.yml');
  // a new PR head cancels the old run; a workflow_dispatch (the #595 full run a release is gated on) is never cancelled by another
  assert.match(wf, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
  // #586: pull_request only — a `push` trigger doubles every PR head's run; the concurrency group must still key on the PR so a new head cancels the old
  assert.ok(!/^\s*push:/m.test(wf), 'ci.yml has a push trigger: two runs per PR head (#586)');
  assert.match(wf, /^  pull_request:\n    branches: \[master\]\n/m);
  assert.match(wf, /format\('pr-\{0\}', github\.event\.pull_request\.number\)/);
  assert.match(wf, /format\('dispatch-\{0\}', github\.sha\)/);
  // #595: workflow_dispatch = the FULL run; path selection is on for pull_request ONLY, the ci-full label forces everything, every rig job decides before its install, the summary sees the merge commit's parents
  assert.match(wf, /^  workflow_dispatch:\n/m);
  // release-gate-rapide: a closed PR cancels its in-flight run (same group) and the closing event runs no job (suite included, whose `if: always()` would otherwise run)
  assert.match(wf, /types: \[opened, synchronize, reopened, labeled, closed\]/);
  assert.equal((wf.match(/if: github\.event\.action != 'closed'/g) ?? []).length, 3);
  assert.match(wf, /if: always\(\) && github\.event\.action != 'closed'/);
  assert.match(wf, /CI_PATH_SELECTION: \$\{\{ github\.event_name == 'pull_request' && '1' \|\| '0' \}\}/);
  assert.match(wf, /CI_FULL_REASON: .*contains\(github\.event\.pull_request\.labels\.\*\.name, 'ci-full'\)/);
  assert.match(wf, /id: plan\n\s+run: node [^\n]*run-group\.mjs "\$\{\{ matrix\.group \}\}" --plan/);
  assert.match(wf, /if: steps\.plan\.outputs\.run == 'true'/);
  assert.match(wf, /fetch-depth: 2/);
  assert.match(wf, /scripts\/ci\/rigs\.mjs summary/);
  assert.match(wf, /run-group\.mjs/);
  assert.match(wf, /fail-fast: false/);
});

test('ci.yml: the suite shard step is continue-on-error with a verdict step behind it; the gate therefore needs `--require-check suite` (a derived suite check is refused)', async () => {
  const { suiteJobsOf, workflowRunsOnPr } = await import('./fanout-deliver.ts');
  const wf = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.equal(workflowRunsOnPr(wf, 'master'), true);
  assert.deepEqual(suiteJobsOf(wf), [], 'a continue-on-error suite step is not derivable — if this ever derives, drop the --require-check advice');
  assert.match(wf, /id: suite\n\s+continue-on-error: true\n\s+run: pnpm run suite:shard > /);
  assert.match(wf, /if: always\(\)\n\s+run: node [^\n]*run-job\.mjs suite /);
  assert.match(wf, /SUITE_OUTCOME: \$\{\{ steps\.suite\.outcome \}\}/);
  assert.match(wf, /SUITE_SHARD: \$\{\{ matrix\.shard \}\}\n\s+SUITE_SHARDS: \$\{\{ matrix\.shards \}\}/);
  // package.json: the shard script is node's own sharding over the SAME glob as `test`, preceded by the same build:cli (the 12 CLI tests self-skip without it)
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts['presuite:shard'], pkg.scripts.pretest);
  assert.equal(pkg.scripts['suite:shard'], pkg.scripts.test.replace("--experimental-strip-types 'src", "--experimental-strip-types --test-shard=${SUITE_SHARD}/${SUITE_SHARDS} 'src"));
  // without continue-on-error a plain runner step would be derived as a check named for its job — the property the pin replaces (the job is `tests`, never `suite`)
  assert.ok(!suiteJobsOf(wf.replace('        continue-on-error: true\n', '')).includes('suite'));
});

/** The `jobs:` of ci.yml as `id → block text` (top-level keys at 2-space indent). */
function jobsOf(wf: string): Map<string, string> {
  const out = new Map<string, string>();
  const body = wf.slice(wf.indexOf('\njobs:\n') + 7).split('\n');
  let cur: string | null = null;
  for (const l of body) {
    const m = /^  ([\w-]+):\s*$/.exec(l);
    if (m) { cur = m[1]; out.set(cur, ''); } else if (cur) out.set(cur, out.get(cur) + l + '\n');
  }
  return out;
}

test('#594 ci.yml: static matrices pinned to ci-rigs.json (no inventory job), the check named `suite` is the verdict job over typecheck + every shard + every group, the PR fits the job limit', () => {
  const wf = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  const file = readRigFile(root);
  const jobs = jobsOf(wf);
  assert.deepEqual([...jobs.keys()].sort(), ['rigs', 'suite', 'tests', 'typecheck'], 'an inventory (or any other) job would eat one of the 20');
  const list = (job: string, key: string): number[] => (new RegExp(`\\n\\s+${key}: \\[([\\d, ]+)\\]`).exec(jobs.get(job) as string)?.[1] ?? '').split(',').map((x) => Number(x.trim()));
  const iota = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);
  assert.deepEqual(list('tests', 'shard'), iota(suiteShardsOf(file)), 'ci.yml `tests` matrix shard list != suiteShards of .github/ci-rigs.json (change both)');
  assert.deepEqual(list('tests', 'shards'), [suiteShardsOf(file)], 'ci.yml `shards` != suiteShards of .github/ci-rigs.json');
  assert.deepEqual(list('rigs', 'group'), iota(groupsOf(file)), 'ci.yml `rigs` matrix group list != groups of .github/ci-rigs.json (change both)');
  assert.equal(list('tests', 'shard').length + list('rigs', 'group').length + 1 - (file.lateGroups ?? 0), jobCount(file));
  assert.ok(jobCount(file) <= MAX_JOBS, `${jobCount(file)} jobs per PR`);
  // the `suite` job: its id IS the check name (no `name:`), runs after everything even when a need failed, and needs ALL of them (a skipped/cancelled need is red in the summary)
  const suite = jobs.get('suite') as string;
  assert.ok(!/^\s{4}name:/m.test(suite), 'the suite job must not be renamed: `--require-check suite` pins this exact check name');
  assert.match(suite, /needs: \[typecheck, tests, rigs\]\n\s+if: always\(\)/);
  assert.match(suite, /rigs\.mjs summary/);
  assert.match(suite, /NEEDS_JSON: \$\{\{ toJSON\(needs\) \}\}/);
  // no other job may be named `suite` (a second check of that name would make the pin ambiguous)
  assert.ok(!/^\s{4}name: suite\s*$/m.test(wf));
});

test('#594 ci-rigs.json: suiteShards + groups fit the job limit, rigs are balanced on their measured wall, the largest group is within 8% of the mean', () => {
  const file = readRigFile(root);
  assert.ok(Number.isInteger(file.suiteShards) && (file.suiteShards as number) >= 2, 'the suite is sharded (suiteShards >= 2)');
  assert.ok(jobCount(file) <= MAX_JOBS);
  const groups = assignGroups(file);
  const w = (id: string): number => rigWeight(file, file.rigs.find((r) => r.id === id)!); // #820: a `parallel` rig weighs wallSec / rigConcurrency
  // #820: a late group starts when typecheck (60 s) / a suite shard (420 s) frees a runner — the same offsets `rigs.mjs assign` balances with
  const late = file.lateGroups ?? 0;
  const loads = groups.map((g, i) => g.reduce((n, id) => n + w(id), 0) + (i >= groups.length - late ? (i === groups.length - late ? 60 : 420) : 0));
  // #820: a release dispatch (and a PR) runs every NON-mutant rig — the `nightly` e2e ones too in the dispatch — so ITS wall is the non-mutant load of each group, balanced within 8% (or one rig) and ≤ 610 s of rigs (+~50 s job overhead). The run
  // with the mutant rigs (`mutants: true`, `ci-full`) is bound by the 3 big mutant rigs: ≤ 25% over the mean.
  const pr = groups.slice(0, file.prGroups ?? groups.length).map((g) => g.filter((id) => !isMutantRig(id)).reduce((n, id) => n + w(id), 0));
  const prMean = pr.reduce((a, b) => a + b, 0) / pr.length;
  const heaviest = Math.max(...file.rigs.filter((r) => r.class === 'RUNS_IN_CI' && !isMutantRig(r.id)).map((r) => rigWeight(file, r)));
  assert.ok(Math.max(...pr) <= Math.max(prMean * 1.08, heaviest) && Math.max(...pr) <= 610, `non-mutant groups unbalanced: ${pr.join(', ')}`);
  const mean = loads.reduce((a, b) => a + b, 0) / loads.length;
  assert.ok(Math.max(...loads) <= mean * 1.25, `groups unbalanced: ${loads.join(', ')}`);
});

test('must-FAIL: more jobs than the account runs, a bad suiteShards / groups, an empty group are validation problems', () => {
  const r = (id: string, extra: object = {}) => ({ id, command: 'x', class: 'RUNS_IN_CI' as const, ...extra });
  assert.deepEqual(validateRigs({ groups: 37, suiteShards: 2, rigs: [r('a', { group: 1 })].concat(Array.from({ length: 36 }, (_, i) => r(`g${i}`, { group: i + 2 }))) }, ['a', ...Array.from({ length: 36 }, (_, i) => `g${i}`)]), [], '40 concurrent jobs fit (the `suite` verdict runs after them, #623)');
  const many = (g: number, shards: number) => validateRigs({ groups: g, suiteShards: shards, rigs: Array.from({ length: g }, (_, i) => r(`r${i}`, { group: i + 1 })) }, Array.from({ length: g }, (_, i) => `r${i}`));
  assert.ok(many(37, 3).some((p) => /41 jobs/.test(p)), 'typecheck + 3 shards + 37 groups = 41');
  assert.ok(many(38, 2).some((p) => /41 jobs/.test(p)));
  assert.ok(many(3, 0).some((p) => /suiteShards must be an integer >= 1/.test(p)));
  assert.ok(validateRigs({ groups: 2, suiteShards: 1.5, rigs: [r('a', { group: 1 }), r('b', { group: 2 })] }, ['a', 'b']).some((p) => /suiteShards must be/.test(p)));
  assert.ok(validateRigs({ groups: 3, suiteShards: 1, rigs: [r('a', { group: 1 }), r('b', { group: 1 })] }, ['a', 'b']).some((p) => /group\(s\) 3 hold no rig/.test(p)) === false, 'an unassigned group is filled by assignGroups when there are rigs to spare');
  assert.ok(validateRigs({ groups: 3, suiteShards: 1, rigs: [r('a', { group: 1 }), r('b', { group: 2 })] }, ['a', 'b']).some((p) => /group\(s\) 3 hold no rig/.test(p)), 'fewer rigs than groups: a job that runs no rig is red');
});

const shard = (i: number, n: number, run = 100, ok = true, extra: Partial<ShardResult> = {}): ShardResult => ({ name: `suite shard ${i}/${n}`, shard: i, shards: n, ok, counts: { run }, why: ok ? 'ok' : 'command exited 1', ...extra });

test('judgeShards: green only when EVERY shard reported, green, with tests; must-FAIL arms: missing / cancelled, red, 0 tests, duplicate, disagreeing count, out of range', () => {
  const g = judgeShards([shard(1, 2, 60), shard(2, 2, 40)], 2);
  assert.deepEqual({ ok: g.ok, tests: g.tests, problems: g.problems }, { ok: true, tests: 100, problems: [] });
  const miss = judgeShards([shard(1, 2)], 2);
  assert.equal(miss.ok, false); assert.match(miss.problems[0], /shard 2\/2: NO RESULT/);
  assert.equal(judgeShards([], 2).problems.length, 2, 'no result at all: both shards missing');
  const red = judgeShards([shard(1, 2), shard(2, 2, 100, false)], 2);
  assert.equal(red.ok, false); assert.match(red.problems.join(), /shard 2\/2: command exited 1/);
  const zero = judgeShards([shard(1, 2), shard(2, 2, 0)], 2);
  assert.equal(zero.ok, false); assert.match(zero.problems.join(), /ran 0 tests/);
  assert.equal(judgeShards([shard(1, 2), shard(2, 2), shard(2, 2)], 2).ok, false, 'a duplicate');
  const dis = judgeShards([shard(1, 3), shard(2, 3)], 2);
  assert.equal(dis.ok, false); assert.match(dis.problems.join(), /workflow matrix and the file disagree/);
  assert.equal(judgeShards([shard(1, 2), shard(2, 2), shard(3, 2)], 2).ok, false, 'a shard outside 1..N');
  assert.equal(judgeShards([shard(1, 1)], 2).ok, false);
  // the instrument can say green: one shard of one is a green suite
  assert.equal(judgeShards([shard(1, 1, 9)], 1).ok, true);
});

/** Run `rigs.mjs summary` (the `suite` job's command) on a synthetic result dir: every RUNS_IN_CI rig + typecheck + the given suite shard results green. */
function runSummary(shards: ShardResult[], needs: Record<string, { result: string }> = { typecheck: { result: 'success' }, tests: { result: 'success' }, rigs: { result: 'success' } }, dropRig?: string): { status: number | null; out: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci594-'));
  try {
    const file = readRigFile(root);
    const put = (name: string, o: object): void => fs.writeFileSync(path.join(dir, `${name.replace(/[^\w.-]+/g, '_')}.json`), JSON.stringify(o));
    const base = { attempts: 1, armRetries: 0, tolerated: [], wallSec: 1, why: 'ok' };
    put('typecheck', { ...base, name: 'typecheck', ok: true, counts: { run: 1, pass: 1, fail: 0, skipped: 0 } });
    for (const r of file.rigs.filter((x) => x.class === 'RUNS_IN_CI' && x.id !== dropRig)) put(`rig:${r.id}`, { ...base, name: `rig:${r.id}`, id: r.id, ok: true, counts: { run: 1, pass: 1, fail: 0, skipped: 0 } });
    for (const s of shards) put(s.name, { ...base, ...s, counts: { run: s.counts.run, pass: s.counts.run, fail: 0, skipped: 0 } });
    const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', path.join(root, 'scripts/ci/rigs.mjs'), 'summary', dir], { encoding: 'utf8', env: { ...process.env, CI_PATH_SELECTION: '0', CI_FULL_REASON: '', CI_SKIP_MUTANTS: '', NEEDS_JSON: JSON.stringify(needs), GITHUB_STEP_SUMMARY: '' } });
    return { status: r.status, out: r.stdout + r.stderr };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('#594 the `suite` job command (rigs.mjs summary) through the real script: green when every shard is, RED on a missing / cancelled / red / empty shard, a cancelled need, a missing rig', () => {
  const n = suiteShardsOf(readRigFile(root));
  const all = Array.from({ length: n }, (_, i) => shard(i + 1, n, 50));
  const ok = runSummary(all);
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, new RegExp(`suite: ${50 * n} tests over ${n} shard\\(s\\), every shard present and green`));
  // each arm below must go red THROUGH the same instrument that just said green
  const missing = runSummary(all.slice(1));
  assert.equal(missing.status, 1); assert.match(missing.out, /suite shard 1\/\d+: NO RESULT/);
  const empty = runSummary(all.map((s, i) => (i === 0 ? shard(1, n, 0) : s)));
  assert.equal(empty.status, 1); assert.match(empty.out, /ran 0 tests/);
  const red = runSummary(all.map((s, i) => (i === 0 ? shard(1, n, 50, false) : s)));
  assert.equal(red.status, 1); assert.match(red.out, /suite RED/);
  const cancelled = runSummary(all, { typecheck: { result: 'success' }, tests: { result: 'cancelled' }, rigs: { result: 'success' } });
  assert.equal(cancelled.status, 1); assert.match(cancelled.out, /needs\.tests\.result = cancelled/);
  const wrongCount = runSummary(all.map((s) => shard(s.shard as number, n + 1, 50)));
  assert.equal(wrongCount.status, 1); assert.match(wrongCount.out, /disagree/);
  const noRig = runSummary(all, undefined, 'test:wiring');
  assert.equal(noRig.status, 1); assert.match(noRig.out, /rig:test:wiring.*NO RESULT/);
});

/** Run `run-job.mjs suite <tap>` as the `tests` job's verdict step does. */
function runShardVerdict(tap: string | null, env: Record<string, string>): { status: number | null; result: { ok: boolean; why: string; shard?: number; shards?: number; counts: { run: number } } | null } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci594v-'));
  try {
    const log = path.join(dir, 'suite.tap');
    if (tap !== null) fs.writeFileSync(log, tap);
    const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', path.join(root, 'scripts/ci/run-job.mjs'), 'suite', log], { encoding: 'utf8', env: { ...process.env, SUITE_SHARD: undefined, SUITE_SHARDS: undefined, CI_RESULT_DIR: dir, GITHUB_STEP_SUMMARY: '', SUITE_OUTCOME: 'success', ...env } as NodeJS.ProcessEnv });
    const f = fs.readdirSync(dir).find((x) => x.endsWith('.json'));
    return { status: r.status, result: f ? JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) : null };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('#594 a suite shard verdict (run-job.mjs suite with SUITE_SHARD/SUITE_SHARDS): carries shard/shards, red on 0 tests / no TAP summary / a shard count that is not the file\'s', () => {
  const n = suiteShardsOf(readRigFile(root));
  const tap = (run: number): string => `# tests ${run}\n# suites 1\n# pass ${run}\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n`;
  const ok = runShardVerdict(tap(7), { SUITE_SHARD: '1', SUITE_SHARDS: String(n) });
  assert.equal(ok.status, 0); assert.deepEqual({ shard: ok.result?.shard, shards: ok.result?.shards, ok: ok.result?.ok, run: ok.result?.counts.run }, { shard: 1, shards: n, ok: true, run: 7 });
  const zero = runShardVerdict(tap(0), { SUITE_SHARD: '1', SUITE_SHARDS: String(n) });
  assert.equal(zero.status, 1); assert.match(zero.result?.why ?? '', /0 tests/);
  const trunc = runShardVerdict('ok 1 - a\nok 2 - b\n', { SUITE_SHARD: '1', SUITE_SHARDS: String(n) });
  assert.equal(trunc.status, 1); assert.match(trunc.result?.why ?? '', /no TAP summary/);
  const none = runShardVerdict(null, { SUITE_SHARD: '1', SUITE_SHARDS: String(n) });
  assert.equal(none.status, 1);
  const mismatch = runShardVerdict(tap(7), { SUITE_SHARD: '1', SUITE_SHARDS: String(n + 1) });
  assert.equal(mismatch.status, 1); assert.match(mismatch.result?.why ?? '', /suiteShards/);
  const badOutcome = runShardVerdict(tap(7), { SUITE_SHARD: '1', SUITE_SHARDS: String(n), SUITE_OUTCOME: 'failure' });
  assert.equal(badOutcome.status, 1);
  // an invalid shard is refused before anything is judged
  assert.equal(runShardVerdict(tap(7), { SUITE_SHARD: '3', SUITE_SHARDS: '2' }).status, 2);
  // unsharded (local) use is unchanged: the whole-suite verdict, no shard fields (the `tests` jobs export SUITE_SHARD*, so the helper strips them from the parent env)
  const whole = runShardVerdict(tap(7), {});
  assert.equal(whole.status, 0); assert.equal(whole.result?.shard, undefined);
});

test('rig job slugs (artifact names) are unique', () => {
  const slugs = readRigFile(root).rigs.filter((r) => r.class === 'RUNS_IN_CI').map((r) => r.id.replace(/[^\w.-]+/g, '_'));
  assert.equal(new Set(slugs).size, slugs.length);
});

test('ci-skips.json: every entry has a name + reason, and matches the way node --test prints a skipped test (escaped #)', () => {
  const { skips } = JSON.parse(fs.readFileSync(path.join(root, '.github', 'ci-skips.json'), 'utf8')) as { skips: { name: string; reason: string }[] };
  for (const s of skips) assert.ok(s.name.trim() && s.reason.trim(), JSON.stringify(s));
  const printed = '    ok 2296 - \\#149 the watch survives a WAL inode recycle (unlink + recreate at a new inode) # SKIP recycle arm requires btrfs\nok 6749 - \\#93: appendInboxBlock reads exactly N blocks under concurrent large appends # SKIP scratch fs is ext4\n';
  const got = tapSkips(printed).map((x) => x.name);
  assert.equal(got.length, 2);
  for (const n of got) assert.ok(skips.some((s) => s.name === n), `allow-list does not match the printed name ${n}`);
  // must-FAIL: an unlisted skip is not allowed
  assert.ok(!skips.some((s) => s.name === 'some new skipped test'));
});

test('#780 no quarantine: ci-skips.json lists no tolerated failure, and a shard with ONE failed test is red whatever the test (must-FAIL: the removed knownFail tolerance)', () => {
  const doc = JSON.parse(fs.readFileSync(path.join(root, '.github', 'ci-skips.json'), 'utf8')) as Record<string, unknown>;
  assert.equal('knownFail' in doc, false, 'a red test is fixed or removed, not listed');
  const n = suiteShardsOf(readRigFile(root));
  const tap = `not ok 711 - relay killed mid-session (SIGUSR2): the keeper restarts it and the next create is labelled\n  ---\n  type: 'test'\n# tests 7\n# suites 1\n# pass 6\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n`;
  assert.deepEqual(tapFails(tap), ['relay killed mid-session (SIGUSR2): the keeper restarts it and the next create is labelled']);
  const red = runShardVerdict(tap, { SUITE_SHARD: '1', SUITE_SHARDS: String(n), SUITE_OUTCOME: 'failure' });
  assert.equal(red.status, 1); assert.equal(red.result?.ok, false);
});

test('#780 tapFailBlocks: the error block under each failed test is kept (name, expected / actual), bounded; a passing test adds none', () => {
  const tap = `ok 1 - fine\n  ---\n  duration_ms: 1\n  ...\nnot ok 2 - relay killed\n  ---\n  error: 'the socket must be a NEW listener'\n  expected: 8780919\n  actual: 8780919\n  ...\nok 3 - after\n# tests 3\n`;
  const b = tapFailBlocks(tap);
  assert.deepEqual(b.map((x) => x.name), ['relay killed']);
  assert.match(b[0].block, /expected: 8780919/); assert.match(b[0].block, /actual: 8780919/); assert.doesNotMatch(b[0].block, /duration_ms/);
  assert.equal(tapFailBlocks(`not ok 1 - x\n${'  line\n'.repeat(100)}`, { maxLines: 5 })[0].block.split('\n').length, 5);
  assert.deepEqual(tapFailBlocks('ok 1 - a\n'), []);
});

test('groups: every RUNS_IN_CI rig is in exactly one non-empty group, balanced by measured wall; an out-of-range group is refused', () => {
  const file = readRigFile(root);
  const groups = assignGroups(file);
  const ci = file.rigs.filter((r) => r.class === 'RUNS_IN_CI').map((r) => r.id).sort();
  assert.deepEqual(groups.flat().sort(), ci, 'each rig exactly once');
  assert.ok(groups.every((g) => g.length > 0), 'no empty group (a job that runs no rig is red)');
  const w = (id: string): number => rigWeight(file, file.rigs.find((r) => r.id === id)!); // #820: a `parallel` rig weighs wallSec / rigConcurrency
  // #820: a late group starts when typecheck (60 s) / a suite shard (420 s) frees a runner — the same offsets `rigs.mjs assign` balances with
  const late = file.lateGroups ?? 0;
  const loads = groups.map((g, i) => g.reduce((n, id) => n + w(id), 0) + (i >= groups.length - late ? (i === groups.length - late ? 60 : 420) : 0));
  assert.ok(Math.max(...loads) <= Math.min(...loads) * 1.35, `unbalanced groups: ${loads.join(', ')}`);
  // new rig without a group: placed on the lightest group; must-FAIL: a group outside 1..N is a validation problem
  const mk = (id: string, extra: object = {}) => ({ id, command: 'x', class: 'RUNS_IN_CI' as const, ...extra });
  const g2 = assignGroups({ groups: 2, rigs: [mk('a', { wallSec: 100 }), mk('b', { wallSec: 90 }), mk('c', { wallSec: 20 })] });
  assert.deepEqual(g2.map((g) => g.length), [1, 2]);
  assert.ok(validateRigs({ groups: 2, rigs: [mk('a', { group: 3 })] }, ['a']).some((p) => /group 3 is outside 1\.\.2/.test(p)));
});

test('each-arm judge (reviewer BLOCKING): exit 0 + "ok":false is RED; VOID is RED; a last ok:true line is green; an expected abort is the only exit-1 pass', () => {
  assert.equal(judgeArm(0, '{"arm":"a","ok":true}\n').ok, true);
  const red = judgeArm(0, 'noise\n{"arm":"a","x":1,"ok":false}\n'); // the shape of e2e-r2-repro / delete-resurrect / spawn-failure: process.exit(0) after printing ok:false
  assert.equal(red.ok, false); assert.match(red.why, /ok":false/);
  assert.equal(judgeArm(0, '{"arm":"a","ok":false}\n{"arm":"a","ok":true}\n').ok, true, 'the LAST verdict line decides');
  assert.equal(judgeArm(0, 'x: VOID — no `claude` CLI on PATH\n').ok, false);
  assert.equal(judgeArm(1, '{"ok":true}\n').ok, false);
  assert.equal(judgeArm(null, '').ok, false);
  assert.equal(judgeArm(1, '{"arm":"hang_selftest","ok":false,"abort":"deadline: the arm hung"}', 'deadline: the arm hung').ok, true);
  assert.equal(judgeArm(0, 'deadline: the arm hung', 'deadline: the arm hung').ok, false, 'an expected abort that exits 0 did not abort');
});

test('a `# todo` test is red (it is neither a pass nor a listed skip)', () => {
  const c = parseTapSummary('# tests 3\n# pass 2\n# fail 0\n# skipped 0\n# todo 1\n');
  assert.equal(c?.todo, 1);
  assert.equal(judge(0, c!).ok, false);
  assert.equal(judge(0, { ...c!, todo: 0 }).ok, true);
});

// ---- #623: mutant rigs never block a pull_request ---------------------------------------------------------------------------------------------------------
test('#623 isMutantRig: the `mutants` rigs and the role-guard matrices, nothing else', () => {
  for (const id of ['test:fanout-run-mutants-3', 'scripts/e2e-browser-tabs-mutants.mjs', 'canary:pause-bars-mutants', 'test:role-guard-matrix', 'test:role-guard-matrix-vf2']) assert.ok(isMutantRig(id), id);
  for (const id of ['test:fanout-run', 'test:role-guard-cli', 'scripts/e2e-browser-tabs.sh', 'test:bloc-html-chrome']) assert.ok(!isMutantRig(id), id);
});

test('#623 the committed file: every mutant rig is in exactly one mutants.yml part, every non-mutant rig sits in the first prGroups groups, and mutants.yml pins its part list', () => {
  const file = readRigFile(root);
  const want = file.rigs.filter((r) => r.class === 'RUNS_IN_CI' && isOffPrRig(r)).map((r) => r.id).sort(); // #265: mutant rigs + the `nightly` ones
  assert.ok(want.length > 10, 'the mutant rigs exist');
  const wf = fs.readFileSync(path.join(root, '.github', 'workflows', 'mutants.yml'), 'utf8');
  const parts = (/part: \[([\d, ]+)\]/.exec(wf)?.[1] ?? '').split(',').map((x) => Number(x.trim()));
  assert.deepEqual(parts, Array.from({ length: parts.length }, (_, i) => i + 1));
  assert.match(wf, new RegExp(`--part=\\$\\{\\{ matrix.part \\}\\}/${parts.length}`), 'the workflow passes the part count it has');
  assert.deepEqual(mutantParts(file, parts.length).flat().sort(), want, 'every mutant rig runs in exactly one part');
  assert.match(wf, /gh issue create[^\n]*--label ci-mutants/);
  assert.ok(!/branches: \[master\]/.test(wf) && /^  schedule:/m.test(wf), '#820: no push trigger, the nightly stays');
  const k = file.prGroups as number;
  assert.ok(Number.isInteger(k) && k >= 1 && k <= groupsOf(file));
  for (const r of file.rigs) if (r.class === 'RUNS_IN_CI' && !isMutantRig(r.id)) assert.ok((r.group as number) <= k, `${r.id} (group ${r.group}) must sit in the first ${k} groups: the others hold mutant rigs only and end green in seconds on a PR / a dispatch without mutants (#820)`);
});

test('#623 mutantParts: longest-first onto the lightest part, deterministic, every rig once', () => {
  const r = (id: string, wallSec: number, extra: object = {}) => ({ id, command: 'x', class: 'RUNS_IN_CI' as const, wallSec, ...extra });
  const f: RigFile = { rigs: [r('a-mutants', 100), r('b-mutants', 90), r('c-mutants', 60), r('d-mutants', 50), r('plain', 999)] };
  assert.deepEqual(mutantParts(f, 2), [['a-mutants', 'd-mutants'], ['b-mutants', 'c-mutants']]);
  assert.deepEqual(mutantParts(f, 1)[0], ['a-mutants', 'b-mutants', 'c-mutants', 'd-mutants']);
  // #265: a `nightly` rig (not a mutant by id) joins the parts; `plain` stays out
  const g: RigFile = { rigs: [...f.rigs, r('slow-e2e', 70, { nightly: true })] };
  assert.deepEqual(mutantParts(g, 1)[0], ['a-mutants', 'b-mutants', 'c-mutants', 'd-mutants', 'slow-e2e']);
});

test('#265 nightly: validation refuses a non-true / LOCAL_ONLY flag; the committed file flags the right rigs', () => {
  const r = (id: string, extra: object = {}) => ({ id, command: 'x', class: 'RUNS_IN_CI' as const, ...extra });
  assert.deepEqual(validateRigs({ groups: 1, rigs: [r('a', { nightly: true, group: 1 })] }, ['a']), []);
  assert.match(validateRigs({ groups: 1, rigs: [r('a', { nightly: false, group: 1 })] }, ['a']).join(), /nightly must be true/);
  assert.match(validateRigs({ groups: 1, rigs: [r('a', { group: 1 }), { id: 'b', command: 'x', class: 'LOCAL_ONLY' as const, reason: 'r', nightly: true }] }, ['a', 'b']).join(), /b: nightly must be true and only on a RUNS_IN_CI/);
  const real = readRigFile(root);
  const nightly = real.rigs.filter((x) => x.nightly).map((x) => x.id);
  assert.ok(nightly.length > 40 && nightly.every((id) => real.rigs.find((x) => x.id === id)?.class === 'RUNS_IN_CI'));
  assert.ok(nightly.includes('test:fanout-ladder-mutants') && nightly.includes('test:bloc-html'), 'the kept fanout-loop mutants and a demoted e2e rig are flagged');
  assert.ok(!nightly.includes('scripts/e2e-acces-mobile.sh') && !nightly.includes('test:pause-reliquats'), 'the security / pause-kill rigs stay on the PR path');
});

test('#623 a pull_request selection skips the mutant rigs (even on a shared-file change that selects every rig); ci-full and a dispatch keep them', () => {
  const run = (env: Record<string, string>) => {
    const f = path.join(os.tmpdir(), `sel-${process.pid}-${Math.random().toString(36).slice(2)}.txt`);
    fs.writeFileSync(f, 'pnpm-lock.yaml\n');
    const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', path.join(root, 'scripts/ci/rigs.mjs'), 'select', '--changed-file', f], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
    fs.rmSync(f, { force: true });
    return JSON.parse(r.stdout) as { ids: string[]; skipped: { id: string; why: string }[] };
  };
  const pr = run({ CI_PATH_SELECTION: '1' });
  const offIds = new Set(readRigFile(root).rigs.filter(isOffPrRig).map((x) => x.id)); // #265: mutant + `nightly` rigs
  assert.ok(pr.ids.length > 50 && pr.ids.every((id) => !offIds.has(id)), 'no mutant / nightly rig runs on a PR');
  assert.ok(pr.skipped.some((s) => isMutantRig(s.id) && /never on a pull_request/.test(s.why)));
  assert.ok(pr.skipped.some((s) => !isMutantRig(s.id) && offIds.has(s.id) && /never on a pull_request/.test(s.why)), 'a nightly e2e rig is skipped on a PR too');
  assert.ok(run({ CI_PATH_SELECTION: '1', CI_FULL_REASON: 'the ci-full label forces every rig' }).ids.some((id) => offIds.has(id)), 'ci-full keeps them');
  assert.ok(run({ CI_PATH_SELECTION: '0' }).ids.some((id) => offIds.has(id)), 'a dispatch / local run keeps them');
});

test('#820 a dispatch WITHOUT `mutants` runs every non-mutant rig (nightly e2e rigs included) and no mutant rig; mutants=true / ci-full / a local run keep them; the release names it', () => {
  const run = (env: Record<string, string>) => {
    const f = path.join(os.tmpdir(), `sel-${process.pid}-${Math.random().toString(36).slice(2)}.txt`);
    fs.writeFileSync(f, 'pnpm-lock.yaml\n');
    const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', path.join(root, 'scripts/ci/rigs.mjs'), 'select', '--changed-file', f], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
    fs.rmSync(f, { force: true });
    return JSON.parse(r.stdout) as { mode: string; ids: string[]; skipped: { id: string; why: string }[] };
  };
  const file = readRigFile(root);
  const ci = file.rigs.filter((r) => r.class === 'RUNS_IN_CI');
  const nonMutant = ci.filter((r) => !isMutantRig(r.id)).map((r) => r.id).sort();
  const d = run({ CI_PATH_SELECTION: '0', CI_SKIP_MUTANTS: '1' });
  assert.deepEqual([...d.ids].sort(), nonMutant, 'every non-mutant rig runs — a nightly one included, none is dropped');
  assert.ok(ci.some((r) => r.nightly && !isMutantRig(r.id)) && d.ids.some((id) => file.rigs.find((r) => r.id === id)?.nightly), 'a nightly non-mutant rig is in the dispatch');
  assert.deepEqual(d.skipped.map((s) => s.id).sort(), ci.filter((r) => isMutantRig(r.id)).map((r) => r.id).sort(), 'exactly the mutant rigs are left out');
  assert.ok(d.skipped.every((s) => /mutants\.yml/.test(s.why)));
  assert.deepEqual([...run({ CI_PATH_SELECTION: '0', CI_SKIP_MUTANTS: '' }).ids].sort(), ci.map((r) => r.id).sort(), 'mutants=true (CI_SKIP_MUTANTS empty) / a local run: every rig');
  // the workflow wires the input and the env, and a red non-mutant rig still refuses the release (rg_full_ci_check keeps dispatch|push, release.sh keys MUTANTS_AFTER on the proof line)
  const wf = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(wf, /workflow_dispatch:\n\s+inputs:\n\s+mutants:\n[^\n]*\n\s+type: boolean\n\s+required: false\n\s+default: false/);
  assert.match(wf, /CI_SKIP_MUTANTS: \$\{\{ github\.event_name == 'workflow_dispatch' && !inputs\.mutants && '1' \|\| '' \}\}/);
  const gate = fs.readFileSync(path.join(root, 'scripts', 'release-gate.sh'), 'utf8');
  const rel = fs.readFileSync(path.join(root, 'scripts', 'release.sh'), 'utf8');
  const proof = /_RG_NO_MUTANTS="([^"]*)"/.exec(gate)?.[1] ?? '';
  assert.ok(proof.includes('mutant rigs NOT in this run') && rel.includes('*"mutant rigs NOT in this run"*) MUTANTS_AFTER=1'), 'a dispatch proof makes release.sh run mutants.yml on the tag');
  assert.equal((gate.match(/\$_RG_NO_MUTANTS/g) ?? []).length, 2, 'both dispatch proofs (found run, release-dispatched run) carry it');
});

// ---- #758: a timeout reads as a timeout, never as a red mutant run ----------------------------------------------------------------------------------------
const AUDIT_LOG_AT_CAP = ['ANCHORS: 50/50 resolve exactly once', 'CONTROL unmutated: pass=102 fail=0 skipped=0 -> CLEAN', ...Array.from({ length: 44 }, (_, i) => `KILLED   X${String(i + 1).padStart(2, '0')}-some-mutant                        fail=1/102`)].join('\n');
const at = (log: string) => ({ counts: parseRigCounts(log), log });

test('#758 judgeTimeout: the real shape of the timed-out audit run (44 KILLED, nothing else) is a CLEAN timeout', () => {
  const { counts, log } = at(AUDIT_LOG_AT_CAP);
  assert.equal(counts.pass, 44); assert.equal(counts.fail, 0);
  assert.equal(judgeTimeout(counts, log).clean, true);
});

test('#758 judgeTimeout: a surviving mutant, an unexpected kill, a bad anchor, a dirty control or a failed arm before the cap is NOT a clean timeout; an equivalent survivor is', () => {
  const dirty = (extra: string) => { const { counts, log } = at(`${AUDIT_LOG_AT_CAP}\n${extra}`); return judgeTimeout(counts, log).clean; };
  assert.equal(dirty('SURVIVED X45-a-mutant-that-lives                fail=0/102'), false);
  assert.equal(dirty('UNEXPECTED-KILL E01-field-order-in-the-line fail=2/143'), false);
  assert.equal(dirty('ANCHOR-BAD X07: src/shared/fanout-audit.ts matches 0×'), false);
  assert.equal(dirty('CONTROL unmutated: pass=101 fail=1 skipped=0 -> DIRTY'), false);
  assert.equal(dirty('MUTANTS: 1 BAD of 15'), false);
  assert.equal(dirty('FAIL something'), false);
  assert.equal(dirty('SURVIVED (equivalent, expected) E01-title-cut-at-120          fail=0/102'), true);
});

test('#758 judgeTimeout: nothing finished (a hang) or an arm skipped is red, not a slow rig', () => {
  const none = at('ANCHORS: 50/50 resolve exactly once');
  assert.equal(judgeTimeout(none.counts, none.log).clean, false);
  assert.equal(judgeTimeout({ run: 3, pass: 2, fail: 0, skipped: 1, source: 'x' }, 'KILLED a\nKILLED b').clean, false);
});

test('#758 mutantVerdict: rc 0 all green, 1 any red (a release becomes a pre-release), 3 only clean timeouts (named, no pre-release); a missing result and a dirty timeout are red', () => {
  const ok = (id: string) => ({ id, ok: true, why: 'ok', counts: { run: 5, pass: 5, fail: 0 } });
  const to = (id: string, clean: boolean) => ({ id, ok: false, why: 'timed out after 45 min', timedOut: true, timeoutClean: clean, counts: { run: 44, pass: 44, fail: 0 } });
  const want = ['a', 'b', 'c'];
  assert.equal(mutantVerdict(want, [ok('a'), ok('b'), ok('c')]).rc, 0);
  const t = mutantVerdict(want, [ok('a'), to('b', true), ok('c')]);
  assert.equal(t.rc, 3); assert.equal(t.red.length, 0); assert.match(t.timeouts[0], /`b` — timed out after 45 min.*0 failed, 0 surviving mutants/);
  assert.equal(mutantVerdict(want, [ok('a'), to('b', false), ok('c')]).rc, 1, 'a timeout with a surviving mutant is red');
  assert.equal(mutantVerdict(want, [ok('a'), ok('c')]).rc, 4, '#820: no result is NO VERDICT (rc 4), not red — a cancelled run opens no issue');
  const r0 = (tail: string) => ({ id: 'b', ok: false, why: 'command exited 2', counts: { run: 0, pass: 0, fail: 0 }, tail });
  assert.equal(mutantVerdict(want, [ok('a'), r0('Error: spawn ENOENT'), ok('c')]).rc, 4, '#820: exit 2 with run=0 and no mutant line = no verdict');
  assert.equal(mutantVerdict(want, [ok('a'), r0('ANCHOR-BAD M01: x matches 0×'), ok('c')]).rc, 1, 'a stale anchor is a real verdict');
  assert.equal(mutantVerdict(want, [ok('a'), r0('SURVIVED M02 foo'), ok('c')]).rc, 1, 'a surviving mutant is a real verdict');
  assert.equal(mutantVerdict(want, [ok('a'), { ...r0(''), counts: { run: 3, pass: 2, fail: 1 } }, ok('c')]).rc, 1, 'a red with run>0 is red');
  assert.equal(mutantVerdict(want, [to('a', true), ok('c')]).rc, 3, 'timeout beats incomplete');
  assert.equal(mutantVerdict(want, [r0('x'), { id: 'a', ok: false, why: 'command exited 1', counts: { run: 9, pass: 8, fail: 1 } }, ok('c')]).rc, 1, 'red beats incomplete');
  assert.equal(mutantVerdict(want, [to('a', true), { id: 'b', ok: false, why: 'command exited 1', counts: { run: 9, pass: 8, fail: 0 } }, ok('c')]).rc, 1, 'red + timeout = red');
  assert.equal(mutantVerdict(want, [{ ...to('a', true), timedOut: false }, ok('b'), ok('c')]).rc, 1, 'timeoutClean without timedOut is not a timeout');
});

test('#758 mutants-report.mjs: exit 0 / 1 / 3 on a result dir, and the body names a TIMEOUT as one', () => {
  const want = mutantParts(readRigFile(root), 1)[0];
  const run = (mk: (id: string, i: number) => object) => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'mutants-report-'));
    want.forEach((id, i) => fs.writeFileSync(path.join(dir, `r${i}.json`), JSON.stringify({ id, ...mk(id, i) })));
    const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', path.join(root, 'scripts', 'ci', 'mutants-report.mjs'), dir], { encoding: 'utf8' });
    fs.rmSync(dir, { recursive: true, force: true });
    return r;
  };
  const green = { ok: true, why: 'ok', counts: { run: 3, pass: 3, fail: 0 } };
  const timeout = { ok: false, why: 'timed out after 45 min', timedOut: true, timeoutClean: true, counts: { run: 44, pass: 44, fail: 0 } };
  const g = run(() => green); assert.equal(g.status, 0, g.stderr);
  const t = run((id) => (id === 'test:fanout-audit-mutants-2' ? timeout : green)); assert.equal(t.status, 3, t.stderr);
  assert.match(t.stdout, /TIMED OUT/); assert.match(t.stdout, /not a red mutant run/); assert.ok(!/mutant rig\(s\) red/.test(t.stdout), t.stdout);
  const r = run((id) => (id === 'test:fanout-audit-mutants-2' ? { ...timeout, timeoutClean: false } : green)); assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /1 of \d+ mutant rig\(s\) red/);
});

test('#820 ci.yml: every job\'s runs-on is the CI_RUNS_ON variable (default ubuntu-latest) and a pull_request from a fork never reaches it; mutants.yml has no push trigger (nightly + dispatch stay)', () => {
  const wf = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  const runsOn = wf.match(/^    runs-on: .*$/gm) ?? [];
  assert.equal(runsOn.length, 4, 'typecheck, tests, rigs, suite');
  for (const l of runsOn) {
    assert.match(l, /github\.event\.pull_request\.head\.repo\.full_name != github\.repository\) && 'ubuntu-latest' \|\| fromJSON\(vars\.CI_RUNS_ON \|\| '"ubuntu-latest"'\)/, l);
  }
  const mu = fs.readFileSync(path.join(root, '.github', 'workflows', 'mutants.yml'), 'utf8');
  assert.match(mu, /^on:\n  schedule:/m); assert.match(mu, /^  workflow_dispatch:/m);
  assert.ok(!/^  push:/m.test(mu), 'no push trigger');
  assert.match(mu, /max-parallel: 4\b/, '#820: the mutant matrix holds at most 4 runners');
  assert.match(mu, /fromJSON\(inputs\.runs_on \|\| vars\.CI_RUNS_ON/);
});

test('#820 rigWeight: pooling is CPU-bound (poolSpeedup caps the divisor), a heavy rig holds slots, the alone rigs weigh less when pooled rigs overlap them; the committed file is consistent', () => {
  const f = { rigConcurrency: 6 } as RigFile;
  assert.equal(rigWeight(f, { wallSec: 600, parallel: true }), 100, 'no poolSpeedup: wallSec / rigConcurrency');
  assert.equal(rigWeight({ ...f, poolSpeedup: 1.8 }, { wallSec: 360, parallel: true }), 200, 'poolSpeedup 1.8 caps 6 wide');
  assert.equal(rigWeight(f, { wallSec: 600, parallel: true, slots: 3 }), 300, 'slots 3 of 6 = 2 wide');
  assert.equal(rigWeight({ ...f, poolSpeedup: 1.8 }, { wallSec: 600 }), 600, 'an alone rig weighs its time when nothing overlaps it');
  assert.ok(Math.abs(rigWeight({ ...f, poolSpeedup: 1.8, rigOverlap: 1 }, { wallSec: 600 }) - 600 * (1 - 0.85 / 1.8)) < 1e-9, 'overlapped alone rig');
  assert.equal(rigWeight({ ...f, poolSpeedup: 1.8, rigOverlap: 1 }, { id: 'scripts/e2e-browser-tabs-mutants.mjs', wallSec: 600 }), 600, 'an alone MUTANT rig is never overlapped');
  const file = readRigFile(root);
  assert.ok((file.poolSpeedup ?? 0) >= 1 && (file.poolSpeedup ?? 99) <= (file.rigConcurrency ?? 1));
  assert.deepEqual(validateRigs(file, requiredRigIds(root).ids), [], 'no rig problem (slots need parallel and 1..rigConcurrency)');
  assert.ok(validateRigs({ ...file, rigs: file.rigs.map((r, i) => (i === 0 ? { ...r, slots: 2, parallel: false } : r)) }, []).some((p) => /slots 2 needs parallel/.test(p)));
});
