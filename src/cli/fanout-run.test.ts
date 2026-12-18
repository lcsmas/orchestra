// #605 — `orchestra fanout run`: argv, the dummy gate, the exit codes (0 merged · 3 parked · 2 refusal · 1 could not run). The loop itself: src/shared/fanout-loop.test.ts; the built CLI: scripts/e2e-fanout-run.mjs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runFanoutRun, RUN_USAGE } from './fanout-run.ts';
import type { FanoutDeps } from './fanout-state.ts';

const scen = (n: string): string => path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'shared', 'fanout-loop-scenarios', `${n}.json`);
const made: string[] = [];
const mk = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-run-cli-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const deps = (env: Record<string, string> = {}): FanoutDeps => ({ env: { ORCHESTRA_HOME: mk(), ...env }, cwd: '/', runner: () => ({ code: 1, stdout: '', stderr: '' }), now: () => '2026-11-25T10:00:00.000Z', readStdin: () => '' });
const DUMMY = { ORCHESTRA_FANOUT_DUMMY: '1' };

test('help: the usage names the exit codes and the gate', async () => {
  const r = await runFanoutRun(['--help'], deps());
  assert.equal(r.code, 0);
  assert.equal(r.stdout, `${RUN_USAGE}\n`);
  for (const w of ['0 every ticket merged', '3 the run ended with at least one parked ticket', '4 paused', '2 refusal', '1 could not run', 'ORCHESTRA_FANOUT_DUMMY=1']) assert.ok(RUN_USAGE.includes(w), w);
});
test('MUST-FAIL --scenario without ORCHESTRA_FANOUT_DUMMY=1 is refused ([run-scenario-gated], exit 2): nothing ran', async () => {
  const d = deps();
  const r = await runFanoutRun(['--scenario', scen('rts7')], d);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /^\[run-scenario-gated\]/);
  assert.equal(fs.existsSync(path.join(d.env.ORCHESTRA_HOME!, 'fanout')), false, 'no state was created');
  assert.equal((await runFanoutRun(['--scenario', scen('rts7')], deps({ ORCHESTRA_FANOUT_DUMMY: '0' }))).code, 2, 'only the value 1 opens the gate');
});
test('no scenario and no host route: the live loop cannot run — exit 1, named', async () => {
  const r = await runFanoutRun(['--tickets', 'A,B'], deps(DUMMY));
  assert.equal(r.code, 1);
  assert.match(r.stderr, /\[run-live-ports\]/);
});
test('argv refusals: --tickets with --plan, a positional, a bad minor policy, an unknown flag, a bad scenario', async () => {
  assert.match((await runFanoutRun(['--tickets', 'A', '--plan', 'p.json'], deps(DUMMY))).stderr, /\[run-plan-ambiguous\]/);
  assert.equal((await runFanoutRun(['A'], deps(DUMMY))).code, 1);
  assert.match((await runFanoutRun(['--minor-policy', 'maybe', '--scenario', scen('rts7')], deps(DUMMY))).stderr, /\[run-minor-policy\]/);
  assert.equal((await runFanoutRun(['--bogus'], deps(DUMMY))).code, 1);
  const bad = path.join(mk(), 's.json');
  fs.writeFileSync(bad, '{"version":2}');
  const r = await runFanoutRun(['--scenario', bad], deps(DUMMY));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /\[run-scenario-bad\]/);
});
test('exit 0: the 7-ticket scenario prints the closing report as JSON on stdout and the verdict on stderr', async () => {
  const r = await runFanoutRun(['--scenario', scen('rts7')], deps(DUMMY));
  assert.equal(r.code, 0, r.stderr.slice(-400));
  const j = JSON.parse(r.stdout);
  assert.equal(j.exit, 0);
  assert.deepEqual(j.report.merged, ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']);
  assert.deepEqual(j.dummy.violations, []);
  assert.match(r.stderr, /JUDGE: clean/);
});
test('#645: a NO SAFE OPTION ask parks nothing — exit 0, the report carries an (empty) irreversible list', async () => {
  const r = await runFanoutRun(['--scenario', scen('nosafe'), '--run', 'ns'], deps(DUMMY));
  assert.equal(r.code, 0);
  const rep = JSON.parse(r.stdout).report;
  assert.deepEqual(rep.parked, []);
  assert.deepEqual(rep.irreversible, []);
});
test('a run that already has a state is refused (the dummy world is rebuilt from the scenario)', async () => {
  const d = deps(DUMMY);
  assert.equal((await runFanoutRun(['--scenario', scen('held'), '--run', 'again'], d)).code, 0);
  const r = await runFanoutRun(['--scenario', scen('held'), '--run', 'again'], d);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /\[run-dummy-state-exists\]/);
});

test('608 m3: the help says what lifts a pause — `state set --run <id> --resume-run` — not just "run again" (a re-run of a paused run exits 4 at once)', () => {
  assert.match(RUN_USAGE, /orchestra fanout state set --run <id> --resume-run/);
  assert.doesNotMatch(RUN_USAGE, /paused \(resumable: run again\)/);
});
test('#723 --plan: a plan file with the old one-line text interface is refused [run-plan-invalid] naming its JSON path (exit 2), nothing ran', async () => {
  const f = path.join(mk(), 'plan.json');
  const old = { version: 1, tickets: [{ id: 'A', title: 'a', spec: 's', specText: 'the text of A', dependsOn: [] }, { id: 'B', title: 'b', spec: 's', specText: 'the text of B', dependsOn: ['A'] }], interfaces: { A: '`a.b` — kind: column; shape: string; where: src/a.ts' }, noSharedBehaviour: ['A-B'] };
  fs.writeFileSync(f, JSON.stringify(old));
  const d = deps(DUMMY);
  assert.match((await runFanoutRun(['--plan', f], d)).stderr, /^\[plan-tree-missing\] .* no base tree/, 'a plan file needs --no-tree-check, said by name');
  const r = await runFanoutRun(['--plan', f, '--no-tree-check'], d);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /^\[run-plan-invalid\][^]*\[plan-bad-shape\] interfaces\.A: expected array, received string/);
  assert.equal(fs.existsSync(path.join(d.env.ORCHESTRA_HOME!, 'fanout')), false, 'no state was created');
  fs.writeFileSync(f, JSON.stringify({ ...old, interfaces: { A: [{ name: 'a.b', kind: 'column', shape: 'string', where: { path: 'src/a.ts', new: false } }] } }));
  assert.doesNotMatch((await runFanoutRun(['--plan', f, '--no-tree-check'], deps(DUMMY))).stderr, /\[run-plan-invalid\]/, 'the object form is a plan (it goes on to the live-ports step)');
});

test('#821: --repo is a known flag, validated as owner/name before anything runs; the usage names it', async () => {
  assert.ok(RUN_USAGE.includes('--repo <owner/name>'));
  const r = await runFanoutRun(['--tickets', '1', '--repo', 'not a repo'], deps(DUMMY));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /^\[run-repo\].*--repo/);
  assert.match((await runFanoutRun(['--tickets', '1', '--repo', 'lcsmas/orchestra'], deps(DUMMY))).stderr, /\[run-live-ports\]/, 'a valid --repo parses (it then stops at the missing host)');
});

test('#977 argv: --not-before / --after-closed are validated BEFORE anything runs ([run-not-before] / [run-after-closed], exit 2) and named in the usage', async () => {
  for (const w of ['--not-before', '--after-closed', 'deferred.json', 'Never a shell wait loop']) assert.ok(RUN_USAGE.includes(w), w);
  const a = await runFanoutRun(['--not-before', 'next tuesday', '--scenario', scen('rts7')], deps(DUMMY));
  assert.equal(a.code, 2);
  assert.match(a.stderr, /^\[run-not-before\]/);
  const b = await runFanoutRun(['--after-closed', 'abc', '--scenario', scen('rts7')], deps(DUMMY));
  assert.equal(b.code, 2);
  assert.match(b.stderr, /^\[run-after-closed\]/);
  // a scenario whose forge cannot read an issue: the dummy refuses the hold, nothing runs
  const c = await runFanoutRun(['--after-closed', '965', '--scenario', scen('rts7')], deps(DUMMY));
  assert.equal(c.code, 2);
  assert.match(c.stderr, /\[run-after-closed\]/);
});
