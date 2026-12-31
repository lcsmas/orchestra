// A check cut by its job time limit (fanout-ci-cut.ts): the reads (annotations, GitHub's required checks) and the rule, on the dummy fleet and through the live ports.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cutKindOf, cutKinds, judgeHead, readCutByTime, readRequiredChecks, type CutGh } from './fanout-ci-cut.ts';
import { decideDelivery, type DeliverCheck } from './fanout-deliver.ts';
import { createLiveForge } from './fanout-loop-live-forge.ts';
import { parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';
import { renderReport } from './fanout-report.ts';
import { renderAudit } from './fanout-audit.ts';
import { stepCi } from './fanout-loop-ci.ts';
import { ciLogOf } from './fanout-loop-ci-preread.ts';
import { judgeCiClaims } from './fanout-loop-ci-claims.ts';
import type { LoopCtx } from './fanout-loop.ts';
import type { ForgePort, GitPort } from './fanout-loop-ports.ts';
import { applyTicketPatch, newState, parseState } from './fanout-state.ts';
import { eventsFile, readEvents } from './fanout-loop-events.ts';

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fanout-loop-scenarios');
const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const run = async (sc: unknown) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-ci-cut-'));
  made.push(home);
  const scenario: Scenario = parseScenario(sc);
  const r = await runDummyLoop({ home, scenario, options: { stallMs: 30 * 60_000, maxPasses: 1500 } });
  const events = readEvents(eventsFile(home, scenario.run!)).events;
  const told = (t: string) => r.world.events.filter((e) => e.ev === 'ci-told' && e.ticket === t).length;
  const corrections = (t: string) => events.filter((e) => e.kind === 'order' && e.ticket === t && String(e.order).startsWith('ci')).length;
  const reruns = (t: string) => events.filter((e) => e.kind === 'ci-rerun' && e.ticket === t).map((e) => e.reason);
  const informed = (t: string) => r.world.events.filter((e) => e.ev === 'ci-info' && e.ticket === t).length;
  return { ...r, events, told, informed, corrections, reruns, log: r.log };
};
/** one ticket, `ci` its runs in order, `required` what GitHub declares */
const one = (ci: string[], required: string[] | null) => ({ version: 1, run: 'one', repo: { tickets: [{ id: 'T1', dependsOn: [], spec: 'spec/T1.md' }] }, requiredChecks: required, ci: { T1: ci } });

test('the loop, one run: optional cut merges unproven, required cut is re-run once, cut twice parks only that ticket and its dependents', async () => {
  const r = await run(JSON.parse(fs.readFileSync(path.join(dir, 'ci-cut.json'), 'utf8')));
  assert.equal(r.result.exit, 3);
  assert.deepEqual(r.result.report.merged, ['T1', 'T2']);
  assert.deepEqual(r.result.report.parked.map((p) => [p.ticket, p.cause]), [['T3', 'ci'], ['T4', 'upstream']]);
  assert.match(r.result.report.parked[0].reason, /required check "test" cut by the job time limit twice/);
  assert.deepEqual(r.violations, []);
  assert.deepEqual(r.reruns('T1'), [], 'not required: never re-run');
  assert.deepEqual(r.reruns('T2'), ['time-limit']);
  assert.deepEqual(r.reruns('T3'), ['time-limit'], 'exactly one re-run');
  for (const t of ['T1', 'T2', 'T3']) assert.equal(r.corrections(t) + r.told(t), 0, `${t}: a cut asks nothing of its agent`);
  assert.deepEqual(r.result.report.unproven?.map((u) => [u.ticket, u.check]), [['T1', 'build']]);
  assert.match(renderReport(r.result.report), /NOT PROVEN[\s\S]*T1 {2}PR #\d+ {2}build {2}\(job job-/);
  assert.ok(r.events.some((e) => e.kind === 'merge' && e.ticket === 'T1' && /^build \(job /.test(String((e.unproven as string[])?.[0]))), 'the journal names it for the audit');
  assert.ok(!r.events.some((e) => e.kind === 'pause'), 'the same check cut on two pull requests is not an environment pause');
});

for (const [name, ci, required] of [
  ['a real failure on a required check', ['red:test', 'green'], ['test']],
  ['a cancellation of a required check by concurrency or a human (no time-limit proof)', ['cancelled:test', 'green'], ['test']],
  ['a time cut when GitHub declares no required check', ['cut:build', 'green'], []],
  ['a time cut when the required checks cannot be read', ['cut:build', 'green'], null],
] as Array<[string, string[], string[] | null]>) {
  test(`${name} keeps today's behaviour: one re-run and the agent is told`, async () => {
    const r = await run(one(ci, required));
    assert.deepEqual(r.reruns('T1'), ['red-first-time']);
    assert.equal(r.told('T1'), 1);
    assert.deepEqual(r.result.report.merged, ['T1']);
    assert.equal(r.result.report.unproven, undefined);
  });
}

test('nothing declared: a cut that stays is never merged', async () => {
  const r = await run(one(['cut:build', 'cut:build', 'cut:build', 'cut:build'], []));
  assert.deepEqual(r.result.report.merged, []);
  assert.deepEqual(r.violations, []);
});

/** `ci-ok` needs every job of its run and is the only check GitHub requires (mobile-club/verdict#941) */
const behind = (ci: string[], extra: Record<string, unknown> = {}) => ({ ...one(ci, ['ci-ok']), aggregate: 'ci-ok', ...extra });
const saidBoth = (r: Awaited<ReturnType<typeof run>>) => r.log.some((l) => /nothing to fix/.test(l)) && r.log.some((l) => /not deliverable — ci-red/.test(l));

test('a job cut behind the red required aggregate: both re-run once, nothing asked of the agent, then merged', async () => {
  const r = await run(behind(['cut:test', 'green']));
  assert.deepEqual(r.reruns('T1'), ['time-limit']);
  assert.deepEqual(r.events.find((e) => e.kind === 'ci-rerun')?.checks, ['ci-ok', 'test']);
  assert.equal(r.corrections('T1') + r.told('T1'), 0);
  assert.ok(!r.log.some((l) => /nothing to fix|ci-red/.test(l)), r.log.filter((l) => /ci-red|nothing to fix/.test(l)).join(' | '));
  assert.deepEqual([r.result.report.merged, r.violations, r.result.report.unproven], [['T1'], [], undefined]);
});

test('while the re-run has not started, the approved head reads as cut — the delivery orders nobody and never says « red »', async () => {
  const r = await run(behind(['cut:test', 'green'], { faults: { rerunStartsAfterMs: 8 * 60_000 } }));
  assert.ok(r.log.some((l) => /not delivered — red: ci-ok: cut by the job time limit, the CI step re-runs it once/.test(l)), r.log.filter((l) => /deliver/.test(l)).join(' | '));
  assert.ok(!r.log.some((l) => /not deliverable — ci-red/.test(l)));
  assert.equal(r.corrections('T1') + r.told('T1'), 0);
  assert.deepEqual([r.result.report.merged, r.violations], [['T1'], []]);
});

test('behind the aggregate, cut twice: parked, never merged, never told', async () => {
  const r = await run(behind(['cut:test', 'cut:test']));
  assert.deepEqual(r.reruns('T1'), ['time-limit']);
  assert.deepEqual(r.result.report.parked.map((p) => [p.ticket, p.cause]), [['T1', 'ci']]);
  assert.match(r.result.report.parked[0].reason, /required check "test" \(behind the red ci-ok\) cut by the job time limit twice/);
  assert.equal(r.corrections('T1') + r.told('T1'), 0);
  assert.deepEqual([r.result.report.merged, r.violations], [[], []]);
});

test('a real failure beside the cut, in the same run: the author gets it, as before', async () => {
  const r = await run(behind(['cut:test+red:build', 'green']));
  assert.deepEqual(r.reruns('T1'), ['red-first-time']);
  assert.equal(r.told('T1'), 1);
  assert.deepEqual(r.events.find((e) => e.kind === 'order' && e.order === 'ci')?.checks, ['build', 'ci-ok']);
  assert.ok(!saidBoth(r));
});

test('a cut job of another workflow run stays optional: no re-run, merged without it', async () => {
  const r = await run(behind(['cut:mutation'], { otherRun: ['mutation'] }));
  assert.deepEqual(r.reruns('T1'), []);
  assert.deepEqual([r.result.report.merged, r.violations], [['T1'], []]);
  assert.deepEqual(r.result.report.unproven?.map((u) => u.check), ['mutation']);
});

test('who counts as the aggregate: required, same run, started once the cuts had ended, and no other ordinary red there', () => {
  const at = (s: number) => new Date(Date.parse('2026-12-31T10:00:00Z') + s * 1000).toISOString();
  const shard = { name: 'shard', timedOut: true, run: '1', startedAt: at(0), at: at(490) };
  const agg = { name: 'ci-ok', run: '1', startedAt: at(505), at: at(510) };
  const kinds = (list: Array<Parameters<typeof cutKinds>[0][number]>, required: string[] | null = ['ci-ok']) => list.map((c) => cutKinds(list, required).get(c) ?? 'red');
  assert.deepEqual(kinds([shard, agg]), ['required', 'carrier']);
  assert.deepEqual(kinds([shard, agg, { name: 'lint', run: '1', startedAt: at(0), at: at(60) }]), ['optional', 'red', 'red'], 'a real failure that is not required');
  assert.deepEqual(kinds([shard, { ...agg, startedAt: at(0) }]), ['optional', 'red'], 'a required check that ran beside the cut is a real failure');
  assert.deepEqual(kinds([shard, { ...agg, run: '2' }]), ['optional', 'red'], 'another run');
  assert.deepEqual(kinds([{ ...shard, run: undefined }, { ...agg, run: undefined }]), ['optional', 'red'], 'no run read: as before');
  assert.deepEqual(kinds([shard, { ...agg, startedAt: undefined }]), ['optional', 'red'], 'no start read: as before');
  assert.deepEqual(kinds([shard, agg], null), ['red', 'red']);
});

test('the aggregate is red: its run is over, so it is re-run while another workflow of the head is still going', async () => {
  let state = applyTicketPatch(newState('r', { now: '2026-12-31T10:00:00.000Z' }), 'T1', { status: 'started', branch: 'b', pr: 1, head }, '2026-12-31T10:00:00.000Z');
  const reruns: string[][] = [];
  const lines: string[] = [];
  let slow: 'pending' | 'green' = 'pending';
  await stepCi({ state, update: (m) => (state = m(state)), deps: {
    run: 'r', now: () => '2026-12-31T11:00:00.000Z', sleep: async () => {}, log: (l: string) => lines.push(l), options: {}, fleet: { live: () => true, wake: async () => { throw new Error('nothing to tell an agent'); } },
    git: { head: async () => null, tree: async () => null, isMerged: async () => false } as unknown as GitPort,
    forge: { requiredChecks: async () => ['ci-ok'], rerun: async (_n: number, names: string[]) => { reruns.push(names); }, checks: async () => [
      { name: 'shard', status: 'red', jobId: '1', timedOut: true, run: '1', startedAt: '2026-12-31T10:34:00Z', at: '2026-12-31T10:42:38Z' },
      { name: 'ci-ok', status: 'red', jobId: '2', run: '1', startedAt: '2026-12-31T10:42:51Z', at: '2026-12-31T10:42:58Z' },
      { name: 'mutation', status: slow, jobId: '3', run: '2', startedAt: '2026-12-31T10:35:00Z' },
    ] } as unknown as ForgePort,
  } });
  assert.deepEqual([reruns, lines.filter((l) => /author told|nothing to fix/.test(l))], [[['ci-ok', 'shard']], []]);
});

const check = (name: string, state: DeliverCheck['state'], extra: Partial<DeliverCheck> = {}): DeliverCheck => ({ name, state, steps: state === 'success' ? 3 : null, ...extra });
const head = 'a'.repeat(40);
const decide = (checks: DeliverCheck[], githubRequired: string[] | null, approved = true) => decideDelivery({
  pr: { state: 'OPEN', baseRefName: 'main', headRefOid: head, mergeable: 'MERGEABLE' }, checks, into: 'main', verifiedHead: head,
  verdict: approved ? { round: 1, blocking: 0, major: 0, minor: 0, head } : null, waitedMs: 0, noChecksGraceMs: Number.MAX_SAFE_INTEGER, stable: true, githubRequired,
});
const cut = check('mutation', 'failure', { timedOut: true });

test('delivery: merges past an optional cut only with an approval, every required check green and nothing else red or running', () => {
  const ok = decide([check('ci-ok', 'success'), cut], ['ci-ok']);
  assert.deepEqual([ok.action, ok.action === 'merge' && ok.unproven], ['merge', ['mutation']]);
  assert.equal(decide([check('ci-ok', 'success'), cut], ['ci-ok'], false).action, 'refuse', 'no approval');
  assert.equal(decide([check('ci-ok', 'success'), cut], ['mutation']).action, 'refuse', 'required');
  const past = decide([check('ci-ok', 'success'), cut, check('lint', 'failure'), check('e2e', 'pending')], ['ci-ok']);
  assert.deepEqual([past.action, past.action === 'merge' && past.unproven], ['merge', ['mutation', 'lint', 'e2e']], 'not required: red or running, never waited for');
  assert.equal(decide([check('ci-ok', 'failure'), check('lint', 'success')], ['ci-ok']).action, 'refuse', 'the required one is red');
  assert.equal(decide([check('ci-ok', 'pending'), check('lint', 'success')], ['ci-ok']).action, 'wait', 'the required one is running');
  assert.equal(decide([check('ci-ok', 'success'), check('lint', 'failure')], ['ci-ok'], false).action, 'refuse', 'no approval: every check decides');
  assert.equal(decide([check('lint', 'success'), cut], ['ci-ok']).action, 'wait', 'a required check that never registered');
  assert.equal(decide([check('lint', 'success'), check('ci-ok', 'neutral'), cut], ['ci-ok']).action, 'refuse', 'a required check skipped');
  assert.equal(decide([check('ci-ok', 'success'), check('mutation', 'failure')], []).action, 'refuse', 'nothing declared: as before');
  for (const none of [[], null]) assert.equal(decide([check('ci-ok', 'success'), cut], none).action, 'refuse');
  assert.equal(cutKindOf({ name: 'mutation', timedOut: true }, ['mutation']), 'required');
});

const answer = (body: unknown) => ({ code: 0, stdout: JSON.stringify(body), stderr: '' });
const ghOf = (routes: Array<[RegExp, ReturnType<typeof answer>]>): CutGh => async (args) => routes.find(([re]) => re.test(args[1]))?.[1] ?? { code: 1, stdout: '', stderr: 'HTTP 502' };

test('proof of a time cut: the annotation, never the word cancelled', async () => {
  const note = (message: string) => ghOf([[/check-runs\/1\/annotations/, answer([{ message }])]]);
  assert.equal(await readCutByTime(note('The job has exceeded the maximum execution time of 1h0m0s'), 'o/r', '1', 'CANCELLED'), true);
  assert.equal(await readCutByTime(note('Canceling since a higher priority waiting request for ci-main exists'), 'o/r', '1', 'CANCELLED'), false);
  assert.equal(await readCutByTime(note('The run was canceled by @someone.'), 'o/r', '1', 'CANCELLED'), false);
  assert.equal(await readCutByTime(note('exceeded the maximum execution time'), 'o/r', '1', 'FAILURE'), false, 'a failure is a failure');
  assert.equal(await readCutByTime(ghOf([[/annotations/, answer([])]]), 'o/r', '1', 'CANCELLED'), null);
  assert.equal(await readCutByTime(ghOf([[/annotations/, { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' }]]), 'o/r', '1', 'CANCELLED'), null);
  await assert.rejects(readCutByTime(ghOf([]), 'o/r', '1', 'CANCELLED'), /unreadable/);
});

test('required checks: rulesets AND branch protection; nothing declared is [], anything unreadable is null', async () => {
  const branch = (rs: unknown) => answer({ protected: !!rs, protection: { enabled: !!rs, required_status_checks: rs ?? { enforcement_level: 'off', contexts: [], checks: [] } } });
  const rules = (list: unknown[]) => answer(list);
  const ruled = { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'from-ruleset' }] } };
  const read = (r: ReturnType<typeof answer>, b: ReturnType<typeof answer>) => readRequiredChecks(ghOf([[/rules\/branches\/release%2F1/, r], [/branches\/release%2F1$/, b]]), 'o/r', 'release/1');
  assert.deepEqual(await read(rules([ruled]), branch({ enforcement_level: 'non_admins', contexts: ['classic'], checks: [{ context: 'classic-check' }] })), ['classic', 'classic-check', 'from-ruleset']);
  assert.deepEqual(await read(rules([{ type: 'deletion' }]), branch(null)), []);
  const bad = { code: 1, stdout: '', stderr: 'HTTP 403' };
  assert.equal(await read(bad, branch(null)), null);
  assert.equal(await read(rules([ruled]), bad), null);
  assert.equal(await read(rules([ruled, { type: 'workflows' }]), branch(null)), null, 'required workflows: their check names cannot be listed');
});

test('live forge: a cancelled job is marked cut only with its annotation; the annotation is read once', async () => {
  const calls: string[] = [];
  const job = (name: string, id: number) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion: 'CANCELLED', detailsUrl: `https://github.com/o/r/actions/runs/1/job/${id}` });
  const forge = createLiveForge({ repo: 'o/r', gh: async (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'pr') return answer({ state: 'OPEN', headRefOid: head, statusCheckRollup: [job('slow', 7), job('superseded', 8)] });
    if (args[0] === 'api') return answer([{ message: args[1].includes('/7/') ? 'The job has exceeded the maximum execution time of 1h0m0s' : 'The operation was canceled.' }]);
    return { code: 0, stdout: '', stderr: '' };
  } });
  assert.deepEqual((await forge.checks(1, head)).map((c) => [c.name, c.status, c.timedOut ?? false]), [['slow', 'red', true], ['superseded', 'red', false]]);
  assert.deepEqual((await forge.checks(1, head)).map((c) => c.run), ['1', '1'], 'the run of each job, read from its url');
  await forge.checks(1, head);
  assert.equal(calls.filter((c) => c.includes('annotations')).length, 2);
});

test('a required check whose re-run has not started is not « cut twice »: no park, no second re-run', async () => {
  let state = applyTicketPatch(newState('r', { now: '2026-12-29T10:00:00.000Z' }), 'T1', { status: 'started', branch: 'b', pr: 1, head }, '2026-12-29T10:00:00.000Z');
  let job = '7', clock = Date.parse('2026-12-29T10:00:00.000Z');
  const reruns: string[][] = [];
  const pass = () => stepCi({ state, update: (m) => (state = m(state)), deps: {
    run: 'r', now: () => new Date(clock).toISOString(), sleep: async () => {}, log: () => {}, options: {}, fleet: { live: () => true, wake: async () => { throw new Error('nothing to tell an agent'); } },
    git: { head: async () => null, tree: async () => null, isMerged: async () => false } as unknown as GitPort,
    forge: { checks: async () => [{ name: 'e2e', status: 'red', jobId: job, timedOut: true }], requiredChecks: async () => ['e2e'], rerun: async (_n: number, names: string[]) => { reruns.push(names); } } as unknown as ForgePort,
  } });
  await pass();
  clock += 60 * 60_000;
  await pass();
  assert.deepEqual([reruns, state.tickets.T1.status], [[['e2e']], 'started']);
  assert.deepEqual(parseState(JSON.parse(JSON.stringify(state))).tickets.T1.ci?.cut?.jobs, { e2e: '7' }, 'the record survives a restart of the loop');
  job = '8';
  await pass();
  assert.deepEqual([reruns.length, state.tickets.T1.status, state.tickets.T1.parked?.cause], [1, 'parked', 'ci']);
});

test('the audit lists each unproven check: ticket, pull request, job', () => {
  const out = renderAudit({ run: 'r', file: 'f', events: [], bad: 0, tickets: [{ id: 'T1', title: null, status: 'merged', unproven: [{ name: 'mutation', job: '162', pr: 901 }] }] }, {});
  assert.match(out, /not proven +1 check\(s\).*T1 PR #901 mutation \(job 162\)/);
});

// GitHub requires `ci-ok` alone; `mutation` is a second workflow run (mobile-club/verdict#952, #967, #968)
const verdictRepo = (ci: string[], extra: Record<string, unknown> = {}) => behind(ci, { otherRun: ['mutation'], ...extra });
const quiet = (r: Awaited<ReturnType<typeof run>>) => assert.deepEqual([r.reruns('T1'), r.corrections('T1') + r.told('T1'), r.events.filter((e) => e.kind === 'park' || e.kind === 'pause' || e.kind === 'deliver-refused').length], [[], 0, 0]);

test('not required and red: merged, listed as not proven, the author informed once', async () => {
  const r = await run(verdictRepo(['red:mutation']));
  assert.deepEqual([r.result.report.merged, r.violations], [['T1'], []]);
  quiet(r);
  assert.equal(r.informed('T1'), 1);
  assert.deepEqual(r.result.report.unproven?.map((u) => [u.check, u.why]), [['mutation', 'red']]);
  assert.match(renderReport(r.result.report), /NOT PROVEN[\s\S]*T1 {2}PR #\d+ {2}mutation {2}\(job [^)]+\) {2}red/);
});

test('not required and still running: the approved head is merged without waiting for it', async () => {
  const r = await run(verdictRepo(['green'], { slowChecks: { mutation: 3 * 3600_000 } }));
  assert.deepEqual([r.result.report.merged, r.violations], [['T1'], []]);
  quiet(r);
  assert.deepEqual(r.result.report.unproven?.map((u) => [u.check, u.why]), [['mutation', 'running']]);
});

test('the same red that is not required on three pull requests: no pause, all merged, each author informed once', async () => {
  const ids = ['T1', 'T2', 'T3'];
  const r = await run({ ...verdictRepo([]), repo: { tickets: ids.map((id) => ({ id, dependsOn: [], spec: `spec/${id}.md` })) }, ci: Object.fromEntries(ids.map((id) => [id, ['red:mutation']])) });
  assert.deepEqual([r.result.exit, [...r.result.report.merged].sort(), r.violations], [0, ids, []]);
  assert.ok(!r.events.some((e) => e.kind === 'pause' || e.kind === 'ci-rerun'));
  assert.deepEqual(ids.map((id) => r.informed(id)), [1, 1, 1]);
});

test('the required check red: not merged, whatever else is', async () => {
  const r = await run(verdictRepo(['red:test+red:mutation', 'red:test', 'red:test', 'red:test']));
  assert.deepEqual([r.result.report.merged, r.violations], [[], []]);
  assert.deepEqual(r.result.report.parked.map((p) => p.cause), ['ci']);
  assert.ok(r.told('T1') >= 1, 'the author gets the real failure');
});

for (const none of [[], null] as Array<string[] | null>) {
  test(`required checks ${none ? 'none declared' : 'unreadable'}: a red is re-run and told, as before`, async () => {
    const r = await run({ ...verdictRepo(['red:mutation', 'green']), requiredChecks: none });
    assert.deepEqual(r.reruns('T1'), ['red-first-time']);
    assert.equal(r.informed('T1'), 0);
  });
}

/** one CI step over one ticket, the head as `checks` says */
const step = async (checks: Array<Record<string, unknown>>, required: string[]) => {
  let state = applyTicketPatch(newState('r', { now: '2026-12-31T10:00:00.000Z' }), 'T1', { status: 'started', branch: 'b', pr: 1, head, implementer: 'w1' }, '2026-12-31T10:00:00.000Z');
  const told: string[] = [];
  const reruns: string[][] = [];
  const pass = () => stepCi({ state, update: (m) => (state = m(state)), deps: {
    run: 'r', now: () => '2026-12-31T11:00:00.000Z', sleep: async () => {}, log: () => {}, options: {}, fleet: { live: () => true, wake: async (_w: string, text: string) => { told.push(text); } },
    git: { head: async () => null, tree: async () => null, isMerged: async () => false } as unknown as GitPort,
    forge: { checks: async () => checks, requiredChecks: async () => required, rerun: async (_n: number, names: string[]) => { reruns.push(names); } } as unknown as ForgePort,
  } });
  await pass();
  await pass();
  return { state: () => state, told, reruns };
};

test('the CI step says a red that is not required once, over two passes, and after a restart of the loop', async () => {
  const s = await step([{ name: 'ci-ok', status: 'green', steps: 1, run: '1' }, { name: 'mutation', status: 'red', jobId: '3', run: '2', logExtract: 'survivor at foo.ts' }, { name: 'slow', status: 'pending', run: '2' }], ['ci-ok']);
  assert.equal(s.told.length, 1);
  assert.match(s.told[0], /^CI information[\s\S]*not required on[\s\S]*survivor at foo\.ts/);
  assert.deepEqual([s.reruns, s.state().tickets.T1.ci?.told ?? null], [[], null]);
  assert.deepEqual(parseState(JSON.parse(JSON.stringify(s.state()))).tickets.T1.ci?.informed, ['mutation']);
});

test('the required check not registered yet is pending: a red that is not required starts no order', async () => {
  const s = await step([{ name: 'shard', status: 'red', jobId: '1', run: '1' }, { name: 'fine', status: 'green', run: '1' }], ['ci-ok']);
  assert.deepEqual([s.reruns, s.told.filter((t) => t.startsWith('CI is red')).length, s.told.length], [[], 0, 1]);
});

test('who decides: a red the red aggregate `needs:` does, one beside it or of another run does not', () => {
  const at = (s: number) => new Date(Date.parse('2026-12-31T10:00:00Z') + s * 1000).toISOString();
  const agg = { name: 'ci-ok', status: 'red' as const, run: '1', startedAt: at(500), at: at(510) };
  const roleOf = (c: Parameters<typeof judgeHead>[0][number], others = [agg]) => judgeHead([c, ...others], ['ci-ok']).get(c) ?? 'decides';
  assert.equal(roleOf({ name: 'shard', status: 'red', run: '1', at: at(400) }), 'decides');
  assert.equal(roleOf({ name: 'lint', status: 'red', run: '1', at: at(600) }), 'optional');
  assert.equal(roleOf({ name: 'mutation', status: 'red', run: '2', at: at(400) }), 'optional');
  assert.equal(roleOf({ name: 'mutation', status: 'pending', run: '2' }), 'optional');
  assert.equal(roleOf({ name: 'ci-ok', status: 'pending', run: '1' }, []), 'decides');
  assert.equal(judgeHead([{ name: 'x', status: 'red' as const }], null).size, 0);
});

test('the reviewer reading: once the required checks are over, an unfinished job that is not required is not waited for', async () => {
  const state = applyTicketPatch(newState('r', { now: '2026-12-31T10:00:00.000Z' }), 'T1', { status: 'started', branch: 'b', pr: 1, head }, '2026-12-31T10:00:00.000Z');
  const log = { runs: 2, reports: [], jobs: [{ name: 'ci-ok', jobId: '1', status: 'green' as const }, { name: 'mutation', jobId: '2', status: 'pending' as const }] };
  const read = async (ciOk: 'green' | 'pending', required: string[] | null) => {
    const forge = { ciTestLog: async () => log, requiredChecks: async () => required, checks: async () => [{ name: 'ci-ok', status: ciOk }, { name: 'mutation', status: 'pending' }] };
    const got = await ciLogOf({ st: () => state, deps: { forge, git: {}, options: {} } } as unknown as LoopCtx, 'T1', 1, head, []);
    return got!.jobs.map((j) => j.name);
  };
  assert.deepEqual(await read('green', ['ci-ok']), ['ci-ok']);
  assert.deepEqual(await read('pending', ['ci-ok']), ['ci-ok', 'mutation'], 'a required check still running: waited for');
  assert.deepEqual(await read('green', null), ['ci-ok', 'mutation'], 'nothing declared: as before');
  const claim = [{ k: '1', test: 'a.test.ts::x', job: 'mutation' }];
  const checks = (ciOk: 'green' | 'pending') => [{ name: 'ci-ok', status: ciOk }, { name: 'mutation', status: 'pending' as const }];
  assert.deepEqual(judgeCiClaims(claim, checks('green'), ['ci-ok']).refused, [{ job: 'mutation', why: 'job-unfinished-not-required' }]);
  assert.deepEqual(judgeCiClaims(claim, checks('pending'), ['ci-ok']).pending, ['mutation']);
  assert.deepEqual(judgeCiClaims(claim, checks('green')).pending, ['mutation']);
});

test('the ladder never reads a red that is not required as the implementer turn', async () => {
  const r = await run(verdictRepo(['red:mutation'], { requiredChecks: ['ci-ok', 'never-registers'] }));
  assert.ok(r.log.some((l) => /turn: CI \/ the forge/.test(l)), r.log.filter((l) => /turn:/.test(l)).slice(-3).join(' | '));
  assert.ok(!r.log.some((l) => /turn: the implementer \S+ \(red:/.test(l)));
  assert.deepEqual([r.result.report.merged, r.told('T1'), r.informed('T1')], [[], 0, 1]);
});

