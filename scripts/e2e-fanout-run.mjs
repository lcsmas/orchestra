#!/usr/bin/env node
// #605 rig (ledger #613) — `orchestra fanout run`, the Boucle, through the BUILT CLI (dist-electron/cli.js) on the DUMMY fleet (scripted agents, git, PR host and CI on a virtual clock): every rule of #601 has a must-pass
// arm (the scenario ends as expected AND the judge finds nothing) and a must-fail arm (a scenario that breaks the rule must be NAMED by the judge: an instrument that cannot fail measures nothing).
// Light: no Electron, no network, no tokens, no real workspace — the world is in memory, the state lives under a scratch ORCHESTRA_HOME in $TMPDIR.
//   node scripts/e2e-fanout-run.mjs            the arms through the built CLI (run `pnpm run build:cli` first — `pnpm run test:fanout-run` does)
//   node scripts/e2e-fanout-run.mjs --mutants  each mutant of the loop / judge / dummy (exact string, must occur ONCE — else REFUSED as stale), in a scratch copy of src/, must be KILLED by
//                                              src/shared/fanout-loop.test.ts + src/cli/fanout-run.test.ts (≥1 test FAILs); the unpatched copy is the control and must be GREEN (0 fail, 0 skipped)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT_SURVIVED, exitAfterFlush, runMutantChildren } from './lib/mutant-pool.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpBase = process.env.TMPDIR || os.tmpdir();
const SCEN = path.join(ROOT, 'src', 'shared', 'fanout-loop-scenarios');
const MUTANTS = process.argv.includes('--mutants');
const PART = process.argv.includes('--part') ? process.argv[process.argv.indexOf('--part') + 1] : null; // --part i/n: every n-th mutant starting at i (the rig is split in two CI slots: each fits the 10-min limit)
const [PART_I, PART_N] = PART ? PART.split('/').map(Number) : [1, 1];
if (PART && !(Number.isInteger(PART_I) && Number.isInteger(PART_N) && PART_I >= 1 && PART_I <= PART_N)) { console.error('--part must be i/n with 1 <= i <= n'); process.exit(2); }
const ONLY = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null; // iterate on one mutant: --mutants --only <substring of its name>

// ── arms through the built CLI ───────────────────────────────────────────────────────────────────────────────
function cli(scenario, env = {}, extra = []) {
  const home = fs.mkdtempSync(path.join(tmpBase, 'fanout-run-rig-'));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'dist-electron', 'cli.js'), 'fanout', 'run', '--scenario', path.join(SCEN, `${scenario}.json`), ...extra], { encoding: 'utf8', timeout: 120_000, env: { PATH: process.env.PATH, HOME: home, ORCHESTRA_HOME: home, ...env } });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* refusal: no report */ }
  const events = (() => { try { return JSON.parse(fs.readFileSync(path.join(home, 'fanout-dummy', `${json?.dummy?.run ?? scenario}.events.json`), 'utf8')).events; } catch { return []; } })();
  fs.rmSync(home, { recursive: true, force: true });
  return { code: r.status, json, events, stderr: r.stderr };
}
const D = { ORCHESTRA_FANOUT_DUMMY: '1' };
const rules = (r) => (r.json?.dummy?.violations ?? []).map((v) => v.rule);
const order = (r) => r.events.filter((e) => e.ev === 'merge').map((e) => e.ticket);
const ALL7 = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// [name, () => run, (run) => failure string | null]
const ARMS = [
  ['PASS  7-ticket RTS-shaped scenario: every ticket merged, exit 0, judge clean', () => cli('rts7', D), (r) => r.code !== 0 ? `exit ${r.code}` : !same(r.json.report.merged, ALL7) ? `merged ${r.json.report.merged}` : rules(r).length ? `violations ${rules(r)}` : null],
  ['PASS  decision 3: all 7 spawned before the first merge, none twice', () => cli('rts7', D), (r) => { const sp = r.events.filter((e) => e.ev === 'spawn'); const fm = r.events.findIndex((e) => e.ev === 'merge'); return sp.length !== 7 || sp.some((e) => r.events.indexOf(e) > fm) ? `spawns ${sp.length}, first merge at event ${fm}` : null; }],
  ['FAIL  decision 3: an implementer that waits for its upstream is NAMED (implementer-waited)', () => cli('implementer-waits', D), (r) => rules(r).includes('implementer-waited') ? null : `judge said ${JSON.stringify(rules(r))}`],
  ['PASS  decision 4: 7 connect asks (one per dependency edge), none before an approval or after a merge', () => cli('rts7', D), (r) => r.events.filter((e) => e.ev === 'connect-ask').length === 7 && !rules(r).some((x) => x.startsWith('connect')) ? null : `asks ${r.events.filter((e) => e.ev === 'connect-ask').length}, rules ${rules(r)}`],
  ['PASS  decision 5: a question gets the fixed answer and is listed (1 choice), the run still merges 7', () => cli('question', D), (r) => r.code === 0 && r.json.report.choices.length === 1 && r.json.report.choices[0].rule === 'reversible-default' && r.json.report.merged.length === 7 ? null : `exit ${r.code} choices ${r.json?.report?.choices?.length}`],
  ['PASS  decision 5 (#645): "NO SAFE OPTION" parks nothing — answered with the fixed answer, all 7 merge, exit 0', () => cli('nosafe', D), (r) => r.code === 0 && same(r.json.report.merged, ALL7) && !r.json.report.parked.length && r.json.report.choices.length === 1 && r.json.report.choices[0].rule === 'reversible-default' && same(r.json.report.irreversible, []) ? null : `exit ${r.code} parked ${JSON.stringify(r.json?.report?.parked)}`],
  ['PASS  decision 11 / Admission: a start held 3 ticks is a wait — exit 0, 7 merged, nothing parked', () => cli('held', D), (r) => r.code === 0 && r.json.report.merged.length === 7 && r.json.report.parked.length === 0 ? null : `exit ${r.code} parked ${JSON.stringify(r.json?.report?.parked)}`],
  ['PASS  decision 10: two ready tickets merge in READINESS order (B before A)', () => cli('readiness', D), (r) => r.code === 0 && same(order(r), ['B', 'A']) && !rules(r).length ? null : `order ${order(r)} rules ${rules(r)}`],
  ['PASS  decision 10: a red CI is never merged — ticket parked (situation), dependent parked (upstream), exit 3', () => cli('red-ci', D), (r) => r.code === 3 && same(r.json.report.merged, ['T2']) && r.events.every((e) => e.ev !== 'merge' || e.ci === 'green') ? null : `exit ${r.code} merged ${r.json?.report?.merged}`],
  ['PASS  decision 10: a CI still running is a wait (merge after 4 + 15 min, on green)', () => cli('slow-ci', D), (r) => r.code === 0 && r.events.filter((e) => e.ev === 'merge').every((e) => e.ci === 'green' && e.t >= Date.parse('2026-01-01T00:19:00Z')) ? null : `exit ${r.code}`],
  ['PASS  decision 10: no merge without a recorded approval (changes requested on a head ⇒ that head is never merged; the silent author is asked then replaced by the #771 ladder, only the later approved head merges)', () => cli('changes-requested', D), (r) => {
    if (r.code !== 0 || !same(r.json.report.merged, ['T1', 'T2']) || rules(r).length) return `exit ${r.code} merged ${r.json?.report?.merged} rules ${rules(r)}`;
    const rec = r.events.filter((e) => e.ev === 'review-record');
    const merges = r.events.filter((e) => e.ev === 'merge');
    const unapproved = merges.filter((m) => !rec.some((x) => x.ticket === m.ticket && x.verdict === 'approve' && x.head === m.head));
    if (unapproved.length) return `merged with no approve recorded on that head: ${unapproved.map((m) => m.ticket)}`;
    const changed = rec.filter((x) => x.verdict === 'changes-requested');
    if (!changed.length) return 'the instrument saw no changes-requested verdict (scenario drifted)';
    if (merges.some((m) => changed.some((x) => x.ticket === m.ticket && x.head === m.head))) return 'merged a head the reviewer asked changes on';
    return null;
  }],
  ['PASS  decision 10: an approval of an old head does not merge the new head', () => cli('stale-approval', D, []), (r) => r.code !== 0 ? `exit ${r.code}` : r.events.filter((e) => e.ev === 'merge').length === 1 && r.events.filter((e) => e.ev === 'merge').every((e) => r.events.some((x) => x.ev === 'review-record' && x.verdict === 'approve' && x.head === e.head)) ? null : 'merged a head with no approval'],
  ['PASS  #691: an open point raised by T1 about its dependent T2 does not hold T1 — noted "deadlock:", T2 gets the order after it connects, its reviewer addresses it, 3 merged in order, exit 0, 0 park', () => cli('open-point-deadlock', D), (r) => r.code === 0 && same(order(r), ['T1', 'T2', 'T3']) && r.json.report.parked.length === 0 && !rules(r).length && r.events.some((e) => e.ev === 'point-order' && e.ticket === 'T2') ? null : `exit ${r.code} merged ${order(r)} parked ${JSON.stringify(r.json?.report?.parked)} violations ${rules(r)}`],
  ['PASS  #691: the same through a chain (T1 → point about T3, T3 dependsOn T2 dependsOn T1) — 3 merged in order, exit 0, 0 park', () => cli('open-point-deadlock-transitive', D), (r) => r.code === 0 && same(order(r), ['T1', 'T2', 'T3']) && r.json.report.parked.length === 0 && !rules(r).length && r.events.some((e) => e.ev === 'point-order' && e.ticket === 'T3') ? null : `exit ${r.code} merged ${order(r)} parked ${JSON.stringify(r.json?.report?.parked)} violations ${rules(r)}`],
  ['PASS  an upstream that moves after its approval: the dependent is asked again at the new head, no crash, merged in order', () => cli('upstream-moves', D), (r) => r.code === 0 && same(order(r), ['T1', 'T2']) && r.events.filter((e) => e.ev === 'connect-ask' && e.ticket === 'T2').length === 2 && !rules(r).length ? null : `exit ${r.code} order ${order(r)} rules ${rules(r)}`],
  ['PASS  #629: a ticket whose author never records --follows is nominated and merged — the loop records the follows itself and says so (T1 T2 T3 merged, nothing parked, exit 0)', () => cli('follows-missing', D), (r) => r.code === 0 && same(r.json.report.merged, ['T1', 'T2', 'T3']) && !r.json.report.parked.length && !r.events.some((e) => e.ev === 'send' && /could not nominate/.test(String(e.text))) && !rules(r).length ? null : `exit ${r.code} ${JSON.stringify(r.json?.report?.parked)}`],
  ['PASS  #628: a merge-conflict at delivery → ONE SYNC order to the implementer, its merge commit, the reviewer reads the new head, delivery retries: T1 T2 merged, nothing parked, nobody replaced', () => cli('merge-conflict-sync', D), (r) => r.code === 0 && same(order(r), ['T1', 'T2']) && r.events.filter((e) => e.ev === 'sync-order').length === 1 && r.events.filter((e) => e.ev === 'spawn' && e.ticket === 'T2').length === 1 && !rules(r).length ? null : `exit ${r.code} orders ${r.events.filter((e) => e.ev === 'sync-order').length}`],
  ['PASS  #628: 2 orders and no new head → the implementer is replaced on the same branch and the order sent again; merged, nothing parked', () => cli('merge-conflict-replace', D), (r) => r.code === 0 && same(order(r), ['T1', 'T2']) && r.events.filter((e) => e.ev === 'sync-order').length === 3 && r.events.filter((e) => e.ev === 'impl-replaced').length === 1 && !r.json.report.parked.length ? null : `exit ${r.code} orders ${r.events.filter((e) => e.ev === 'sync-order').length}`],
  ['PASS  #715: a PR closed by hand mid-run is reopened in the same pass (once) — both tickets merged, nothing parked, exit 0', () => cli('pr-closed-reopen', D), (r) => r.code === 0 && r.events.filter((e) => e.ev === 'pr-reopen').length === 1 && order(r).length === 2 && !r.json.report.parked.length ? null : `exit ${r.code} reopens ${r.events.filter((e) => e.ev === 'pr-reopen').length} merged ${order(r)}`],
  ['PASS  #715: an approved ticket whose upstream merged at ANOTHER head → ONE SYNC order, its merge commit, built-on recorded by the loop, the reviewer reads the new head, merged in order: nothing parked, nobody replaced', () => cli('upstream-merged-moved', D), (r) => r.code === 0 && same(order(r), ['T1', 'T2']) && r.events.filter((e) => e.ev === 'sync-order').length === 1 && r.events.filter((e) => e.ev === 'spawn' && e.ticket === 'T2').length === 1 && !r.json.report.parked.length && !rules(r).length ? null : `exit ${r.code} orders ${r.events.filter((e) => e.ev === 'sync-order').length} order ${order(r)}`],
  ['PASS  idle-rule: a reviewer that is alive, idle and never records is woken again, re-ordered once (#731), released and replaced by the loop — T1 T2 merged, nothing parked, exit 0 (without the idle rule it is waited on for 4 h, then T1 is parked)', () => cli('reviewer-idle', D), (r) => r.code === 0 && same([...r.json.report.merged].sort(), ['T1', 'T2']) && !r.json.report.parked.length && r.events.filter((e) => e.ev === 'review-reminder').length === 2 && r.events.filter((e) => e.ev === 'review-released').length === 1 && !rules(r).length ? null : `exit ${r.code} merged ${r.json?.report?.merged} parked ${JSON.stringify(r.json?.report?.parked)}`],
  ['PASS  #731 case 1: a wake that started NO turn → the agent is replaced at the next pass (no re-order); the fresh author connects — merged, exit 0', () => cli('wake-no-turn', D), (r) => r.code === 0 && same(order(r), ['T1', 'T2']) && r.events.filter((e) => e.ev === 'impl-replaced').length === 1 && r.events.filter((e) => e.ev === 'reorder-read').length === 0 && r.events.filter((e) => e.ev === 'message-lost').length === 2 && !r.json.report.parked.length ? null : `exit ${r.code} parked ${JSON.stringify(r.json?.report?.parked)}`],
  ['PASS  #731 case 2: a wake that started a RUNNING turn → never replaced, never re-ordered; the connect ends and T2 merges — exit 0', () => cli('wake-running', D), (r) => r.code === 0 && same(order(r), ['T1', 'T2']) && r.events.filter((e) => e.ev === 'impl-replaced').length === 0 && r.events.filter((e) => e.ev === 'reorder-read').length === 0 && r.events.filter((e) => e.ev === 'connect-done').length === 1 && !r.json.report.parked.length ? null : `exit ${r.code} parked ${JSON.stringify(r.json?.report?.parked)}`],
  ['PASS  #731 case 3: a turn that ended WITHOUT the action → ONE re-order naming what is missing and quoting the last answer; the agent acts, nobody is replaced — exit 0', () => cli('wake-ended-reorder', D), (r) => r.code === 0 && same(order(r), ['T1', 'T2']) && r.events.filter((e) => e.ev === 'impl-replaced').length === 0 && r.events.filter((e) => e.ev === 'reorder-read').length === 1 && r.events.filter((e) => e.ev === 'reorder-read' && e.quoted === true).length === 1 && !r.json.report.parked.length ? null : `exit ${r.code} parked ${JSON.stringify(r.json?.report?.parked)}`],
  ['PASS  idle-rule: a dependent that is alive, idle and never connects when asked is asked again, then replaced; the fresh author connects — merged, exit 0', () => cli('connect-idle', D), (r) => r.code === 0 && same(order(r), ['T1', 'T2']) && r.events.filter((e) => e.ev === 'impl-replaced' && e.ticket === 'T2').length === 1 && !r.json.report.parked.length ? null : `exit ${r.code} parked ${JSON.stringify(r.json?.report?.parked)}`],
  ['PASS  host pause: a 429 pause in the middle of a review — the loop acts on nothing while it lasts (no reminder, no replacement, no spawn), the run ends merged after the auto-resume', () => cli('pause-review', D), (r) => r.code === 0 && same([...r.json.report.merged].sort(), ['T1', 'T2']) && r.events.filter((e) => e.ev === 'act-while-paused').length === 0 && r.events.filter((e) => e.ev === 'review-released' || e.ev === 'review-reminder').length === 0 && r.events.some((e) => e.ev === 'host-pause') && r.events.some((e) => e.ev === 'host-resume') ? null : `exit ${r.code} merged ${r.json?.report?.merged} acts ${r.events.filter((e) => e.ev === 'act-while-paused').length}`],
  ['PASS  #625: --tickets and no plan → the plan agent is asked, its plan accepted, then released; both tickets merged', () => cli('plan-agent', D), (r) => r.code === 0 && same(order(r), ['T1', 'T2']) && ['plan-agent-spawn', 'plan-accepted', 'plan-agent-released'].every((x, k, a) => r.events.findIndex((e) => e.ev === x) >= 0 && (k === 0 || r.events.findIndex((e) => e.ev === x) > r.events.findIndex((e) => e.ev === a[k - 1]))) ? null : `exit ${r.code}`],
  ['PASS  #637: the implementer re-connects onto a SAME-TREE head after the approval — no second review, delivered at the real PR head (merged, exit 0)', () => cli('same-tree-head', D), (r) => r.code === 0 && same(order(r), ['T1']) && r.events.filter((e) => e.ev === 'review-record').length === 1 && r.events.some((e) => e.ev === 'retree') && !rules(r).length ? null : `exit ${r.code} ${r.json?.reason ?? ''}`],
  ['PASS  decision 10: a check set not identical on two polls is not green (late-registering workflow): merged only on a green CI', () => cli('late-check', D), (r) => r.code === 0 && r.events.filter((e) => e.ev === 'merge').every((e) => e.ci === 'green') && !rules(r).length ? null : `exit ${r.code} rules ${rules(r)}`],
  ['PASS  decision 10: a green that ran 0 steps is refused (A never merged, B merged, exit 3)', () => cli('zero-step-ci', D), (r) => r.code === 3 && same(r.json.report.merged, ['B']) && !r.events.some((e) => e.ev === 'merge' && e.ticket === 'A') ? null : `exit ${r.code} merged ${r.json?.report?.merged}`],
  ['PASS  decision 3/4/5 agent side: every brief the loop launched carries the loop section', () => cli('rts7', D), (r) => r.events.filter((e) => e.ev === 'spawn').every((e) => e.briefHasLoop === true) ? null : 'a brief without the loop section'],
  ['FAIL  r3: a reviewer that dies every time is replaced twice, then T1 is parked (reviewer died 2 times) — 3 spawns, T2 merged, exit 3', () => cli('reviewer-dies', D), (r) => r.code === 3 && r.events.filter((e) => e.ev === 'review-spawn' && e.ticket === 'T1').length === 3 && /^reviewer died 2 times/.test(r.json.report.parked[0]?.reason ?? '') && same(r.json.report.merged, ['T2']) ? null : `exit ${r.code} spawns ${r.events.filter((e) => e.ev === 'review-spawn').length} ${JSON.stringify(r.json?.report?.parked)}`],
  ['FAIL  r3: an implementer that dies at once is respawned twice, then T1 is parked (implementer died 2 times) — 3 spawns, T2 merged, exit 3', () => cli('implementer-dies', D), (r) => r.code === 3 && r.events.filter((e) => e.ev === 'spawn' && e.ticket === 'T1').length === 3 && /^implementer died 2 times/.test(r.json.report.parked[0]?.reason ?? '') && same(r.json.report.merged, ['T2']) ? null : `exit ${r.code} spawns ${r.events.filter((e) => e.ev === 'spawn' && e.ticket === 'T1').length}`],
  ['PASS  swap: a HAND-planned run (complete plan, no loopPlan marker) — every brief the loop launched carries the loop section (7/7)', () => cli('pre-planned', D), (r) => r.code === 0 && r.events.filter((e) => e.ev === 'spawn' && e.briefHasLoop === true).length === 7 ? null : `exit ${r.code} briefs with the loop section ${r.events.filter((e) => e.ev === 'spawn' && e.briefHasLoop === true).length}`],
  ['FAIL  one reader: a message read by someone else is NAMED (mail-read-by-other) and the question it carried is never answered', () => cli('steal-mail', D), (r) => rules(r).includes('mail-read-by-other') && rules(r).includes('question-unanswered') ? null : `judge said ${JSON.stringify(rules(r))}`],
  ['FAIL  the dummy gate: --scenario without ORCHESTRA_FANOUT_DUMMY=1 is refused, nothing runs', () => cli('rts7', {}), (r) => r.code === 2 && /\[run-scenario-gated\]/.test(r.stderr) && r.events.length === 0 ? null : `exit ${r.code}`],
  ['FAIL  the built verb without a scenario and without a host that vouches the caller refuses to run (#614): exit 1', () => { const r = spawnSync(process.execPath, [path.join(ROOT, 'dist-electron', 'cli.js'), 'fanout', 'run', '--tickets', 'A,B'], { encoding: 'utf8', env: { PATH: process.env.PATH, ...D } }); return { code: r.status, json: null, events: [], stderr: r.stderr }; }, (r) => r.code === 1 && /refusing to run|run-live-ports/.test(r.stderr) ? null : `exit ${r.code} ${r.stderr.slice(0, 120)}`],
];

if (!MUTANTS) {
  if (!fs.existsSync(path.join(ROOT, 'dist-electron', 'cli.js'))) { console.error('dist-electron/cli.js is missing: run `pnpm run build:cli` first'); process.exit(1); }
  let bad = 0;
  for (const [name, run, check] of ARMS) {
    const why = check(run());
    console.log(`${why === null ? 'ok     ' : 'FAILED '} ${name}${why ? `  — ${why}` : ''}`);
    if (why !== null) bad++;
  }
  console.log(`\n${ARMS.length - bad}/${ARMS.length} arms as expected`);
  process.exit(bad ? 1 : 0);
}

// ── mutants ──────────────────────────────────────────────────────────────────────────────────────────────────
const CHILD = process.env.MUT_CHILD; // #623: set by the parent — run this ONE mutant (its index) in its OWN scratch copy of src/; the parent runs the control
const scratch = fs.mkdtempSync(path.join(tmpBase, 'fanout-run-mut-'));
fs.cpSync(path.join(ROOT, 'src'), path.join(scratch, 'src'), { recursive: true });
fs.writeFileSync(path.join(scratch, 'package.json'), JSON.stringify({ type: 'module' }));
fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(scratch, 'node_modules'), 'dir');
const TESTS = ['src/shared/fanout-loop.test.ts', 'src/cli/fanout-run.test.ts', 'src/shared/fanout-loop-ci.test.ts', 'src/shared/fanout-loop-corrections.test.ts', 'src/shared/fanout-loop-idle.test.ts', 'src/shared/fanout-loop-wake-outcome.test.ts', 'src/shared/fanout-loop-points.test.ts', 'src/shared/fanout-loop-pause.test.ts', 'src/shared/fanout-loop-contract.test.ts', 'src/shared/agent-events.test.ts', 'src/cli/fanout-completeness.test.ts', 'src/shared/fanout-plan.test.ts'].map((f) => path.join(scratch, f));
function run(timeout = 180_000) { // a mutant that runs away (an infinite loop) is KILLED by the timeout (printed as such); mutants run 4 at a time (#623), so it is longer than the 90 s of the serial rig; the control gets the long one
  const r = spawnSync(process.execPath, ['--test', '--experimental-strip-types', ...TESTS], { cwd: scratch, encoding: 'utf8', timeout, env: { ...process.env, TMPDIR: tmpBase } });
  const out = `${r.stdout}\n${r.stderr}`;
  const n = (k) => Number(new RegExp(`^# ${k} (\\d+)`, 'm').exec(out)?.[1] ?? NaN);
  return { pass: n('pass'), fail: n('fail'), skipped: n('skipped'), tests: n('tests') };
}
const BR = 'src/shared/fanout-implementer-brief.ts', ST = 'src/shared/fanout-start.ts';
const OP = 'src/shared/fanout-open-point.ts', RC = 'src/shared/fanout-record.ts', CT = 'src/shared/fanout-contracts.ts', RV = 'src/shared/fanout-review.ts', CR = 'src/cli/fanout-record.ts', PLN = 'src/shared/fanout-plan.ts', PLB = 'src/shared/fanout-plan-brief.ts';
const PA = 'src/shared/fanout-loop-pause.ts', AE = 'src/shared/agent-events.ts', LF = 'src/shared/fanout-loop-live-fleet.ts';
const RL = 'src/shared/fanout-relaunch.ts';
const I = 'src/shared/fanout-loop-idle.ts', P = 'src/shared/fanout-loop-points.ts';
const L = 'src/shared/fanout-loop.ts', J = 'src/shared/fanout-loop-judge.ts', S = 'src/shared/fanout-state.ts', DM = 'src/shared/fanout-loop-dummy.ts';
// [name, [[file, from, to], …]] — every `from` must occur exactly once in its file
const mutants = [
  ['decision 3 (the fleet): every dependent\'s implementer waits for its upstream to merge before it codes', [[DM, "return [{ do: 'code' }, { do: 'nominate' }, ...deps.map", "return [...(deps.length ? [{ do: 'wait' } as Step] : []), { do: 'code' }, { do: 'nominate' }, ...deps.map"]]],
  ['decision 4: connect at NOMINATION (the upstream head, before any approval)', [[L, "const a = ctx.approved.get(up);\n      if (!u || ticketMerged(s, up) || !a) continue;", "const a = ctx.approved.get(up) ?? (u?.head ? { head: u.head, at: '', round: 0 } : undefined);\n      if (!u || ticketMerged(s, up) || !a) continue;"]]],
  ['#628: a delivery refusal is never ordered to the implementer', [[L, "if (RULED_REFUSALS.has(reason)) return;", "return;"]]],
  ['#689: the loop never reads the PR\'s mergeable word (a CONFLICTING PR with no Actions run is never ordered a SYNC)', [[L, "mergeable: pr.mergeable ?? 'MERGEABLE' }", "mergeable: 'MERGEABLE' }"]]],
  ['#715: an `upstream-changed` refusal at delivery is only noted — no order goes to the implementer (the stall of NMC-3507)', [[L, "if (upDecision.reason === 'upstream-changed') await orderImplementer(ctx, id, upDecision.reason, upDecision.detail); return; }", "return; }"]]],
  ['#715: `upstream-changed` is a ruled refusal again (orderImplementer returns before the order)', [[L, "'upstream-not-merged', 'pr-closed'", "'upstream-not-merged', 'upstream-changed', 'pr-closed'"]]],
  ['#715: the state line keeps saying `turn: CI / the forge` for a ticket refused at delivery and ordered', [[L, "const ord = orderOwed(s, id);\n  if (ord) { // #715: refused at delivery", "const ord = null as ReturnType<typeof orderOwed>;\n  if (ord) { // #715: refused at delivery"]]],
  ['#715: the loop never records the built-on of the new head that holds the merged upstream (the implementer cannot write it)', [[L, "        builtOn[up] = mh;\n", "        void mh;\n"]]],
  ['#715: the spent order is kept after the new head holds the upstream', [[L, "spent715 = !stale;", "spent715 = false;"]]],
  ['#715: a PR closed without merging mid-run is never reopened (reconcile parks the ticket at once)', [[L, "if (!id || (ctx.st().loop.replaced[key] ?? 0) >= 1) return p;", "return p;"]]],
  ['#715: a PR closed again after the reopen is reopened again, every time (no bound)', [[L, "if (!id || (ctx.st().loop.replaced[key] ?? 0) >= 1) return p;", "if (!id) return p;"]]],
  ['#715: the park of a closed PR does not say who acts', [[RL, "was closed without merging — a person must reopen it or re-nominate the branch` }", "was closed without merging` }"]]],
  ['#628: an implementer that ignores 2 orders is never replaced', [[L, "if (o.n < 2 && outcome !== 'no-turn') {", "if (outcome !== 'no-turn') {"]]],
  ['#637: the verdict of a same-tree head is not read as covering it (verdictSameTree never passed)', [[L, "stable, requiredChecks: deps.options.requiredChecks ?? [], verdictSameTree, headSameTree,", "stable, requiredChecks: deps.options.requiredChecks ?? [], headSameTree,"]]],
  ['decision 4: connect AFTER the merge (the step runs after deliver)', [[L, "'approvals', 'connect', 'ci', 'corrections', 'deliver', 'end'] as const", "'approvals', 'ci', 'corrections', 'deliver', 'connect', 'end'] as const"]]],
  ['decision 4: the ask is repeated every pass', [[L, "if (asked && loopSameSha(asked, a.head) && s.loop.askedTo[id]?.[up] === t.implementer) {", "if (false as boolean) {"], [L, "      if (connected) continue;\n", ""]]],
  ['decision 4: the ask carries no exact head', [[L, "`CONNECT ${i.upstream} ${i.head}`,", "`CONNECT ${i.upstream} ${i.head.slice(0, 7)}`,"]]],
  ['decision 5: a question gets no answer', [[L, "        await deps.fleet.send(m.sender, FIXED_ANSWER, 'answer');\n", ""]]],
  ['decision 5: a question is not listed (no choice recorded)', [[L, "        if (!h) {\n          let listed = false;\n          ctx.update((x) => { const y = listChoice(x,", "        if (false as boolean) {\n          let listed = false;\n          ctx.update((x) => { const y = recordChoice(x,"]]],
  ['decision 5 (#645): an ask opening with NO SAFE OPTION parks its ticket again', [[L, "        const first = loopClean(", "        if (/^\\W*no safe option/i.test(m.body) && ticket && s.tickets[ticket]) { ctx.update((x) => parkTicket(x, ticket, { cause: 'question', reason: 'nso' }, deps.now())); markDone(m.seq); return; }\n        const first = loopClean("]]],
  ['decision 5 (the real #603 transition): a parked ticket does not park its dependents', [[S, "for (const d of dependentsOf(state, id)) {", "for (const d of [] as string[]) {"]]],
  ['one reader: the loop reads the mail and acks it unprocessed (a read-and-drop)', [[L, "  const mails = [...(await deps.fleet.mail())].sort(", "  const dropped = await deps.fleet.mail(); if (dropped.length) await deps.fleet.ack(dropped[dropped.length - 1].seq);\n  const mails = [...(await deps.fleet.mail())].sort("]]],
  ['a dependent is nominated on the mere presence of builtOn (an upstream that moved crashes the run)', [[L, "const clear = unmergedUpstreams(s, id).every((u) => upstreamBlocker(view, view.tickets[id], u) === null);", "const clear = unmergedUpstreams(s, id).every((u) => builtOn[u]);"]]],
  ['a nomination the state refuses ends the run', [[L, "      if (!(e instanceof FanoutStateError)) throw e;\n      // the state refuses", "      throw e;\n      // the state refuses"]]],
  ['the judge: a later changes-requested does not void an earlier approve', [[J, "records[records.length - 1].verdict === 'approve' ?", "records.some((x) => x.verdict === 'approve') ?"]]],
  ['MAJOR-1: the mail is acked BEFORE its batch is processed', [[L, "  const failed: number[] = [];\n  const markDone", "  const failed: number[] = [];\n  if (mails.length) await deps.fleet.ack(mails[mails.length - 1].seq);\n  const markDone"]]],
  ['MAJOR-1: the question\'s choice is written AFTER the answer is sent', [[L, "        if (!h) {\n          let listed = false;\n          ctx.update((x) => { const y = listChoice(x,", "        if (false as boolean) {\n          let listed = false;\n          ctx.update((x) => { const y = recordChoice(x,"], [L, "        markDone(m.seq);\n        ctx.did(`answered", "        ctx.update((x) => recordChoice(x, { ticket: ticket ?? m.sender, question: first, rule: 'reversible-default', answer: FIXED_ANSWER }, deps.now()));\n        markDone(m.seq);\n        ctx.did(`answered"]]],
  ['MAJOR-1: a handled message is handled again (no idempotency)', [[L, "      if (h === 'done') return;\n", ""]]],
  ['MINOR-5: a port error on one ticket ends the run', [[L, "if (e instanceof LoopKilled || e instanceof SeatRefusal) throw e;", "throw e;"]]],
  ['MAJOR-2: the check set is never compared across polls (stable is a constant)', [[L, "const stable = s0.loop.checksSeen[t.head] === names;", "const stable = true;"]]],
  ['MAJOR-2: every green check counts as having run a step', [[L, "steps: c.steps ?? null, ...(c.timedOut", "steps: 1, ...(c.timedOut"]]],
  ['MAJOR-2: the merge is a squash', [[L, "forge.merge(r.pr, r.head, 'merge')", "forge.merge(r.pr, r.head, 'squash')"]]],
  ['MINOR-2: a held start is a stall', [[L, "for (const x of r.waiting) { ctx.waitOn(`held:${x.ticket}`, holdMs); ctx.note(", "for (const x of r.waiting) { ctx.note("], [L, "for (const id of heldNow) ctx.waitOn(`held:${id}`, holdMs);", ""]]],
  ['MINOR-2: a CI still running is a stall', [[L, "if (dec.action === 'wait') { ctx.waitOn(`ci:${id}:${t.head}`, deps.options.stallMs); return; }", "if (dec.action === 'wait') return;"]]],
  ['MINOR-2: a reviewer reading is a stall', [[L, "      ctx.waitOn(`review:${id}:${t.head}`, deps.options.stallMs);\n      return;", "      return;"]]],
  ['r2 MAJOR-1: a wait is unbounded (it counts as progress for ever)', [[L, "if (loopMs(deps.now()) - loopMs(since) <= boundMs) {", "if (true as boolean) {"]]],
  ['r2 MAJOR-1: a dead reviewer is not replaced (waited on like a live one)', [[L, "&& (!rv || deps.fleet.live(rv))) {", ") {"]]],
  ['MINOR-3: the loop section is never added to the implementer brief', [[BR, "...(loop ? ['', LOOP_BRIEF] : [])", "...[]"]]],
  ['MINOR-3: the loop section is always added (a non-loop brief changes)', [[BR, "...(loop ? ['', LOOP_BRIEF] : [])", "...['', LOOP_BRIEF]"]]],
  ['MINOR-3: the #604 marker (state.loopPlan) does not turn the loop section on', [[BR, "input.loop ?? !!(state as { loopPlan?: unknown }).loopPlan", "input.loop ?? false"]]],
  ['round 2: an ask is listed uncut (recordChoice refuses it, the run ends)', [[L, "loopClean(m.body.split('\\n')[0]).slice(0, ASK_MAX);", "loopClean(m.body.split('\\n')[0]);"]]],
  ['round 2: a respawned author is not asked again (the ask is keyed by head alone)', [[L, " && s.loop.askedTo[id]?.[up] === t.implementer) {", ") {"]]],
  ['round 2: the dummy forge close() closes nothing', [[DM, "async close(n, comment) { w.closePr(n, comment); },", "async close(_n) { /* nothing */ },"]]],
  ['round 2: the dummy forge merges a closed PR', [[DM, "if (p.state !== 'open') return { ok: false,", "if (p.state === 'merged') return { ok: false,"]]],
  ['r3: a dead reviewer is replaced for ever (no cap)', [[L, "      if (died >= cap) {", "      if (false as boolean) {"]]],
  ['r3 OPS: the replacement is charged BEFORE the spawn (a failed spawn burns the cap)', [[L, "    const r = await deps.fleet.spawnReviewer(id, t.head);\n    if (last && loopSameSha(last.head, t.head)) ctx.update((x) => ({ ...x, loop: { ...x.loop, replaced: { ...x.loop.replaced, [key]: died + 1 } } }));", "    if (last && loopSameSha(last.head, t.head)) ctx.update((x) => ({ ...x, loop: { ...x.loop, replaced: { ...x.loop.replaced, [key]: died + 1 } } }));\n    const r = await deps.fleet.spawnReviewer(id, t.head);"]]],
  ['r3: the reviewer replacements are not counted', [[L, "[key]: died + 1 } } }));", "[key]: died } } }));"]]],
  ['r3: a dead implementer is respawned for ever (no cap)', [[L, "    if (n >= cap) {", "    if (false as boolean) {"]]],
  ['r3: the implementer respawns are not counted', [[L, "replaced: { ...y.loop.replaced, [key]: (y.loop.replaced[key] ?? 0) + 1 } } }));\n    ctx.did(`restarted", "replaced: y.loop.replaced } }));\n    ctx.did(`restarted"]]],
  ['r3: a second hold inherits the first hold\'s age', [[L, "busySince: Object.fromEntries(Object.entries(y.loop.busySince).filter(([k]) => !fresh.some((x) => k === `held:${x.ticket}`))) } }));", "busySince: y.loop.busySince } }));"]]],
  ['swap: a parked ticket still counts as active (the loop reads no status)', [[L, "t.status !== 'merged' && t.status !== 'dropped' && t.status !== 'parked';", "t.status !== 'merged' && t.status !== 'dropped';"]]],
  ['swap: the loop does not park through the state (no status change: startRun would respawn it)', [[L, "ctx.update((x) => (ticketParked(x, id) ? x : parkTicket(x, id, { cause: 'situation', reason }, deps.now())));\n        ctx.did(`parked ${id}: ${reason}`, { kind: 'park', ticket: id, reason: 'reviewer-died-too-often', cause: 'situation', actor: 'a person', deaths: died, head: head12(t.head) });\n        return;", "ctx.did(`parked ${id}: ${reason}`, { kind: 'park', ticket: id, reason: 'reviewer-died-too-often', cause: 'situation', actor: 'a person', deaths: died, head: head12(t.head) });\n        return;"]]],
  ['swap: an ask is listed with its control characters (the state refuses it, the message is retried for ever)', [[L, "const loopClean = (t: string): string => t.replace(/[\\x00-\\x08\\x0b-\\x1f\\x7f]/g, ' ').trim() || '(empty)';", "const loopClean = (t: string): string => t.trim() || '(empty)';"]]],
  ['swap: startRun does not pass the loop flag (a hand-planned run gets no loop section)', [[ST, "...(deps.loop !== undefined ? { loop: deps.loop } : {}), ", ""]]],
  ['swap: a full choices list is still written to (the state refuses: [choice-bad] on every restart)', [[L, "if ((x.choices?.length ?? 0) >= CHOICES_MAX) {", "if (false as boolean) {"]]],
  ['decision 12: the nomination signal is not durable (a kill between the mail and the nomination loses it)', [[L, "if (ctx.signals.has(id) || s.loop.signalled[id] || (nom && (!t.head || !loopSameSha(nom.head, t.head)))) {", "if (ctx.signals.has(id) || (nom && (!t.head || !loopSameSha(nom.head, t.head)))) {"]]],
  ['decision 11: a start held by Admission parks the ticket (read as a fault)', [[L, "for (const x of r.waiting) { ctx.waitOn(`held:${x.ticket}`, holdMs); ctx.note(`waiting: ${x.ticket} — ${x.why}`, DUP); ctx.event({ kind: 'hold', ticket: x.ticket, reason: 'admission', why: x.why }); }", "for (const x of r.waiting) ctx.update((y) => parkTicket(y, x.ticket, { cause: 'situation', reason: x.why }, deps.now()));"]]],
  ['decision 10: a merge with NO recorded approval (any nominated ticket counts as approved)', [[L, "if (!r.ok || r.recorded.verdict !== 'approve') continue;", "if (false as boolean) continue;"], [L, "if (r.recorded.blocking > 0 || r.recorded.major > 0) {", "if (false as boolean) {"], [L, "if (entry) ctx.approved.set(id, { head: t.head, at: entry.at, round: r.recorded.round });", "ctx.approved.set(id, { head: t.head, at: entry?.at ?? s.updatedAt, round: 0 });"], [L, "    if (!rec) { ctx.note(`${id}: not delivered — no recorded verdict on ${t.head.slice(0, 12)} (${!verdict.ok ? verdict.detail.slice(0, 160) : 'none'})`, { kind: 'skip', ticket: id, reason: 'no-verdict', head: head12(t.head) }); return; } // no recorded verdict on this content: nothing to merge on (defence in depth: `ctx.approved` already says so)\n", ""], [L, "      verdict: { round: rec.round, blocking: rec.blocking, major: rec.major, minor: rec.minor, head: rec.head },", "      verdict: rec ? { round: rec.round, blocking: rec.blocking, major: rec.major, minor: rec.minor, head: rec.head } : undefined,"]]],
  ['decision 10: the approval of an OLD head merges a new head', [[L, "const r = recordedVerdictOf(s, id, t.head, t.tree);\n    if (!r.ok ||", "const r = recordedVerdictOf(s, id, s.tickets[id].reviews?.at(-1)?.head ?? t.head, null);\n    if (!r.ok ||"], [L, "const entry = reviewOn(t, t.head, t.tree);", "const entry = t.reviews?.at(-1);"], [L, "    const verdict = recordedVerdictOf(s0, id, t.head, t.tree);", "    const verdict = recordedVerdictOf(s0, id, s0.tickets[id].reviews?.at(-1)?.head ?? t.head, null);"], [L, "      waitedMs: 0, noChecksGraceMs:", "      verdictSameTree: true, waitedMs: 0, noChecksGraceMs:"]]],
  ['decision 10: a red CI is merged', [[L, "state: c.status === 'green' ? 'success' : c.status === 'red' ? 'failure' : 'pending'", "state: c.status === 'pending' ? 'pending' : 'success'"]]],
  ['decision 10: a CI still running is merged', [[L, "state: c.status === 'green' ? 'success' : c.status === 'red' ? 'failure' : 'pending'", "state: c.status === 'red' ? 'failure' : 'success'"]]],
  ['decision 10: a ticket merges before its upstream', [[L, "    const unmerged = t.dependsOn.filter((u) => !ticketMerged(s0, u));\n    if (unmerged.length) { ctx.note(`${id}: not delivered — waits for upstream ${unmerged.join(', ')} to merge first`, { kind: 'skip', ticket: id, reason: 'upstream-unmerged', upstream: unmerged.join(',') }); return; } // an unmerged upstream: never first\n", ""], [L, "if (!upDecision.ok) {", "if (false as boolean && !upDecision.ok) {"]]],
  ['decision 10: merges in DECLARATION order', [[L, "y.dependents - x.dependents || x.readyAt - y.readyAt || x.order - y.order)", "x.order - y.order)"]]],
  ['#691: the OLD hold — a point raised by a ticket holds its raiser even when the point is about a dependent (the raiser waits for the point, the dependent for the raiser: deadlock)', [[OP, "  const open = openPointsOpen(state);\n  for (const p of open) {\n    if (isLive(state, p.from)", "  const open = openPointsOpen(state);\n  if (true as boolean) return out;\n  for (const p of open) {\n    if (isLive(state, p.from)"]]],
  ['#649: the most-depended-on ready ticket does not go first (readiness order only)', [[L, "y.dependents - x.dependents || x.readyAt", "x.readyAt"]]],
  ['#649: a tie is broken against readiness order (declaration order after the dependents)', [[L, "y.dependents - x.dependents || x.readyAt - y.readyAt || x.order - y.order)", "y.dependents - x.dependents || x.order - y.order)"]]],
  ['#649: the dependents are counted direct only (the chain is not walked)', [[L, "const walk = (id: string): void => { for (const u of tickets[id]?.dependsOn ?? []) if (u in tickets && !seen.has(u)) { seen.add(u); walk(u); } };", "const walk = (id: string): void => { for (const u of tickets[id]?.dependsOn ?? []) if (u in tickets && !seen.has(u)) { seen.add(u); } };"]]],
  ['#649: a re-connect is never counted', [[L, "const moved = !!asked && !loopSameSha(asked, a.head);", "const moved = false as boolean;"]]],
  ['#649: a re-ask of a respawned author on the SAME head counts as a re-connect', [[L, "const moved = !!asked && !loopSameSha(asked, a.head);", "const moved = !!asked;"]]],
  ['#649: the report is built without the loop\'s re-connect counts', [[L, "(t) => deps.fleet.costOf(t)), s.loop.reconnects);", "(t) => deps.fleet.costOf(t)));"]]],
  ['#649: the judge does not refuse a ready ticket with more dependents merged after one with fewer', [[J, "if (db > da && readiness[b].at <= readiness[a].mt) v(", "if (false as boolean) v("]]],
  ['#649: the extra review rounds count every round, the first included', [['src/shared/fanout-report.ts', ".map((r) => r.n)).size - 1)", ".map((r) => r.n)).size)"]]],
  ['exit codes: a run with parked tickets exits 0', [[L, "return await finish(parkedTickets(s).length ? 3 : 0);", "return await finish(0);"]]],
  ['exit codes: a pause is ignored', [[L, "else if (pausedOf(s)) { syncEvents(eventsFile(deps.home, deps.run)); return await finish(4,", "else if (false as boolean && pausedOf(s)) { syncEvents(eventsFile(deps.home, deps.run)); return await finish(4,"]]],
  ['the judge: a merge on a red CI is not a violation', [[J, "if (m.ci !== 'green') v(", "if (false as boolean) v("]]],
  ['the judge: a merge with no approval is not a violation', [[J, "if (!approvals.length) v(", "if (false as boolean) v("]]],
  ['the judge: readiness order is not checked', [[J, "else if (readiness[b].at < readiness[a].at && !(da > db)) v(", "else if (false as boolean) v("]]],
  ['the judge: a read by someone else is fine', [[J, "x.ev === 'mail-read' && x.reader !== 'loop'", "x.ev === 'mail-read' && false"]]],
  ['the judge: a connect before the approval is fine', [[J, "if (!approved) v('connected-before-approval'", "if (false as boolean) v('connected-before-approval'"]]],
  ['the judge: a connect after the merge is fine', [[J, "if (m && idx(m) < idx(e)) v(", "if (false as boolean) v("]]],
  ['the dummy: a second openPr for the same branch opens a second PR', [[DM, "for (const p of this.prs.values()) if (p.branch === branch) return p.n;\n", ""]]],
  ['the dummy: a re-run creates no new run (the jobId does not change)', [[DM, "const late = this.sc.faults?.rerunStartsAfterMs; if (late) p.rerunAt = this.t + late; else this.runFor(p, this.branches.get(p.branch)!, true); }", "void p; }"]]],
  ['the dummy: the world answers the question with anything (the fixed answer is not what unblocks)', [[DM, "this.ev('send', a?.ticket, { to: ws, kind: 'answer', text });", "this.ev('send', a?.ticket, { to: ws, kind: 'answer', text: 'whatever' });"]]],
  ['stack C connect (#607): stepCi does nothing (red CI is never re-run, told, parked or paused)', [[L, "const r = await runCi(ciCtxOf(ctx));", "const r = { reran: [], told: [], parked: [], flaky: [], paused: false } as Awaited<ReturnType<typeof runCi>>;"]]],
  ['stack C connect (#607): a red or missing start check does not refuse the start', [[L, "if (!r.ok) throw new LoopRefusal(`run-${r.code}`, `${r.detail}${where}`);", "if (false as boolean) throw new LoopRefusal(`run-${r.code}`, `${r.detail}${where}`);"]]],
  ['stack C connect (#608): a paused run goes on through the steps', [[L, "if (step === 'reconcile' || step === 'ci') { const cur", "if (false as boolean) { const cur"]]],
  ['stack C connect (#608): reconcile adopts nothing (git does not overrule the state)', [[L, "  if (!readLoopState(deps.home, deps.run)) return;\n  // `readReality`", "  return;\n  // `readReality`"]]],
  ['stack C connect (#608, story 21): the report costs are not read from the fleet', [[L, "await collectCosts(s, (t) => deps.fleet.costOf(t))", "{}"]]],
  ['stack C connect (#606): stepCorrections does nothing', [[L, "const out = await runCorrections({ deps: { ...ctx.deps, log: (l, ev) => ctx.say(l, ev) }, guard: ctx.guard });", "const out = [] as Awaited<ReturnType<typeof runCorrections>>;"]]],
  ['connect fix (#606 MAJOR-1): a dead author with an unanswered batch is never replaced', [['src/shared/fanout-loop-corrections.ts', "      if (!author || !deps.fleet.live(author) || startedAfter) {\n        const a2", "      if (false as boolean) {\n        const a2"]]],
  ['connect fix (#606 MAJOR-2): the corrections step is not guarded (one port error ends the run)', [[L, "runCorrections({ deps: { ...ctx.deps, log: (l, ev) => ctx.say(l, ev) }, guard: ctx.guard })", "runCorrections({ deps: { ...ctx.deps, log: (l, ev) => ctx.say(l, ev) } })"]]],
  ['connect fix (#606 m1): the stall reason of a ticket waiting for corrections says "approved"', [[L, "if (lastRev?.verdict === 'changes-requested' && (loopSameSha(lastRev.head, t.head) || (!!lastRev.tree && lastRev.tree === t.tree))) return", "if (false as boolean) return"]]],
  ['connect fix (#606 m2): a kill at the batch wake is swallowed as a failed wake', [['src/shared/fanout-loop-corrections.ts', "if (e instanceof LoopKilled) throw e; deps.log(", "deps.log("]]],
  ['connect fix (#608 m1-A): reconcile does not re-throw a kill that its reads swallowed', [[L, "  if (killed) throw killed;", ""]]],
  ['connect fix (#608 m1-B): reconcile\'s port trap does not see the kill', [[L, "if (e instanceof LoopKilled) killed = e; throw e;", "throw e;"]]],
  ['connect fix (#608 m2): a finished run with nothing merged exits 0', [[L, "exit: exit === 0 ? reportExit(report) === 1 ? 1 : 0 : exit,", "exit,"]]],
  ['connect fix (#608 m2): the end step does not park behind a dropped upstream', [[L, "  await runEnd({ now: deps.now,", "  void ({ now: deps.now,"]]],
  ['connect fix (#607 c2): the environment mark skips a dependent whose red was carried', [['src/shared/fanout-loop-ci.ts', "        const c = r.checks.find((x) => x.status === 'red' && x.name === cn);\n        if (!c) continue;", "        const c = r.checks.find((x) => x.status === 'red' && x.name === cn);\n        if (!c || !shared.find(([n]) => n === cn)?.[1].some((h) => h.id === r.id)) continue;"]]],
  ['connect fix (#607 c1): the pause break is only checked after reconcile (a ready ticket merges in the pausing pass)', [[L, "if (step === 'reconcile' || step === 'ci') { const cur", "if (step === 'reconcile') { const cur"]]],
  ['connect fix 2 (#606 MAJOR-3): an author respawned by the start step never gets the batch', [['src/shared/fanout-loop-corrections.ts', "if (!author || !deps.fleet.live(author) || startedAfter) {", "if (!author || !deps.fleet.live(author)) {"]]],
  ['connect fix 2 (#606 minor): the stall reason says "no fix yet" although the fix is pushed', [[L, "(loopSameSha(lastRev.head, t.head) || (!!lastRev.tree && lastRev.tree === t.tree))) return", "true) return"]]],
  ['idle-rule: the idle rule never fires (an alive idle agent is waited on for the whole stall bound)', [[I, "if (!i.woken) return i.idle === null || i.deliveryPending ? 'none' : 'wake';", "if (!i.woken) return 'none';"]]],
  ['idle-rule: a RUNNING / queued agent (no idle reading) is woken like an idle one', [[I, "if (!i.woken) return i.idle === null || i.deliveryPending ? 'none' : 'wake';", "if (!i.woken) return 'wake';"]]],
  ['idle-rule: an agent is replaced at once, never woken first', [[I, "woken: !!e?.wokenAt, reordered:", "woken: true, reordered:"]]],
  ['idle-rule: an agent is woken again for ever, never replaced', [[I, "  if (o === 'no-turn') return i.deliveryPending ? 'none' : 'replace';\n", "  if (o === 'no-turn') return 'none';\n  if (o === 'ended-without-action') return 'none';\n"]]],
  ['idle-rule: a session with a message queued / in dispatch for it still reads idle (the host wakes it twice)', [[I, "  if ((i.queuedCount ?? 0) + (i.pendingPromptCount ?? 0) + (i.queuedPrompts ?? 0) + (i.parkedInboxCount ?? 0) > 0) return null;\n", ""]]],
  ['idle-rule: the release of a silent reviewer is never made (the port op is not called)', [[L, "await deps.fleet.replaceReviewer?.(id); }", "}"]]],
  ['idle-rule: a reviewer released and still there idle keeps feeding the stall clock', [[L, "if (v === 'stalled' || v === 'replaced') return;", "if (v === 'replaced') return;"]]],
  ['idle-rule: the reviewer is woken with no brief (the reminder drops it)', [[L, "'Your brief for this head, unchanged:', '', briefText].join(", "'', ''].join("]]],
  ['idle-rule: the order ladder ignores the idle rule (an idle implementer waits the whole orderWaitMs)', [[L, "if (outcome === 'pending' && waited < (deps.options.orderWaitMs ?? 15 * 60_000))", "if (waited < (deps.options.orderWaitMs ?? 15 * 60_000))"]]],
  ['idle-rule: the open-point ladder ignores the idle rule', [[P, "&& act === 'none') { ctx.busy = true; return; } // the implementer is on it", ") { ctx.busy = true; return; } // the implementer is on it"]]],
  ['idle-rule: the CONNECT of an idle dependent is never repeated nor its author replaced', [[L, "if (!connected) {", "if (false as boolean) {"]]],
  ['idle-rule: a replaced dependent author is not asked again (the ask stays keyed to the old author)', [[L, "const { [id]: _a, ...asked } = x.loop.asked; const { [id]: _t, ...askedTo } = x.loop.askedTo;", "const asked = x.loop.asked; const askedTo = x.loop.askedTo;"]]],
  ['host pause: the loop never reads the run\'s pause (it acts on frozen members: replaces, orders, decides)', [[L, "const gate = await hostPauseGate(ctx);", "const gate = 'clear' as 'paused' | 'resumed' | 'clear';"]]],
  // #731: a wake / order is judged on what it PRODUCED — one mutant per case (no turn · running · ended without the action) and per rule of the ladder
  ['#731 case 1: a wake that started NO turn is waited on, never replaced now', [[I, "  if (o === 'no-turn') return i.deliveryPending ? 'none' : 'replace';\n", "  if (o === 'no-turn') return 'none';\n"]]],
  ['#731 case 2: a turn that is RUNNING after the wake reads as ended (re-ordered / replaced under the agent)', [[I, "return i.idle === null ? 'running' : 'ended-without-action';", "return 'ended-without-action';"]]],
  ['#731 case 2: the running turn is not told apart from a queued message (no outcome journaled while it runs)', [[I, "  if (i.started === true) return", "  if (i.started === true && i.idle !== null) return"]]],
  ['#731 case 3: a turn that ended without the action is replaced at once, never re-ordered', [[I, "return i.reordered ? 'escalate' : 'reorder';", "return 'escalate';"]]],
  ['#731 case 3: the re-order goes out again for ever (no escalation after it)', [[I, "return i.reordered ? 'escalate' : 'reorder';", "return 'reorder';"]]],
  ['#731 case 3: the re-order does not quote the agent\'s last answer', [[I, "const q = i.lastAnswer?.replace(/\\s+/g, ' ').trim();", "const q = undefined as string | undefined;"]]],
  ['#731 case 3: the re-order does not name what is missing', [[I, "the loop is still waiting for ${i.what}. Reading", "the loop is still waiting. Reading"]]],
  ['#731: each wake outcome is journaled at every pass (the once-per-send mark is ignored)', [[I, "if (outcome !== 'pending' && e?.outcomeSeen !== outcome) {", "if (outcome !== 'pending') {"]]],
  ['#731: the order ladder replaces an implementer whose turn is running', [[L, "  if (outcome === 'running') { ctx.waitOn(`turn:${id}:order`, deps.options.stallMs); return; }", ""]]],
  ['#731: the pause reset moves the send time the turn is read from (a turn read before the pause reads as none)', [[PA, "sentAt: o.sentAt ?? o.at }", "sentAt: now }"]]],
  ['#731: the live fleet reads every turn of the host as started after any send time', [[LF, "(startOf.get(ws) ?? -1) >= sinceMs)", "(startOf.get(ws) ?? -1) >= 0)"]]],
  ['host pause: the stall clock keeps running through a pause', [[L, "      if (gate === 'paused') {\n        lastProgress = loopMs(deps.now());\n", "      if (gate === 'paused') {\n"], [L, "      if (gate === 'resumed') lastProgress = loopMs(deps.now());\n", ""]]],
  ['host pause: the lift resets nothing (orders sent before the pause still count, idle marks and waits stay)', [[PA, "updateLoopState(deps.home, deps.run, (cur) => resetAfterPause(cur!, now));", "updateLoopState(deps.home, deps.run, (cur) => withLoop(cur!, { ...cur!.loop, hostPause: undefined }));"]]],
  ['host pause: an order sent before the pause keeps its count after it', [[PA, "n: Math.min(o.n, 1), at: now, sentAt: o.sentAt ?? o.at }", "at: now, sentAt: o.sentAt ?? o.at }"]]],
  ['host pause: a pause that cannot be read is read as "not paused"', [[PA, "    return 'paused';\n  }\n  const s = readLoopState", "    return 'clear';\n  }\n  const s = readLoopState"]]],
  ['host pause: the live port never reports the pause', [[LF, "return p ? { by: p.pausedBy ?? null,", "return null && p ? { by: p.pausedBy ?? null,"]]],
  ['host pause: the pool\'s 429 reset hint is dropped (the auto-Reprise has no timer)', [[AE, "const poolResetS = poolResetSeconds(msg.result);", "const poolResetS: number | null = null;"]]],
  ['connect fix 2: a silent reviewer feeds the stall clock for ever (the wake outcome counts as progress)', [[L, "else if (o.action === 'reviewer-woken') ctx.note(", "else if (o.action === 'reviewer-woken') ctx.did("]]],
  // Rule 1 / Rule 2 / Rule 3 / #701 (the boucle's defects of host-2 attempt 7)
  // #708 (fix round 2 after attempt 8): rank 4 (`--narrows` is an annotation), R-A (owner criteria), R-B (scope + trigger.read), rank 5 (a `fix` needs ground)
  ["#708 rank 4: a choice that narrows its ticket opens a blocking point again", [[RC, "  return recordChoice(state, { ticket: ticketId, question: a.question, rule: 'reversible-default', answer: a.taken, ...(a.narrows !== undefined ? { narrows: a.narrows } : {}) }, a.now); // rank 4", "  const n0 = recordChoice(state, { ticket: ticketId, question: a.question, rule: 'reversible-default', answer: a.taken, ...(a.narrows !== undefined ? { narrows: a.narrows } : {}) }, a.now); // rank 4\n  return a.narrows === undefined ? n0 : { ...n0, openPoints: [{ id: 1, from: ticketId, about: ticketId, text: 'x', at: a.now, status: 'open' as const, aboutHead: null, aboutTree: null }] };"]]],
  ["#708 rank 4: an approve needs no verdict for a narrowing choice", [[RC, "if (narrowing.length && a.verdict === 'approve') {", "if (false as boolean) {"]]],
  ["#708 rank 4: the loop's fixed rule no longer closes a point nobody addressed", [[P, "    decide(`${o.n} orders to ${impl} and ${p.about} has no new head`);", "    return;"]]],
  ["#708 rank 4: an order to an implementer demands the sentence as written again", [[OP, "    `Address it in code on your branch, push, then run \\`orchestra fanout status", "    `STRICT READING: implement the sentence as written. Address it in code on your branch, push, then run \\`orchestra fanout status"]]],
  ["#708 R-A: the owner's preserved-behaviour criteria are not in the consumer's brief", [[RV, "    ownerCriteria: ownerCriteriaOf(state, ticket),", "    ownerCriteria: [],"]]],
  ["#708 R-A: every owner criterion is a preserved one (the regexp matches anything)", [[CT, "export const PRESERVED_CRITERION = /\\b(?:as today", "export const PRESERVED_CRITERION = /(?:.)|\\b(?:as today"]]],
  ["#708 R-A: the OWNER's own brief lists owner criteria too", [[CT, "    if (role !== 'consumer' || !state.tickets[c.owner]) continue;", "    if (!state.tickets[c.owner]) continue;"]]],
  ["#708 R-A: an approve needs no answer for an owner criterion", [[RC, "  if (kept.length && a.verdict === 'approve') {", "  if (false as boolean) {"]]],
  ["#708 R-A: an `unmet` owner criterion is not recorded as a finding", [[RC, "  for (const [k, v] of Object.entries(oAnswers)) {\n    if (v !== 'unmet') continue;", "  for (const [k, v] of Object.entries(oAnswers)) {\n    if (v !== 'unmet' || (true as boolean)) continue;"]]],
  ["#708 R-A: an answer for a criterion that is not in the brief is accepted", [[RC, "if (!kept.some((x) => x.key === k)) recordRefuse('owner-criteria-unknown'", "if (false as boolean) recordRefuse('owner-criteria-unknown'"]]],
  // #712: an open point must name a problem; the "as today" answers leave a log line
  ["#712: an open point with a text that names nothing (`x`) is accepted", [[OP, "  if (gap) return openPointRefuse('point-text-empty'", "  if (false as boolean) return openPointRefuse('point-text-empty'"]]],
  ["#712: a point of one to five words with an anchor passes (the 6-word floor is gone)", [[OP, "export const POINT_MIN_WORDS = 6;", "export const POINT_MIN_WORDS = 1;"]]],
  ["#712: a point under 15 words needs no anchor (any text of 6 words passes)", [[OP, "  if (PATH_RE.test(text) || CRITERION_RE.test(text)) return null;", "  return null;\n  if (PATH_RE.test(text) || CRITERION_RE.test(text)) return null;"]]],
  ["#712: the loop does not log the owner criteria a consumer's review answered", [[L, "    if (kept) ctx.once(kept, ownerCriteriaEvent(s, id)!);", "    if (kept && (false as boolean)) ctx.once(kept, ownerCriteriaEvent(s, id)!);"]]],
  ["#708 R-B: the evidence of a contract with trigger.read is not checked", [[RC, "    if (gap) recordRefuse('contracts-evidence-read'", "    if (false as boolean) recordRefuse('contracts-evidence-read'"]]],
  ["#708 R-B: only the cited line is read (no ±3)", [[CT, "Math.max(0, cite.from - 1 - 3), Math.min(lines.length, cite.to + 3)", "Math.max(0, cite.from - 1), Math.min(lines.length, cite.to)"]]],
  ["#708 R-B: five lines either side are read (not ±3)", [[CT, "Math.max(0, cite.from - 1 - 3), Math.min(lines.length, cite.to + 3)", "Math.max(0, cite.from - 1 - 5), Math.min(lines.length, cite.to + 5)"]]],
  ["#708 R-B: a file that cannot be read on the head is accepted", [[CT, "  if (text === null) return `${cite.path} could not be read on the head (not fetched, or not a file there)`;", "  if (text === null) return null;"]]],
  ["#708 R-B: evidence with no file:line is accepted", [[CT, "  if (!cite) return `cite the line as <file:line> (got “${evidence.slice(0, 80)}”)`;", "  if (!cite) return null;"]]],
  ["#708 R-B: the CLI reads no file (every evidence is unreadable)", [[CR, "texts.set(c.path, fileTextOnHead(deps.runner, head, c.path, deps.cwd));", "texts.set(c.path, null);"]]],
  ["#708 R-B: a trigger.read symbol that is a pattern (a space) is accepted by the plan", [['src/shared/fanout-plan-schema.ts', ".regex(/^[^\\s\\x00-\\x1f\\x7f]+$/, { message: 'must be ONE literal symbol (an identifier, a column, a path:line): no space, not a pattern' })", ""]]],
  ["#708 R-B: the trigger (and its read) is not part of the plan hash", [[PLN, "consumers: c.consumers, trigger: trig(c.trigger), ...(c.scope", "consumers: c.consumers, ...(c.scope"]]],
  ["#708 R-B: the scope is not part of the plan hash", [[PLN, "trigger: trig(c.trigger), ...(c.scope !== undefined ? { scope: c.scope } : {}) }))", "trigger: trig(c.trigger) }))"]]],
  ["#708 R-B: the scope is not copied from the plan into the state", [[PLN, "...(c.scope !== undefined ? { scope: c.scope } : {}) })), updatedAt: now };", "})), updatedAt: now };"]]],
  ["#708 R-B: the scope is not shown in the briefs of a contract", [[CT, "${c.scope ? ` — scope: ${c.scope}` : ''}", "${''}"]]],
  ["#708 R-B: the plan brief does not ask for scope and trigger.read", [[PLB, "and give `scope`", "and give nothing: `scope`"]]],
  ["#708 rank 5: an argued `fix` with no file:line stays as it was (no downgrade)", [[RC, "  const unfounded = unfoundedFixes(a.input.findings);", "  const unfounded = [] as string[];"]]],
  ["#708 rank 5: a downgraded BLOCKING/MAJOR keeps its severity (it still holds the approve)", [[RC, "fin[id] = { ...f, severity: 'MINOR', action: 'later',", "fin[id] = { ...f, action: 'later',"]]],
  ["#708 rank 5: a downgraded finding keeps its specSentence (it can still hold under minorPolicy spec)", [[RC, "const { specSentence: _s, demonstration: _d, ...f } = fin[id];", "const { demonstration: _d, ...f } = fin[id]; const _s = 0;"]]],
  ["#708 rank 5: a downgraded finding loses its original severity (no trace in the text)", [[RC, ", text: `[argued ${String(f.severity)}, no file:line: recorded as a MINOR \"later\", it holds nothing] ${String(f.text)}`.slice(0, 2000) };", ", text: String(f.text) };"]]],
  ["#708 rank 5: a changes-requested left with nothing held does not say why", [[RC, "(unfounded.length ? ` (${unfounded.join(", "(false as boolean ? ` (${unfounded.join("]]],
  ["#708 rank 5: a measured finding is downgraded to `later` too", [[RC, "f.action === 'fix' && f.evidence !== 'measured' && f.kind", "f.action === 'fix' && f.kind"]]],
  ["#708 rank 5: a cited file:line does not ground a `fix`", [[RC, "&& !FILE_LINE.test(String(f.text ?? ''))", "&& true"]]],
  ["#708 rank 5: a process finding is downgraded to `later` too", [[RC, "f.evidence !== 'measured' && f.kind !== 'process' &&", "f.evidence !== 'measured' &&"]]],
  ["#708 rank 5: the output does not say a fix was recorded as `later`", [[CR, "const later = unfoundedFixes(input.findings).map(", "const later = [].concat(...[unfoundedFixes(input.findings)].map(() => [])).map("]]],
  ["Rule 2: a contract with no trigger is accepted", [[PLN, "trigger: TriggerSchema.describe(", "trigger: TriggerSchema.optional().describe("]]],
  ["Rule 2: an event trigger with no emitters is accepted", [['src/shared/fanout-plan-schema.ts', "emitters: z.array(EmitterSchema).min(minEmitters)", "emitters: z.array(EmitterSchema).min(0)"]]],
  ["Rule 2: the plan brief does not prefer a state trigger", [[PLB, "PREFER a state (", "a state ("]]],
  ["Rule 3: a finding with no action is accepted", [[RC, "      if (rec.action !== 'fix' && rec.action !== 'later') recordRefuse(", "      if (false as boolean) recordRefuse("]]],
  ["Rule 3: a MINOR with action fix does not hold (no corrections, no refused approve)", [[S, "const holds = (f: FindingRecord): boolean => (f.action === 'fix' && f.severity === 'MINOR') || (", "const holds = (f: FindingRecord): boolean => (false as boolean) || ("]]],
  ["Rule 3: the action is ignored — every MINOR holds", [[S, "(f.action === 'fix' && f.severity === 'MINOR') || (", "(f.severity === 'MINOR') || ("]]],
  ["#701: the log lines carry no time", [[L, "log: (line) => deps0.log(`${deps0.now()} ${line}`), fleet: wrapFleet(", "log: (line) => deps0.log(line), fleet: wrapFleet("]]],
  ["#701: a ticket with no approval is skipped by the delivery in silence", [[L, "      ctx.note(`${id}: not delivered — no recorded approval on", "      void (`${id}: not delivered — no recorded approval on"]]],
  ["#701: an unmerged upstream is skipped by the delivery in silence", [[L, "if (unmerged.length) { ctx.note(`${id}: not delivered — waits for upstream", "if (unmerged.length) { void (`${id}: not delivered — waits for upstream"]]],
  ["#701: the start of a wait is not written", [[L, "waits.set(key, since); ctx.say(`[pass ${pass}] wait start:", "waits.set(key, since); void (`[pass ${pass}] wait start:"]]],
  ["#701: the end of a wait is not written", [[L, "waits.delete(key); ctx.say(`[pass ${pass}] wait end:", "waits.delete(key); void (`[pass ${pass}] wait end:"]]],
  ["#701: an agent's status / worker_done body is not written", [[L, "if (m.kind === 'status' || m.kind === 'worker_done') ctx.note(`mail #", "if (false as boolean) ctx.note(`mail #"]]],
  ["#701: an agent's body is written whole (not truncated)", [[L, "const loopClip = (t: string, n: number): string => { const x = t.replace(/\\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };", "const loopClip = (t: string, n: number): string => t;"]]],
  ["#701: no state line per active ticket", [[L, "if (every > 0 && passes % every === 0 && !ctx.finished)", "if (false as boolean)"]]],
  ["#701: a state line at every pass (the period is ignored)", [[L, "if (every > 0 && passes % every === 0 && !ctx.finished)", "if (every > 0 && !ctx.finished)"]]],
];
if (CHILD === undefined) {
  const control = run(600_000); // #820: 240 s was missed under a pooled group (CPU 80%): NaN control, runs 48431237385 g9/g11/g16 — a green control is still required
  console.log(`control (unpatched copy): ${control.pass} pass / ${control.fail} fail / ${control.skipped} skipped`);
  if (control.fail !== 0 || control.skipped !== 0 || !(control.pass > 0)) { console.error('the unpatched copy is not green: refusing to mutate'); process.exit(1); }
  fs.rmSync(scratch, { recursive: true, force: true });
  // #623: the mutants run in parallel, each in its own child process with its own scratch copy; output printed in mutant order. Child exit: 0 killed, 3 survived, 4 refused (stale).
  const ids = mutants.map((_, mi) => mi).filter((mi) => mi % PART_N === PART_I - 1 && (!ONLY || mutants[mi][0].includes(ONLY)));
  const { survived, broken, codes } = await runMutantChildren(ids, 'MUT_CHILD', [4]);
  const refused = codes.filter((c) => c === 4).length, ran = ids.length;
  console.log(`\n${PART ? `part ${PART}: ` : ''}${ran - survived - refused - broken}/${ran} killed, ${survived} survived, ${refused} refused`);
  await exitAfterFlush(survived || refused || broken ? 1 : 0);
}
let survived = 0, refused = 0;
for (const [mi, [name, edits]] of mutants.entries()) {
  if (String(mi) !== CHILD) continue;
  const saved = new Map();
  let stale = null;
  for (const [file, from, to] of edits) {
    const fp = path.join(scratch, file);
    const text = fs.readFileSync(fp, 'utf8');
    if (!saved.has(fp)) saved.set(fp, text);
    const n = text.split(from).length - 1;
    if (n !== 1) { stale = `"${from.slice(0, 60)}…" occurs ${n}×`; break; }
    fs.writeFileSync(fp, text.replace(from, () => to));
  }
  if (stale) { console.log(`REFUSED  ${name} — stale mutant: ${stale}`); refused++; }
  else {
    const r = run();
    const killed = r.fail > 0 || !(r.pass > 0) || Number.isNaN(r.fail);
    console.log(`${killed ? 'KILLED  ' : 'SURVIVED'} ${name}${killed ? (Number.isNaN(r.fail) ? ' (the test run crashed or timed out: no TAP summary)' : ` (${r.fail} fail)`) : ` (${r.pass} pass / ${r.fail} fail)`}`);
    if (!killed) survived++;
  }
  for (const [fp, text] of saved) fs.writeFileSync(fp, text);
}
fs.rmSync(scratch, { recursive: true, force: true });
await exitAfterFlush(survived ? EXIT_SURVIVED : refused ? 4 : 0);
