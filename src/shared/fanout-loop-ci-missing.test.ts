// #775 — series 15 OFF-2 (v410): GitHub Actions was down 16:26Z–19:14Z, two PR heads pushed at 17:41Z never got an Actions run (only the Vercel checks), and the loop answered `deliver-refused zero-steps` on every pass: `zero-steps` / `no-checks` are
// RULED refusals (no order, nothing the author can do), `stepCi` skipped a 0-check head as pending, and `ci-rerun` only re-runs RED jobs — nothing ever acted, the run would have parked at the stall bound.
// The rules below each have a mutant (scripts/fanout-ci-missing-mutants.mjs): R1 a head with zero runs for N min (MERGEABLE) is `ci-missing` and re-delivered without a new sha, once per head per window, bounded; R2 a CONFLICTING head is the SYNC order's, never a
// re-delivery; R3 a declared Actions outage is an EXTERNAL pause (no clock, no agent counted, the run is not stalled); R4 `fanout audit` counts it all; unknown is never « missing ».
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { readLoopState } from './fanout-loop-side.ts';
import { renderSummary, summarize } from './fanout-audit.ts';
import { createLiveForge } from './fanout-loop-live-forge.ts';
import { createGithubStatus } from './fanout-loop-live-status.ts';
import { DEFAULT_CI_MISSING_MS, stepCiMissing } from './fanout-loop-ci-missing.ts';
import { FakeForge } from './fanout-loop-live-fake-gh.ts';
import { DEFAULT_OPTIONS, newCtx, type LoopDeps } from './fanout-loop.ts';
import { applyTicketPatch, newState, setPlan, stateFile, updateState } from './fanout-state.ts';

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fanout-loop-scenarios');
const load = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')));
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-cimiss-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const MIN = 60_000;
const OPTS = { stallMs: 60 * MIN, maxPasses: 1500 };
const journal = (home: string, run: string): LoopEvent[] => readEvents(eventsFile(home, run)).events;
const go = async (name: string, options: Record<string, unknown> = {}) => { const home = tmp(); const r = await runDummyLoop({ home, scenario: load(name), options: { ...OPTS, ...options } }); return { r, home, ev: journal(home, name), world: r.world.events }; };
const cim = (ev: LoopEvent[], reason: string, ticket?: string): LoopEvent[] => ev.filter((e) => e.kind === 'ci-missing' && e.reason === reason && (ticket === undefined || e.ticket === ticket));
const at = (e: LoopEvent): number => Date.parse(e.ts);

// ── R1 the replay: two heads, only the external check, no run ever ──────────────────────────────────────────────────
test('R1 replay (OFF-2): two heads with no Actions run are re-delivered by close + reopen after the window — no new sha — CI runs, both merge; with the rule off the same run parks at the stall bound', async () => {
  const off = await go('ci-missing-lost', { ciMissingMs: 0, stallMs: 40 * MIN });
  assert.equal(off.r.result.exit, 3, 'rule off: nothing ever acts on a head with no run — the stall bound parks both');
  assert.deepEqual(off.r.result.report.merged, []);
  assert.equal(off.ev.filter((e) => e.kind === 'park').length, 2, 'the old behaviour: parked at the stall bound, never re-triggered');
  assert.equal(off.world.filter((e) => e.ev === 'ci-redeliver').length, 0);

  const { r, home, ev, world } = await go('ci-missing-lost');
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['A', 'B']);
  assert.deepEqual(r.violations, []);
  for (const t of ['A', 'B']) {
    const opened = world.find((e) => e.ev === 'pr-open' && e.ticket === t)!;
    assert.ok(world.find((e) => e.ev === 'ci-lost' && e.ticket === t), `${t}: the dummy forge lost the webhook of its first head`);
    const det = cim(ev, 'detected', t);
    assert.equal(det.length, 1, `${t}: ONE ci-missing event`);
    assert.ok(Number(det[0].waitedMin) >= DEFAULT_CI_MISSING_MS / MIN, `${t}: not before the window (${det[0].waitedMin} min)`);
    const red = cim(ev, 'redeliver', t);
    assert.equal(red.length, 1, `${t}: one re-delivery`);
    assert.equal(red[0].via, 'reopen');
    assert.equal(world.filter((e) => e.ev === 'ci-redeliver' && e.ticket === t).length, 1, `${t}: the forge saw ONE close + reopen`);
    assert.equal(world.filter((e) => e.ev === 'pr-open' && e.ticket === t).length, 1, `${t}: the PR is the same one — never a second`);
    assert.equal(world.filter((e) => e.ev === 'spawn' && e.ticket === t).length, 1, `${t}: its implementer is untouched`);
    const rec = cim(ev, 'recovered', t);
    assert.equal(rec.length, 1, `${t}: the outcome is journaled`);
    assert.equal(rec[0].by, 'redelivery');
    assert.ok(world.some((e) => e.ev === 'ci-start' && e.ticket === t && e.t >= (opened.t as number) + DEFAULT_CI_MISSING_MS), `${t}: a CI run started after the re-delivery`);
    assert.ok(ev.some((e) => e.kind === 'merge' && e.ticket === t), `${t}: delivered`);
  }
  assert.equal(world.filter((e) => e.ev === 'commit' && /empty/.test(String(e.label ?? ''))).length, 0, 'never an empty commit');
  assert.equal(ev.filter((e) => e.kind === 'order' || e.kind === 'replace' || e.kind === 'park').length, 0, 'no agent was ordered, replaced or parked for a fault that is not theirs');
  assert.equal(readLoopState(home, 'ci-missing-lost')!.loop.ciMissing?.A, undefined, 'the record is cleared once CI runs');
});

test('R1 the window and the bound: one re-delivery per head per window, at most two, then `unrecovered` once — and nothing more is sent', async () => {
  const { r, ev, world } = await go('ci-missing-useless', { stallMs: 90 * MIN });
  assert.equal(r.result.exit, 3, 'a re-delivery that does not start CI cannot save the ticket: it parks at the stall bound');
  const red = cim(ev, 'redeliver', 'A');
  assert.equal(red.length, 2, 'two attempts, no more');
  assert.equal(world.filter((e) => e.ev === 'ci-redeliver').length, 2);
  assert.ok(at(red[1]) - at(red[0]) >= DEFAULT_CI_MISSING_MS, `one attempt per window (${(at(red[1]) - at(red[0])) / MIN} min apart)`);
  assert.equal(cim(ev, 'unrecovered', 'A').length, 1, 'said once');
  assert.equal(cim(ev, 'unrecovered', 'A')[0].cause, 'attempts-spent');
  assert.equal(cim(ev, 'detected', 'A').length, 1);
  assert.equal(cim(ev, 'recovered', 'A').length, 0);
  assert.ok(at(cim(ev, 'unrecovered', 'A')[0]) - at(red[1]) >= DEFAULT_CI_MISSING_MS, 'the verdict waits one more window for the last attempt');
});

test('R1 unknown is never « missing »: a forge that cannot count the runs gets no re-delivery', async () => {
  const { r, ev, world } = await go('ci-missing-unknown', { stallMs: 40 * MIN });
  assert.equal(r.result.exit, 3);
  assert.equal(ev.filter((e) => e.kind === 'ci-missing').length, 0);
  assert.equal(world.filter((e) => e.ev === 'ci-redeliver').length, 0);
});

test('R1 the window is a setting: --ci-missing-min', async () => {
  const { r, ev } = await go('ci-missing-lost', { ciMissingMs: 3 * MIN });
  assert.equal(r.result.exit, 0);
  const det = cim(ev, 'detected', 'A')[0];
  assert.ok(Number(det.waitedMin) >= 3 && Number(det.waitedMin) < 10, `waited ${det.waitedMin} min`);
});

// ── R2 a CONFLICTING head ───────────────────────────────────────────────────────────────────────────────────────────
// #964: the scenario's `sync` waits 20 min, so the head stays CONFLICTING past the 2-min window — a sync faster than the window left M11 (redeliver a CONFLICTING head) unkilled.
test('R2 a CONFLICTING head has no merge ref, so no run can start on it: the loop sends the SYNC order, never close/reopen', async () => {
  const { r, ev, world } = await go('ci-missing-conflicting', { ciMissingMs: 2 * MIN });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2']);
  assert.ok(world.some((e) => e.ev === 'pr-open' && e.ticket === 'T2'));
  assert.equal(ev.filter((e) => e.kind === 'ci-missing').length, 0, 'no ci-missing state for a CONFLICTING head');
  assert.equal(world.filter((e) => e.ev === 'ci-redeliver').length, 0, 'the PR was never closed and reopened');
  assert.ok(ev.some((e) => e.kind === 'order' && e.order === 'sync' && e.ticket === 'T2'), 'the SYNC order went out');
  assert.equal(world.filter((e) => e.ev === 'pr-close').length, 0);
});

// ── R3 the forge's outage ───────────────────────────────────────────────────────────────────────────────────────────
test('R3 a declared Actions outage is an EXTERNAL pause in the journal: no clock runs inside it, the run is not stalled (45 min of outage past a 30 min stall bound), no agent is counted; the window restarts at the lift', async () => {
  const { r, ev, world } = await go('ci-missing-outage', { stallMs: 30 * MIN });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual(r.result.report.merged, ['A']);
  const p = ev.filter((e) => e.kind === 'pause' && e.by === 'external');
  const l = ev.filter((e) => e.kind === 'lift' && e.by === 'external');
  assert.equal(p.length, 1, 'the outage is marked once');
  assert.equal(l.length, 1, 'and lifted once');
  assert.equal(p[0].reason, 'forge-outage');
  assert.ok(Number(l[0].waitedMs) >= 40 * MIN && Number(l[0].waitedMs) <= 50 * MIN, `the pause lasted ${Number(l[0].waitedMs) / MIN} min`);
  assert.equal(cim(ev, 'detected').filter((e) => at(e) < at(l[0])).length, 0, 'no ci-missing inside the outage');
  assert.equal(world.filter((e) => e.ev === 'ci-redeliver' && e.outage === true).length, 0, 'nothing is re-delivered while Actions is down');
  const det = cim(ev, 'detected', 'A')[0];
  assert.ok(at(det) - at(l[0]) >= DEFAULT_CI_MISSING_MS, `the window restarts at the lift (${(at(det) - at(l[0])) / MIN} min after it)`);
  assert.equal(cim(ev, 'redeliver', 'A').length, 1);
  assert.equal(cim(ev, 'recovered', 'A').length, 1);
  assert.equal(ev.filter((e) => e.kind === 'order' || e.kind === 'replace' || e.kind === 'park' || e.kind === 'escalate').length, 0, 'no agent counted');
});

test('R3 control: with the rule off there is no status read, no outage mark and no re-delivery — the same run parks at the stall bound', async () => {
  const { r, ev } = await go('ci-missing-outage', { stallMs: 30 * MIN, ciMissingMs: 0 });
  assert.equal(r.result.exit, 3);
  assert.equal(ev.filter((e) => e.by === 'external').length, 0);
});

test('R3 the window restarts at the lift: a head already waiting when the outage began gets its full window AFTER it, and nothing inside it (lost webhook at 4 min, outage 6 → 51 min)', async () => {
  const { r, ev, world } = await go('ci-missing-outage-late', { stallMs: 30 * MIN });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''}`);
  const l = ev.find((e) => e.kind === 'lift' && e.by === 'external')!;
  assert.ok(l, 'lifted');
  assert.equal(cim(ev, 'detected', 'A').length, 1);
  assert.ok(at(cim(ev, 'detected', 'A')[0]) > at(l), 'detected only after the lift: the 47 min the head had waited by then did not count');
  assert.ok(at(cim(ev, 'detected', 'A')[0]) - at(l) >= DEFAULT_CI_MISSING_MS, 'a full window after it');
  assert.equal(world.filter((e) => e.ev === 'ci-redeliver' && e.outage === true).length, 0);
  assert.equal(cim(ev, 'redeliver', 'A').length, 1);
});
test('R3 a status that cannot be read is never an outage and never a lift: the pause stays open until the read works, and no clock runs meanwhile', async () => {
  const { r, ev } = await go('ci-missing-status-unreadable', { stallMs: 30 * MIN });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''}`);
  const l = ev.find((e) => e.kind === 'lift' && e.by === 'external')!;
  assert.ok(Number(l.waitedMs) >= 55 * MIN, `lifted only when the status could be read again (${Number(l.waitedMs) / MIN} min: 45 min outage + 15 min unreadable, marked at the first read ~4 min in)`);
  assert.ok(ev.some((e) => e.kind === 'error' && e.reason === 'forge-status-unreadable'), 'the unreadable status is said');
  assert.equal(cim(ev, 'detected', 'A').filter((e) => at(e) < at(l)).length, 0, 'no ci-missing while the outage is open, even unreadable');
});
test('R1 a PR whose mergeability GitHub is still computing (UNKNOWN) is not « MERGEABLE »: nothing is re-delivered on it', async () => {
  const { r, ev, world } = await go('ci-missing-mergeable-unknown', { stallMs: 40 * MIN });
  assert.equal(r.result.exit, 3);
  assert.equal(ev.filter((e) => e.kind === 'ci-missing').length, 0);
  assert.equal(world.filter((e) => e.ev === 'ci-redeliver').length, 0);
});

// ── R4 the audit ────────────────────────────────────────────────────────────────────────────────────────────────────
const auditOf = (home: string, run: string, ev: LoopEvent[]) => { const st = readLoopState(home, run)!; return summarize({ run, file: 'x', events: ev, bad: 0, tickets: Object.keys(st.tickets).map((id) => ({ id, title: null, status: st.tickets[id].status })) }); };
test('R4 `fanout audit` counts ci-missing, the re-deliveries (by how), their outcome, the unrecovered — and the external pause', async () => {
  const lost = await go('ci-missing-lost');
  const s = auditOf(lost.home, 'ci-missing-lost', lost.ev);
  assert.deepEqual(s.ciMissing, { detected: 2, redeliveries: 2, byVia: { reopen: 2 }, failed: 0, recovered: 2, recoveredBy: { redelivery: 2 }, unrecovered: 0, tickets: ['A', 'B'] });
  assert.equal(s.ciReruns, 0, 'a re-delivery is not a re-run of a red job');
  assert.match(renderSummary(s, 'T').join('\n'), /ci-missing\s+2 head\(s\) with no Actions run \(A, B\); re-deliveries 2 \(reopen 2\), refused by the forge 0; recovered 2 \(redelivery 2\), unrecovered 0/);

  const bad = await go('ci-missing-useless', { stallMs: 90 * MIN });
  assert.deepEqual(auditOf(bad.home, 'ci-missing-useless', bad.ev).ciMissing, { detected: 1, redeliveries: 2, byVia: { reopen: 2 }, failed: 0, recovered: 0, recoveredBy: {}, unrecovered: 1, tickets: ['A'] });

  const out = await go('ci-missing-outage', { stallMs: 30 * MIN });
  const o = auditOf(out.home, 'ci-missing-outage', out.ev);
  assert.equal(o.pauses.byWho.external, 1, 'the outage is counted as an external pause');
  assert.equal(o.pauses.spans.filter((p) => p.by === 'external').length, 1);
  assert.ok((o.pauses.ms.external ?? 0) >= 40 * MIN, 'its length is in the run summary');
  assert.match(renderSummary(o, 'T').join('\n'), /external[^\n]*→/);

  assert.equal(auditOf(lost.home, 'ci-missing-lost', lost.ev.filter((e) => e.kind !== 'ci-missing')).ciMissing, undefined, 'a journal without ci-missing has no such line (the other goldens do not move)');
});

// ── the live ports ─────────────────────────────────────────────────────────────────────────────────────────────────
test('live forge: `redeliver` closes then reopens the SAME pull request — no commit, no push, never a second PR — and `actionsRuns` counts the runs of the head', async () => {
  const calls: string[][] = [];
  const HEAD = 'a'.repeat(40);
  const gh = async (args: string[]) => {
    calls.push(args);
    if (args[0] === 'pr' && args[1] === 'view') return { code: 0, stdout: JSON.stringify({ state: 'OPEN', headRefOid: HEAD }), stderr: '' };
    if (args[0] === 'run' && args[1] === 'list') return { code: 0, stdout: JSON.stringify([{ databaseId: 1 }, { databaseId: 2 }]), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const f = createLiveForge({ gh, repo: 'o/r' });
  assert.equal(await f.actionsRuns!(7, HEAD.slice(0, 12)), 2);
  assert.deepEqual(calls.find((c) => c[0] === 'run' && c[1] === 'list'), ['run', 'list', '--commit', HEAD, '--json', 'databaseId', '--limit', '20', '--repo', 'o/r']); // #823: one list per head per pass shared with the CI-log read (--limit 20); actionsRuns still counts at most 5
  assert.equal(await f.actionsRuns!(7, 'b'.repeat(40)), null, 'a PR that moved off the head asked about: unknown, never « none »');
  calls.length = 0;
  assert.deepEqual(await f.redeliver!(7, HEAD), { via: 'reopen' });
  const verbs = calls.filter((c) => c[0] !== 'pr' || c[1] !== 'view').map((c) => c.slice(0, 3).join(' '));
  assert.deepEqual(verbs, ['pr close 7', 'pr reopen 7'], 'close then reopen, nothing else — no git, no pr create, no workflow run');
});
test('live forge: a reopen that fails is tried once more at once; a PR that is not open or moved off the head is not re-delivered', async () => {
  const HEAD = 'c'.repeat(40);
  let reopens = 0;
  const gh = async (args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') return { code: 0, stdout: JSON.stringify({ state: 'OPEN', headRefOid: HEAD }), stderr: '' };
    if (args[1] === 'reopen' && ++reopens === 1) return { code: 1, stdout: '', stderr: 'boom' };
    return { code: 0, stdout: '', stderr: '' };
  };
  assert.deepEqual(await createLiveForge({ gh }).redeliver!(3, HEAD), { via: 'reopen' });
  assert.equal(reopens, 2);
  await assert.rejects(() => createLiveForge({ gh }).redeliver!(3, 'd'.repeat(40)), /moved off/);
  const closed = createLiveForge({ gh: async () => ({ code: 0, stdout: JSON.stringify({ state: 'MERGED', headRefOid: HEAD }), stderr: '' }) });
  await assert.rejects(() => closed.redeliver!(3, HEAD), /nothing to re-deliver/);
});

test('githubstatus: the « Actions » component in major / partial outage is down; operational or degraded is not; anything unreadable THROWS (unknown, never an outage)', async () => {
  const reply = (components: unknown, ok = true, status = 200) => createGithubStatus(async () => ({ ok, status, json: async () => ({ components }) }));
  assert.deepEqual(await reply([{ name: 'Git Operations', status: 'operational' }, { name: 'Actions', status: 'major_outage' }])(), { down: true, detail: 'Actions: major_outage' });
  assert.equal((await reply([{ name: 'Actions', status: 'partial_outage' }])()).down, true);
  assert.equal((await reply([{ name: 'Actions', status: 'degraded_performance' }])()).down, false);
  assert.equal((await reply([{ name: 'Actions', status: 'operational' }])()).down, false);
  await assert.rejects(reply([{ name: 'Webhooks', status: 'major_outage' }])(), /no « Actions » component/);
  await assert.rejects(reply([], false, 503)(), /answered 503/);
  await assert.rejects(createGithubStatus(async () => { throw new Error('network down'); })(), /network down/);
});

test('`orchestra fanout run --ci-missing-min`: a whole number of minutes (0 = off), refused otherwise; the usage says what it does', async () => {
  const { runFanoutRun, RUN_USAGE } = await import('../cli/fanout-run.ts');
  const deps = { env: { ORCHESTRA_HOME: tmp() }, cwd: '/', runner: () => ({ code: 1, stdout: '', stderr: '' }), now: () => '2026-12-02T10:00:00.000Z', readStdin: () => '' };
  const bad = await runFanoutRun(['--ci-missing-min', 'soon', '--scenario', path.join(dir, 'ci-missing-lost.json')], deps);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /--ci-missing-min must be a whole number of minutes/);
  for (const w of ['--ci-missing-min <n>', 'closed and reopened, never an empty commit', 'CONFLICTING', 'external pause']) assert.ok(RUN_USAGE.includes(w), w);
  const home = tmp();
  const ok = await runFanoutRun(['--ci-missing-min', '3', '--scenario', path.join(dir, 'ci-missing-lost.json')], { ...deps, env: { ORCHESTRA_HOME: home, ORCHESTRA_FANOUT_DUMMY: '1' } });
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stderr, /JUDGE: clean/);
  const waited = cim(journal(home, 'ci-missing-lost'), 'detected', 'A').map((e) => Number(e.waitedMin));
  assert.ok(waited.length === 1 && waited[0] >= 3 && waited[0] < 10, `the flag's 3 minutes is the window (${waited})`);
});

test('live ports end to end: a head the fake GitHub never dispatched is re-delivered THROUGH the live forge (gh pr close + reopen), after the window, once — the fake then runs CI; a head with a run is left alone', async () => {
  const home = tmp();
  const fake = new FakeForge();
  const sha = (c: string): string => c.repeat(40);
  const forge = createLiveForge({ gh: fake.gh });
  const T0 = Date.parse('2026-01-01T00:00:00.000Z');
  let clock = T0;
  const now = (): string => new Date(clock).toISOString();
  fake.lost.add(sha('a'));
  const headA = fake.push('A', sha('a')), headB = fake.push('B', sha('b'));
  const nA = (await forge.openPr({ branch: 'A', base: 'main', title: 'A: x' })).n, nB = (await forge.openPr({ branch: 'B', base: 'main', title: 'B: x' })).n;
  updateState(stateFile(home, 'live-cim'), () => {
    let s = newState('live-cim', { target: 'main', repo: null, switches: { seatRecords: 'on', minorPolicy: 'demonstrated', verifier: 'off' }, now: now() });
    s = setPlan(s, ['A', 'B'], 'declare', now());
    for (const id of ['A', 'B']) s = applyTicketPatch(s, id, { dependsOn: [], spec: 's', branch: id }, now()); // the plan is complete before anything is nominated
    s = applyTicketPatch(s, 'A', { head: headA, pr: nA, status: 'nominated' }, now());
    return applyTicketPatch(s, 'B', { head: headB, pr: nB, status: 'nominated' }, now());
  });
  const deps = { home, run: 'live-cim', caller: 'live-cim', fleet: {}, forge, git: {}, now, sleep: async () => {}, log: () => {}, options: { ...DEFAULT_OPTIONS } } as unknown as LoopDeps;
  const seen = new Map<string, number>();
  const pass = async (k: number): Promise<void> => { await stepCiMissing(newCtx(deps, k, seen)); };
  await pass(1);
  assert.equal(fake.calls.filter((c) => c[0] === 'pr' && (c[1] === 'close' || c[1] === 'reopen')).length, 0, 'first sight: only the clock starts');
  clock += 9 * MIN; await pass(2);
  assert.equal(fake.calls.filter((c) => c[0] === 'pr' && c[1] === 'close').length, 0, 'inside the window: nothing');
  clock += 2 * MIN; await pass(3);
  const verbs = fake.calls.filter((c) => c[0] === 'pr' && (c[1] === 'close' || c[1] === 'reopen')).map((c) => c.slice(0, 3).join(' '));
  assert.deepEqual(verbs, [`pr close ${nA}`, `pr reopen ${nA}`], 'A (no run) is closed and reopened — B (a run) is not touched');
  assert.equal(fake.calls.filter((c) => c[0] === 'pr' && c[1] === 'create' && c[c.indexOf('--head') + 1] === 'A').length, 1, 'the one PR A had was opened once: never a second');
  const ev = journal(home, 'live-cim');
  assert.deepEqual(ev.filter((e) => e.kind === 'ci-missing').map((e) => `${e.ticket}:${e.reason}`), ['A:detected', 'A:redeliver']);
  assert.equal(fake.heads.get('A'), headA, 'the head is the same sha — no commit, no push');
  clock += MIN; await pass(4);
  assert.deepEqual(journal(home, 'live-cim').filter((e) => e.kind === 'ci-missing').map((e) => `${e.ticket}:${e.reason}`), ['A:detected', 'A:redeliver', 'A:recovered'], 'the fake dispatched the workflows on reopen: CI is running, the outcome is journaled');
  clock += 30 * MIN; await pass(5);
  assert.equal(fake.calls.filter((c) => c[0] === 'pr' && c[1] === 'close').length, 1, 'nothing more is ever sent once CI runs');
  assert.equal(readLoopState(home, 'live-cim')!.loop.ciMissing?.A, undefined);
});
