// #753 — ON-1 (v0.5.408, NMC-6512): a reviewer refused its own databases by the Docker relay (4 containers of two WAITING implementers) recorded `tests: null` ×4 for tests CI had run green on that head, and the loop had no exit for a repeated disagreement.
// R1 a criterion test is proven by `ran` or by `ci` (a named test passed in a CI job of the same head, cited; the loop checks the job through the forge), `not-runnable` stays a BLOCKING finding.
// R2 a waiting member (upstream / CONNECT / nomination) is asked to stop its containers; counted. R3 the same finding open through 3 reviews of one head parks `disagreement` at once, with the last two statements.
// One arm per rule on the dummy fleet (scenarios criteria-tests-ci, containers-waiting, disagreement-parks), the pure rules they rest on, the audit counts, the controls (switch OFF / port without a count); mutants: scripts/fanout-preuve-ci-mutants.mjs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { renderSummary, summarize } from './fanout-audit.ts';
import { readLoopState } from './fanout-loop-side.ts';
import { createLiveFleet } from './fanout-loop-live-fleet.ts';
import { dispatchFanoutAcceptance, type AcceptanceHostDeps } from './fanout-acceptance-host.ts';
import { applyTicketPatch, newState, stateFile, updateState } from './fanout-state.ts';
import { notRunnableFindingId, parseCriterionTests, renderReviewerTestsSection, testFindings, testsCounts } from './fanout-criteria-tests.ts';
import { ciClaimsOf, judgeCiClaims } from './fanout-loop-ci-claims.ts';
import { containerWaitOf, DEFAULT_CONTAINER_GRACE_MS } from './fanout-loop-containers.ts';
import { DISAGREEMENT_ROUNDS, disagreementReason, standingFindings } from './fanout-loop-disagree.ts';
import type { ReviewEntry, TicketState } from './fanout-state.ts';

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fanout-loop-scenarios');
const load = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')));
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-753-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const OPTS = { stallMs: 4 * 3_600_000, maxPasses: 3000 };
const journal = (home: string, run: string): LoopEvent[] => readEvents(eventsFile(home, run)).events;
const refusal = (raw: unknown): string => { try { parseCriterionTests(raw, (m) => { throw new Error(m); }); } catch (e) { return (e as Error).message; } return ''; };
const REF = 'src/a.test.ts::shows the state of the parcel';

// ── R1 — the proof of a test: ran | ci | not-runnable ────────────────────────────────────────────────────────────────
test('R1 parse: a `ci` proof names the job and a line that names the test; `not-runnable` carries nothing else; `ran` is the default', () => {
  const ci = parseCriterionTests({ 1: { test: REF, result: 'green', source: 'ci', job: 'Tests API V2', line: '✓ shows the state of the parcel (12 ms)' } }, () => { throw new Error('refused'); });
  assert.deepEqual(ci['1'], { test: REF, result: 'green', source: 'ci', job: 'Tests API V2', line: '✓ shows the state of the parcel (12 ms)' });
  assert.deepEqual(parseCriterionTests({ 1: { test: REF, source: 'not-runnable' } }, () => { throw new Error('x'); })['1'], { test: REF, source: 'not-runnable' });
  assert.deepEqual(parseCriterionTests({ 1: { test: REF, result: 'green', source: 'ran', why: 'outside-ci' } }, () => { throw new Error('x'); })['1'], { test: REF, result: 'green', source: 'ran', why: 'outside-ci' }, '#773: a local run says why');
  assert.match(refusal({ 1: { test: REF, result: 'green', source: 'ci', line: '✓ shows the state of the parcel' } }), /names the job/, 'a ci proof with no job');
  assert.match(refusal({ 1: { test: REF, result: 'green', source: 'ci', job: 'Tests API V2' } }), /cites its line/, 'a ci proof with no line');
  assert.match(refusal({ 1: { test: REF, result: 'green', source: 'ci', job: 'Tests API V2', line: '✓ some other test (3 ms)' } }), /names the test/, 'a line that does not name the test proves nothing');
  assert.match(refusal({ 1: { test: REF, source: 'not-runnable', result: 'green' } }), /could not be run/, 'a test nobody ran has no result');
  assert.match(refusal({ 1: { test: REF, result: 'green', job: 'x' } }), /belong to "source":"ci"/, 'a job with no ci source');
  assert.match(refusal({ 1: { test: REF, result: 'green', source: 'guess' } }), /ran \| ci \| not-runnable/, 'an unknown source');
  assert.match(refusal({ 1: { test: null, source: 'ci' } }), /no source/, 'a criterion with no test has no source');
  assert.match(refusal({ 1: { test: REF } }), /"source":"ci"/, 'the refusal now names the two other ways');
});

test('R1 findings: `not-runnable` is BLOCKING and never a silent approval; a ci green makes none; a ci red is red (and says the job); counts split the proofs', () => {
  const criteria = ['one', 'two', 'three', 'four'];
  const f = testFindings({
    1: { test: REF, result: 'green', source: 'ci', job: 'Tests API V2', line: `✓ ${REF.split('::')[1]}` },
    2: { test: REF, source: 'not-runnable' },
    3: { test: REF, result: 'red', source: 'ci', job: 'Tests API V2', line: `✗ ${REF.split('::')[1]}` },
    4: { test: null },
  }, criteria);
  assert.deepEqual(Object.keys(f).sort(), ['criterion-2-test-not-runnable', 'criterion-3-test-red', 'criterion-4-no-test']);
  assert.equal(notRunnableFindingId('2'), 'criterion-2-test-not-runnable');
  assert.equal(f['criterion-2-test-not-runnable'].severity, 'BLOCKING');
  assert.match(String(f['criterion-2-test-not-runnable'].text), /NOT RUN on this head/);
  assert.match(String(f['criterion-3-test-red'].text), /CI job Tests API V2/);
  const c = testsCounts({ 1: { test: REF, result: 'green', source: 'ci', job: 'j', line: 'l' }, 2: { test: REF, source: 'not-runnable' }, 3: { test: REF, result: 'green', source: 'ran', why: 'path-filter' }, 4: { test: null } }, 4);
  assert.deepEqual([c.withTest, c.ran, c.ci, c.notRunnable, c.none, c.green, c.red], [3, 1, 1, 1, 1, 2, 0]);
});

test('R1 the reviewer is told the two other ways, and that the loop checks the job on the head; the wording names nothing a writer cannot see', () => {
  const t = renderReviewerTestsSection(['a criterion'], 'a'.repeat(40)).join('\n');
  assert.match(t, /"source":"ci","job":/);
  assert.match(t, /"source":"not-runnable"/);
  assert.match(t, /the loop checks that job on the forge/);
  assert.match(t, /a CI run of another head proves nothing/);
});

test('R1 the loop judges a CI claim against the forge: the job is a check OF THE HEAD, green, with steps — else refused (absent / red / ran nothing); pending waits', () => {
  const claims = ciClaimsOf({ tests: { 1: { test: REF, result: 'green', source: 'ci', job: 'Tests API V2', line: 'l' }, 2: { test: REF, result: 'green', source: 'ci', job: 'Tests API V2', line: 'l' }, 3: { test: REF, result: 'green' } } });
  assert.deepEqual(claims.map((c) => c.k), ['1', '2'], 'only the ci proofs are claims');
  const ok = (name: string, status: 'green' | 'red' | 'pending', steps?: number) => ({ name, status, ...(steps !== undefined ? { steps } : {}) });
  assert.deepEqual(judgeCiClaims(claims, [ok('Tests API V2', 'green', 4)]), { verified: ['Tests API V2'], pending: [], refused: [] });
  assert.deepEqual(judgeCiClaims(claims, [ok('lint', 'green', 2)]).refused, [{ job: 'Tests API V2', why: 'job-absent' }]);
  assert.deepEqual(judgeCiClaims(claims, [ok('Tests API V2', 'red', 0)]).refused, [{ job: 'Tests API V2', why: 'job-red' }]);
  assert.deepEqual(judgeCiClaims(claims, [ok('Tests API V2', 'green', 0)]).refused, [{ job: 'Tests API V2', why: 'job-ran-nothing' }]);
  assert.deepEqual(judgeCiClaims(claims, [ok('Tests API V2', 'green')]).refused, [{ job: 'Tests API V2', why: 'job-ran-nothing' }], 'a green with no step count proves nothing ran');
  assert.deepEqual(judgeCiClaims(claims, [ok('Tests API V2', 'pending')]).pending, ['Tests API V2']);
});

test('R1 dummy fleet: a ci claim the forge bears out is approved; one it does not is held and the reviewer records again; `not-runnable` blocks; the journal and the audit count the proofs and the loop\'s own check', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('criteria-tests-ci'), options: { ...OPTS, criteriaTests: true } });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2', 'T3']);
  assert.deepEqual(r.violations, []);
  const ev = journal(home, 'criteria-tests-ci');
  const recs = (t: string) => ev.filter((e) => e.kind === 'record' && e.ticket === t).map((e) => e.verdict);
  assert.deepEqual(recs('T1'), ['approve'], 'proven by the head\'s CI: approved at once');
  assert.deepEqual(recs('T2'), ['approve', 'approve'], 'the first approve cited a job the head does not have: the reviewer was told to record again');
  assert.deepEqual(recs('T3'), ['changes-requested', 'approve'], 'not runnable: BLOCKING, then fixed');
  assert.ok(ev.find((e) => e.kind === 'record' && e.ticket === 'T3')!.findings!.toString().includes('criterion-1-test-not-runnable:BLOCKING:fix'));
  const ci = ev.filter((e) => e.kind === 'criteria-ci').map((e) => `${e.ticket}:${e.reason}`);
  assert.deepEqual(ci, ['T1:verified', 'T2:refused', 'T2:reread-asked'], 'the loop checked the claims itself through the forge');
  assert.deepEqual(ev.find((e) => e.kind === 'criteria-ci' && e.ticket === 'T2' && e.reason === 'refused')!.jobs, ['e2e:job-absent']);
  const t2first = ev.filter((e) => e.kind === 'merge' && e.ticket === 'T2')[0], reread = ev.find((e) => e.kind === 'criteria-ci' && e.reason === 'reread-asked')!;
  assert.ok(reread.ts < t2first.ts, 'T2 merged only after the re-read');
  const maps = ev.filter((e) => e.kind === 'criteria-map');
  assert.deepEqual([maps.find((e) => e.ticket === 'T1')!.ci, maps.find((e) => e.ticket === 'T1')!.ran], [2, 0]);
  assert.deepEqual(maps.find((e) => e.ticket === 'T3' && e.review === 1)!.sources, ['1=not-runnable']);
  assert.deepEqual(ev.find((e) => e.kind === 'criteria-run' && e.ticket === 'T3' && e.review === 1)!.runs, [], 'a test nobody ran has no run');
  const sum = summarize({ events: ev, tickets: [], bad: 0, run: 'x' } as never);
  assert.deepEqual(sum.criteriaSources, { ran: 2, ci: 3, notRunnable: 1, ciVerified: 1, ciRefused: 1, ranWhy: { 'outside-ci': 2 } });
  assert.equal(sum.criteriaTests!.approvalsMissingTest, 0);
  assert.match(renderSummary(sum, 'S').join('\n'), /proofs: ran 2 \(why: outside-ci 2\), ci 3, not runnable 1; CI claims the loop checked: 1 verified, 1 refused/);
});

test('R1 a CI claim the forge never bears out never merges: the reviewer is told to record again as often as a « fixed » is re-read, then the ticket is parked — never approved on the claim', async () => {
  const home = tmp();
  const sc = load('criteria-tests-ci');
  sc.run = 'criteria-tests-ci-false';
  sc.agents!.T2.reviewer = Array.from({ length: 5 }, () => ({ do: 'approve' as const, tests: { 1: 'ci-false' as const } }));
  const r = await runDummyLoop({ home, scenario: sc, options: { ...OPTS, criteriaTests: true } });
  assert.equal(r.result.exit, 3);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T3'], 'T2 never merged on a claim the forge did not bear out');
  assert.match(r.result.report.parked.find((p) => p.ticket === 'T2')!.reason, /^the CI claim of review 4 \(e2e: job-absent\) is refused by the forge and the reviewer was already told to record again 3 times/);
  const ev = journal(home, 'criteria-tests-ci-false');
  assert.equal(ev.filter((e) => e.kind === 'criteria-ci' && e.reason === 'reread-asked').length, 3);
  assert.equal(ev.filter((e) => e.kind === 'park' && e.ticket === 'T2' && e.reason === 'ci-claim-refused').length, 1);
  assert.equal(ev.filter((e) => e.kind === 'merge' && e.ticket === 'T2').length, 0);
});

test('R1 OFF control: the same scenario with criteriaTests off journals no criteria event and no proof counts (the dummy reviewer records no `tests`)', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('criteria-tests-ci'), options: OPTS });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''}`);
  const ev = journal(home, 'criteria-tests-ci');
  assert.equal(ev.filter((e) => e.kind === 'criteria-ci' || e.kind === 'criteria-map' || e.kind === 'criteria-run').length, 0);
  const sum = summarize({ events: ev, tickets: [], bad: 0, run: 'x' } as never);
  assert.equal('criteriaSources' in sum, false);
  assert.equal('criteriaTests' in sum, false);
});

// ── R2 — a member that waits holds no container ──────────────────────────────────────────────────────────────────────
test('R2 a ticket\'s turn is read as a wait class: upstream / CONNECT / nomination — never its own move', () => {
  assert.equal(containerWaitOf('waits for CONNECT from T1 (not reviewed yet)'), 'connect');
  assert.equal(containerWaitOf('the upstream ticket'), 'upstream');
  assert.equal(containerWaitOf('the loop (reads the nominated head)'), 'nomination');
  assert.equal(containerWaitOf('the loop (opens the PR)'), 'nomination');
  for (const own of ['the implementer ws-1 (corrections)', 'the implementer ws-1 (CONNECT from T1 is due — upstream approved)', 'the reviewer ws-2', 'CI / the forge (the loop merges when green)', 'the loop (an implementer is to be started)']) assert.equal(containerWaitOf(own), null, own);
});

test('R2 dummy fleet: waiting members that hold containers are asked once after the grace and are counted; the one that obeys is freed within a minute, the one that does not is said STILL HELD and asked once more, never a third time', async () => {
  const home = tmp();
  const between: string[][] = []; // the sidecar's wait episodes at every pass where T1 is merged and T2 is not: the wait is over, so is its episode
  const r = await runDummyLoop({ home, scenario: load('containers-waiting'), options: OPTS, wrap: (d) => ({ ...d, async sleep(ms: number) { const st = readLoopState(home, 'containers-waiting'); if (st && st.tickets.T1?.status === 'merged' && st.tickets.T2?.status !== 'merged') between.push(Object.keys(st.loop.freed ?? {})); return d.sleep(ms); } }) });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2', 'T3']);
  assert.deepEqual(r.violations, []);
  const ev = journal(home, 'containers-waiting').filter((e) => e.kind === 'containers');
  const line = (t: string) => ev.filter((e) => e.ticket === t).map((e) => e.reason);
  assert.deepEqual(line('T2'), ['asked', 'freed'], 'a member that obeys: asked once, then seen with none');
  assert.deepEqual(line('T3'), ['asked', 'still-held', 'asked'], 'a member that keeps them: asked, said still held a settle time later, asked once more');
  assert.deepEqual(line('T1'), [], 'a member whose turn it is (it holds none) is never asked');
  const asked = ev.find((e) => e.ticket === 'T2' && e.reason === 'asked')!, freed = ev.find((e) => e.ticket === 'T2' && e.reason === 'freed')!;
  assert.deepEqual([asked.held, asked.wait, freed.held], [2, 'upstream', 2]);
  assert.ok(Number(asked.waitedMin) >= DEFAULT_CONTAINER_GRACE_MS / 60_000, 'asked only after the grace');
  assert.ok(Number(freed.afterMin) <= 1, 'measure: no container of the obeying waiting member one minute after the ask');
  assert.deepEqual(ev.find((e) => e.ticket === 'T3' && e.reason === 'still-held')!.afterMin, 10, 'still held after the 10-min settle time');
  const world = r.world.events;
  assert.equal(world.filter((e) => e.ev === 'containers-order').length, 3, '3 orders reached the members (T2 once, T3 twice)');
  assert.equal(world.filter((e) => e.ev === 'containers-stopped').length, 1, 'only the member that obeys stopped them');
  const sum = summarize({ events: journal(home, 'containers-waiting'), tickets: [], bad: 0, run: 'x' } as never);
  assert.deepEqual(sum.containers, { asked: 3, held: 6, freed: 1, stillHeld: 1, byWait: { upstream: 3 } });
  assert.match(renderSummary(sum, 'S').join('\n'), /containers {4}held by waiting members: 3 ask\(s\) \(6 container\(s\) counted at them; by wait upstream 3\), freed 1, still held after the settle time 1/);
  const st = readLoopState(home, 'containers-waiting')!;
  assert.deepEqual(Object.keys(st.loop.freed ?? {}), [], 'every wait episode ended with its ticket: nothing left in the sidecar');
  assert.ok(between.length > 0 && between.every((k) => k.length === 0), `once its upstream merged, a member is no longer in a wait episode (seen ${JSON.stringify(between)})`);
});

test('R2 control: a fleet that cannot count containers (the port has no `containersOf`) is never asked anything; and a scenario without containers journals no `containers` event', async () => {
  const home = tmp();
  const base = load('working-not-idle');
  const r = await runDummyLoop({ home, scenario: base, options: OPTS });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''}`);
  assert.equal(journal(home, base.run ?? 'working-not-idle').filter((e) => e.kind === 'containers').length, 0);
  const sum = summarize({ events: journal(home, base.run ?? 'working-not-idle'), tickets: [], bad: 0, run: 'x' } as never);
  assert.deepEqual(sum.containers, { asked: 0, held: 0, freed: 0, stillHeld: 0, byWait: {} });
});

test('R2 port: the live fleet reads the host\'s container counts per live member; a host that says nothing is UNKNOWN (null), never « holds none »', async () => {
  const mk = (reply: Record<string, unknown>) => createLiveFleet({ run: 'r', caller: 'c', key: 'k', cli: async () => ({ code: 0, stdout: '{}', stderr: '' }), host: async () => reply, readState: () => ({ tickets: { T: { implementer: 'w1' }, U: { implementer: 'w2' } } }) as never });
  const g = await mk({ ok: true, live: ['w1', 'w2'], containers: { w1: 4 } });
  assert.equal(g.containersOf!('w1'), 4);
  assert.equal(g.containersOf!('w2'), 0, 'a host that counts and lists none for w2: it holds none');
  assert.equal(g.containersOf!('w9'), null, 'not live: unknown');
  const h = await mk({ ok: true, live: ['w1'] });
  assert.equal(h.containersOf!('w1'), null, 'a host that does not report containers: unknown');
});

test('R2 host op `live`: reports the attributed containers of the run\'s live members when the host counts them, and nothing when it does not', async () => {
  const home = tmp();
  updateState(stateFile(home, 'run1'), () => applyTicketPatch(newState('run1', { target: 'main', repo: null, now: '2026-01-01T00:00:00.000Z' }), 'T1', { implementer: 'ws-impl' }, '2026-01-01T00:00:00.000Z'));
  const base = { home, now: () => '2026-01-01T00:00:00.000Z', isWorkspace: () => true, isLive: () => true, vouches: (id: string, key?: string) => id === 'run1' && key === 'k', repoPath: () => undefined, spawn: async () => ({ ok: false }), post: () => undefined } as unknown as AcceptanceHostDeps;
  const ask = (deps: AcceptanceHostDeps) => dispatchFanoutAcceptance({ run: 'run1', from: 'run1', key: 'k', op: 'live', ids: ['ws-impl', 'ws-stranger'] }, deps);
  assert.deepEqual(await ask({ ...base, containersOf: (id: string) => (id === 'ws-impl' ? 3 : null) } as AcceptanceHostDeps), { ok: true, op: 'live', live: ['ws-impl'], containers: { 'ws-impl': 3 } }, 'a stranger is not the run\'s: never reported');
  assert.equal('containers' in ((await ask(base)) as object), false, 'a host that cannot count says nothing');
});

// ── R3 — a repeated disagreement parks ───────────────────────────────────────────────────────────────────────────────
const mkReview = (n: number, head: string, tree: string | null, findings: string[], closed: string[] = [], verdict: 'changes-requested' | 'approve' = 'changes-requested'): ReviewEntry => ({ n, reviewer: 'rev', head, tree, verdict, findings, closed, at: '2026-12-01T10:00:00.000Z' } as unknown as ReviewEntry);
const fnd = (ids: string[]): TicketState['findings'] => Object.fromEntries(ids.map((id) => [id, { severity: 'BLOCKING', text: `${id} text` }])) as never;
const tk = (reviews: ReviewEntry[], ids: string[]): TicketState => ({ reviews, findings: fnd(ids) } as unknown as TicketState);

test('R3 pure: a finding open through 3 consecutive reviews of ONE content stands; another content, a `fixed`, an approve in between, or only 2 rounds do not', () => {
  const H = 'h'.repeat(40), G = 'g'.repeat(40);
  const three = tk([mkReview(1, H, 't1', ['F1']), mkReview(2, H, 't1', ['F2']), mkReview(3, H, 't1', ['F3'])], ['F1', 'F2', 'F3']);
  assert.deepEqual(standingFindings(three, three.reviews![2], ['F1', 'F2', 'F3']), { ids: ['F1'], reviews: [1, 2, 3] }, 'F1 was open in all three; F2 and F3 were raised later');
  const two = tk([mkReview(1, H, 't1', ['F1']), mkReview(2, H, 't1', ['F2'])], ['F1', 'F2']);
  assert.deepEqual(standingFindings(two, two.reviews![1], ['F1', 'F2']).ids, [], `${DISAGREEMENT_ROUNDS - 1} rounds are not enough`);
  const moved = tk([mkReview(1, H, 't1', ['F1']), mkReview(2, G, 't2', ['F2']), mkReview(3, G, 't2', ['F3'])], ['F1', 'F2', 'F3']);
  assert.deepEqual(standingFindings(moved, moved.reviews![2], ['F1', 'F2', 'F3']).ids, [], 'a new head / tree in between: the count starts again');
  const sameTree = tk([mkReview(1, H, 't1', ['F1']), mkReview(2, G, 't1', ['F2']), mkReview(3, 'k'.repeat(40), 't1', ['F3'])], ['F1', 'F2', 'F3']);
  assert.deepEqual(standingFindings(sameTree, sameTree.reviews![2], ['F1', 'F2', 'F3']).ids, ['F1'], 'the same TREE under other shas is the same content');
  const fixed = tk([mkReview(1, H, 't1', ['F1']), mkReview(2, H, 't1', ['F2'], ['F1']), mkReview(3, H, 't1', ['F3'])], ['F1', 'F2', 'F3']);
  assert.deepEqual(standingFindings(fixed, fixed.reviews![2], ['F2', 'F3']).ids, [], 'F1 was closed by a « fixed »: nothing stands');
  const approved = tk([mkReview(1, H, 't1', ['F1']), mkReview(2, H, 't1', [], [], 'approve'), mkReview(3, H, 't1', ['F2'])], ['F1', 'F2']);
  assert.deepEqual(standingFindings(approved, approved.reviews![2], ['F1', 'F2']).ids, [], 'an approve in between ends the run of rounds');
});

test('R3 the reason carries the finding, the rounds and the last two statements, and fits a park reason', () => {
  const r = disagreementReason({ ids: ['F1'], reviews: [1, 2, 3], where: 'abcdef012345', reviewerSaid: 'the test of criterion 2 is missing '.repeat(30), implementerSaid: null });
  assert.match(r, /^disagreement: F1 stood open through reviews 1, 2, 3 of abcdef012345 — no new head, no « fixed »/);
  assert.match(r, /implementer: \(said nothing\)/);
  assert.ok(r.length < 1000, `${r.length} chars`);
});

test('R3 dummy fleet: a finding the reviewer keeps through 3 reviews of one head parks the ticket at once with the two last statements; the run goes on without waiting for the stall', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('disagreement-parks'), options: { stallMs: 30 * 60_000, maxPasses: 1500 } });
  assert.equal(r.result.exit, 3);
  assert.deepEqual([...r.result.report.merged], ['T2'], 'the other ticket merged');
  assert.deepEqual(r.result.report.parked.map((p) => [p.ticket, p.cause]), [['T1', 'situation']]);
  assert.match(r.result.report.parked[0].reason, /^disagreement: F1 stood open through reviews 1, 2, 3 of [0-9a-f]{12} — no new head, no « fixed » — reviewer: « src\/x\.ts:1 the scripted finding » — implementer: « T1: fixed — no code change/);
  assert.ok(!/stalled/.test(r.result.reason ?? ''), 'not the stall');
  assert.deepEqual(r.violations, []);
  const ev = journal(home, 'disagreement-parks');
  const park = ev.find((e) => e.kind === 'park')!;
  assert.deepEqual([park.reason, park.cause, park.ticket, park.round, park.rounds, park.findings], ['disagreement', 'situation', 'T1', 3, 3, ['F1']]);
  assert.match(String(park.reviewerSaid), /scripted finding/);
  assert.match(String(park.implementerSaid), /fixed — no code change/);
  assert.equal(ev.filter((e) => e.kind === 'record' && e.ticket === 'T1').length, 3, 'parked on the 3rd review, not later');
  assert.equal(ev.filter((e) => e.kind === 'park').length, 1);
  const recordT = ev.filter((e) => e.kind === 'record' && e.ticket === 'T1').at(-1)!.ts;
  assert.equal(park.ts, recordT, 'at once: the same pass as the third review');
  const sum = summarize({ events: ev, tickets: [], bad: 0, run: 'x' } as never);
  assert.deepEqual(sum.disagreements, { parked: 1, tickets: ['T1'] });
  assert.match(renderSummary(sum, 'S').join('\n'), /disagreements 1 parked \(T1\)/);
});

test('R3 control (#751 stays): a « fixed » with no new commit still re-reads the head once and approves; no disagreement is counted', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('reread-fixed-no-commit'), options: { stallMs: 30 * 60_000, maxPasses: 1500 } });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''}`);
  const sum = summarize({ events: journal(home, 'reread-fixed-no-commit'), tickets: [], bad: 0, run: 'x' } as never);
  assert.deepEqual(sum.disagreements, { parked: 0, tickets: [] });
  assert.equal(sum.stalls.rereads, 1);
});
