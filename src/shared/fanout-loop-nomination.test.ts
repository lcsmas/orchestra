// #1004 — run cf7c4ac5 (#905): a memory-warning `status` under the implementer's identity was read as a nomination, the loop read the branch head LOCALLY (an unpushed merge of origin/master), `gh pr create` failed every pass, the ladder parked the
// ticket 20 min later and the run exited 3 while the implementer still worked. Rules (each has a mutant, scripts/fanout-nomination-mutants.mjs): R1 only a nomination (the verb's record, or a mail that names one) makes a head readable —
// a status / memory warning is a sign of life; R2 the head is read from the REMOTE: a branch not pushed there is never nominated; R3 a head whose own patch over the target is empty (only the target merged in) is an EMPTY head (#744), not a nomination;
// R4 a non-transient `gh pr create` refusal goes back to the implementer as ONE order (never a silent wait that parks), a transient one is retried; R5 the ladder reads that turn as the implementer's; R6 the live git port answers R2 / R3 from real git.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { readLoopState, updateLoopState } from './fanout-loop-side.ts';
import { DEFAULT_OPTIONS, LoopKilled, newCtx, runLoop, turnClassify } from './fanout-loop.ts';
import { stepEmptyHeads } from './fanout-loop-empty.ts';
import { buildDummy } from './fanout-loop-dummy.ts';
import { withLoop } from './fanout-loop-side.ts';
import { applyPlan } from './fanout-plan.ts';
import { applyTicketPatch, newState } from './fanout-state.ts';
import { isHeadSignal, isTransientOpenFailure, renderOpenRefusedOrder } from './fanout-loop-nomination.ts';
import { createLiveGit } from './fanout-loop-live-git.ts';

const here = path.dirname(new URL(import.meta.url).pathname);
const load = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(here, 'fanout-loop-scenarios', `${name}.json`), 'utf8')));
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-nomination-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const OPTS = { stallMs: 4 * 3_600_000, maxPasses: 600 };
const go = async (name: string, options: Record<string, unknown> = {}) => { const home = tmp(); const sc = load(name); const r = await runDummyLoop({ home, scenario: sc, options: { ...OPTS, ...options } }); return { r, home, ev: readEvents(eventsFile(home, sc.run!)).events as LoopEvent[], world: r.world.events }; };
const at = (e: LoopEvent): number => Date.parse(e.ts);
const prOpens = (w: Array<{ ev: string }>): number => w.filter((e) => e.ev === 'pr-open').length;

test('R1+R2 replay (run cf7c4ac5): memory-warning statuses over a LOCAL merge of the target never nominate, never open a PR, never park — the run ends 1/1 once the implementer pushes and nominates', async () => {
  const { r, ev, world } = await go('nomination-memory-warning');
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual(r.result.report.merged, ['T1']);
  assert.deepEqual(r.result.report.parked, []);
  assert.deepEqual(r.violations, []);
  assert.equal(world.filter((e) => e.ev === 'pr-refused').length, 0, '`gh pr create` is never asked on a head that is not the implementer\'s');
  assert.ok(ev.filter((e) => e.kind === 'mail' && e.reason === 'status').length >= 2, 'the warnings were read: they are life');
  assert.equal(ev.filter((e) => e.kind === 'skip' && e.reason === 'not-pushed').length, 0, 'a warning is no signal: the loop never even reads the head for it');
  const nom = ev.filter((e) => e.kind === 'nominate' && e.ticket === 'T1');
  assert.ok(nom.length >= 1);
  const code = world.find((e) => e.ev === 'code')!;
  assert.ok(nom.every((e) => at(e) >= code.t), 'the first nomination is the one made after the push of its own code');
  assert.equal(ev.filter((e) => e.kind === 'order' && e.reason === 'pr-create-refused').length, 0);
});

test('R2 a mail that NAMES a nomination while the branch is not on the remote: nothing is nominated (`skip not-pushed`), the head read is the remote\'s, the PR opens only after the push', async () => {
  const { r, ev, world } = await go('nomination-unpushed-named');
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  const skips = ev.filter((e) => e.kind === 'skip' && e.reason === 'not-pushed' && e.ticket === 'T1');
  assert.equal(skips.length, 1, 'the unpushed branch is said ONCE, not nominated (the signal is spent)');
  const push = world.find((e) => e.ev === 'code')!;
  const open = world.find((e) => e.ev === 'pr-open')!;
  assert.ok(open.t > push.t, 'the PR opens after the code was pushed');
  assert.equal(world.filter((e) => e.ev === 'pr-refused').length, 0);
  assert.equal(ev.filter((e) => e.kind === 'nominate' && e.ticket === 'T1' && e.reason === 'nominated' && at(e) < push.t).length, 0, 'no nomination before the push');
});

test('R3 a PUSHED head that is only the target merged in (no change of its own) is an empty head: `skip empty-head`, the PUSH order, no PR on it — the real commit is then nominated', async () => {
  const { r, ev, world } = await go('nomination-merge-only');
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.ok(ev.some((e) => e.kind === 'skip' && e.reason === 'empty-head' && e.ticket === 'T1'), 'read as an empty head, not a nomination');
  assert.ok(ev.some((e) => e.kind === 'order' && e.order === 'push' && e.reason === 'empty-head' && e.ticket === 'T1'), 'the implementer is ordered to push work');
  const merge = world.find((e) => e.ev === 'push-merge')!;
  const push = world.find((e) => e.ev === 'push')!;
  assert.equal(world.filter((e) => e.ev === 'pr-open' && e.t < push.t).length, 0, 'no PR opens on the merge-only head');
  assert.ok(merge && push);
  assert.equal(prOpens(world), 1);
});

test('R4 `gh pr create` refused for a reason waiting never cures (Head ref must be a branch): ONE order goes back to the implementer, it pushes, the PR opens — never parked', async () => {
  const { r, ev, world, home } = await go('open-refused');
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual(r.result.report.parked, []);
  assert.deepEqual(r.violations, []);
  const orders = ev.filter((e) => e.kind === 'order' && e.reason === 'pr-create-refused');
  assert.equal(orders.length, 1, 'one order for the refused head');
  assert.equal(orders[0].order, 'push');
  assert.equal(orders[0].actor, 'ws-impl-T1');
  assert.ok(ev.some((e) => e.kind === 'skip' && e.reason === 'pr-create-refused'), 'the refusal is journaled');
  assert.ok(world.filter((e) => e.ev === 'pr-refused').length >= 1);
  assert.equal(ev.filter((e) => e.kind === 'replace').length, 0, 'the implementer that answered the order is not replaced');
  assert.equal(readLoopState(home, 'open-refused')!.loop.openRefused?.T1, undefined, 'the refusal is cleared once the PR opened');
});

test('R4 a TRANSIENT failure (HTTP 502) is retried next pass as before: no order, no refusal record', async () => {
  const { r, ev } = await go('open-transient');
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.equal(ev.filter((e) => (e.kind === 'order' && e.reason === 'pr-create-refused') || (e.kind === 'skip' && e.reason === 'pr-create-refused')).length, 0);
  assert.ok(ev.some((e) => e.kind === 'error' && e.reason === 'port-error-retried' && e.label === 'T1 open'), 'the guard retried it');
});

test('R1 isHeadSignal: with no head yet only a mail that names a nomination counts; once a head (or a claim, or a nomination record) is known, a report on it does', async () => {
  const { home } = await go('open-transient');
  const s = readLoopState(home, 'open-transient')!;
  const bare = { ...s, tickets: { ...s.tickets, T1: { ...s.tickets.T1, head: null } }, loop: { ...s.loop, emptyHeads: {}, nominated: {} } };
  assert.equal(isHeadSignal(bare as never, 'T1', { body: 'Plafond mémoire: 3 GB reached' }), false);
  assert.equal(isHeadSignal(bare as never, 'T1', { body: 'T1: progress — tests written' }), false);
  assert.equal(isHeadSignal(bare as never, 'T1', { body: 'T1: nominated impl-T1 at abc1234' }), true);
  assert.equal(isHeadSignal(bare as never, 'T9', { body: 'T9: nominated x' }), false, 'an unknown ticket');
  const headed = { ...bare, tickets: { ...bare.tickets, T1: { ...bare.tickets.T1, head: 'a'.repeat(40) } } };
  assert.equal(isHeadSignal(headed as never, 'T1', { body: 'T1: fixed — head abc' }), true);
  const claimed = { ...bare, loop: { ...bare.loop, emptyHeads: { T1: { head: 'a'.repeat(40), n: 1, at: s.tickets.T1.startedAt ?? '' } } } };
  assert.equal(isHeadSignal(claimed as never, 'T1', { body: 'T1: pushed — head abc' }), true);
});

test('R4 isTransientOpenFailure: network / 5xx / rate limit are transient; GitHub\'s 422 family and anything else is the implementer\'s', () => {
  for (const t of ['gh pr create failed (exit 1): HTTP 502: Bad Gateway', 'gh pr create failed (exit 1): Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: could not resolve host', 'API rate limit exceeded', 'gh: HTTP 503 Service Unavailable', 'read tcp: connection reset by peer', 'context deadline exceeded: timeout']) assert.equal(isTransientOpenFailure(t), true, t);
  for (const t of ['gh pr create failed (exit 1): GraphQL: Head ref must be a branch (createPullRequest)', 'gh pr create failed (exit 1): GraphQL: No commits between master and impl-905 (createPullRequest)', 'Validation Failed: head sha can\'t be blank', 'GraphQL: Could not resolve to a Repository']) assert.equal(isTransientOpenFailure(t), false, t);
  assert.match(renderOpenRefusedOrder({ ticket: 'T1', branch: 'impl-T1', head: 'a'.repeat(40), error: 'Head ref must be a branch' }), /^PUSH T1 aaaaaaaaaaaa\n[\s\S]*git push origin impl-T1[\s\S]*orchestra fanout nominate T1/);
});

test('R5 the ladder: a nominated ticket with a refused PR on its head is the IMPLEMENTER\'s turn (`order`), not the loop\'s (`open-pr`, which parks straight); another head\'s refusal is not this head\'s', async () => {
  const { home } = await go('open-refused');
  const run = 'open-refused';
  const base = readLoopState(home, run)!;
  const head = 'd'.repeat(40);
  const seed = (rec: { head: string; error: string; at: string } | null) => { updateLoopState(home, run, (cur) => ({ ...cur!, tickets: { ...cur!.tickets, T1: { ...cur!.tickets.T1, status: 'nominated', head, pr: null, implementer: 'ws-impl-T1' } }, loop: { ...cur!.loop, openRefused: rec ? { T1: rec } : {} } })); return readLoopState(home, run)!; };
  void base;
  assert.equal(turnClassify(seed(null), 'T1', () => true).state, 'open-pr');
  const refused = turnClassify(seed({ head, error: 'Head ref must be a branch', at: '2026-01-01T00:00:00.000Z' }), 'T1', () => true);
  assert.equal(refused.state, 'order');
  assert.match(refused.turn, /the implementer ws-impl-T1 \(push: the forge refuses a PR for this head — Head ref must be a branch\)/);
  assert.equal(turnClassify(seed({ head: 'e'.repeat(40), error: 'x', at: '2026-01-01T00:00:00.000Z' }), 'T1', () => true).state, 'open-pr');
});

// ── R6 the live git port, on real git: a bare remote, a clone ──────────────────────────────────────────────────────
const sh = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
function repo(): { clone: string; git: ReturnType<typeof createLiveGit> } {
  const root = tmp();
  const bare = path.join(root, 'origin.git'), clone = path.join(root, 'clone');
  sh(root, 'init', '--bare', '-b', 'master', bare);
  sh(root, 'clone', bare, clone);
  fs.writeFileSync(path.join(clone, 'a.txt'), 'a\n'); sh(clone, 'add', '.'); sh(clone, 'commit', '-m', 'root'); sh(clone, 'push', 'origin', 'master');
  const git = createLiveGit({ git: async (args) => { try { return { code: 0, stdout: execFileSync('git', args, { cwd: clone, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }), stderr: '' }; } catch (e) { const x = e as { status?: number; stdout?: string; stderr?: string }; return { code: x.status ?? 1, stdout: x.stdout ?? '', stderr: x.stderr ?? '' }; } } });
  return { clone, git };
}
test('R6 live git `remoteHead`: the REMOTE\'s sha — a local commit never pushed is not it, a branch the remote lacks is null', async () => {
  const { clone, git } = repo();
  sh(clone, 'checkout', '-b', 'impl-1'); fs.writeFileSync(path.join(clone, 'b.txt'), 'b\n'); sh(clone, 'add', '.'); sh(clone, 'commit', '-m', 'work');
  assert.equal(await git.remoteHead!('impl-1'), null, 'a local branch the remote has never seen');
  sh(clone, 'push', 'origin', 'impl-1');
  const pushed = sh(clone, 'rev-parse', 'HEAD');
  assert.equal(await git.remoteHead!('impl-1'), pushed);
  fs.writeFileSync(path.join(clone, 'c.txt'), 'c\n'); sh(clone, 'add', '.'); sh(clone, 'commit', '-m', 'local only');
  assert.equal(await git.head('impl-1'), sh(clone, 'rev-parse', 'HEAD'), 'the local head is ahead…');
  assert.equal(await git.remoteHead!('impl-1'), pushed, '…and the remote head is still the pushed one');
  git.beginPass?.();
  assert.equal(await git.remoteHead!('impl-1'), pushed);
});
test('R6 live git `remoteHead`: an unreadable remote THROWS (unknown is never « not pushed »)', async () => {
  const { clone, git } = repo();
  sh(clone, 'remote', 'set-url', 'origin', path.join(clone, 'nowhere.git'));
  await assert.rejects(git.remoteHead!('impl-1'), /ls-remote/);
});
test('R6 live git `ownPatchEmpty`: only the target merged into a branch with nothing of its own is empty; one commit of its own, or a merge that keeps one, is not', async () => {
  const { clone, git } = repo();
  sh(clone, 'checkout', '-b', 'impl-1');
  sh(clone, 'checkout', 'master'); fs.writeFileSync(path.join(clone, 'm.txt'), 'm\n'); sh(clone, 'add', '.'); sh(clone, 'commit', '-m', 'master moves'); sh(clone, 'push', 'origin', 'master');
  sh(clone, 'checkout', 'impl-1'); sh(clone, 'merge', '--no-ff', '-m', 'merge master', 'master');
  const mergeOnly = sh(clone, 'rev-parse', 'HEAD');
  assert.equal(await git.isMerged(mergeOnly, 'master'), false, 'a merge commit is not itself in the target (what #744 alone missed)');
  assert.equal(await git.ownPatchEmpty!(mergeOnly, 'master'), true);
  fs.writeFileSync(path.join(clone, 'own.txt'), 'own\n'); sh(clone, 'add', '.'); sh(clone, 'commit', '-m', 'own work');
  assert.equal(await git.ownPatchEmpty!(sh(clone, 'rev-parse', 'HEAD'), 'master'), false);
  assert.equal(await git.ownPatchEmpty!('f'.repeat(40), 'master'), null, 'an unreadable head is never empty');
});

test('R2+R3 an idle implementer whose head is NOT on the remote (or holds only the target) is never ordered « you pushed, nominate »: the order says pushed, the remote must agree', async () => {
  for (const name of ['nomination-order-unpushed', 'nomination-order-merge-only']) {
    const { ev } = await go(name, { stallMs: 90 * 60_000, maxPasses: 200 });
    assert.equal(ev.filter((e) => e.kind === 'order' && e.order === 'nominate').length, 0, `${name}: no NOMINATE order for a head that is not a pushed head of its own`);
  }
});

test('R4 a process death (LoopKilled) inside `openPr` is never read as a forge refusal: it propagates, the restart adopts the PR', async () => {
  const home = tmp();
  const d = buildDummy({ home, run: 'nomination-kill', scenario: load('open-transient') });
  const forge = { ...d.forge, async openPr(): Promise<{ n: number }> { throw new LoopKilled('killed in openPr'); } };
  const deps = { home, run: 'nomination-kill', caller: 'nomination-kill', fleet: d.fleet, forge, git: d.git, now: d.now, sleep: d.sleep, log: () => {}, options: { ...DEFAULT_OPTIONS, plan: d.plan, stallMs: 60 * 60_000, maxPasses: 60 } };
  await assert.rejects(runLoop(deps), /killed in openPr/);
});

test('R3 `stepEmptyHeads` keeps the empty-head record of a head that is only the target merged in (it is the SAME empty head until the implementer pushes work), and forgets it once the head has a patch of its own', async () => {
  const home = tmp();
  const run = 'nomination-empty-record';
  const d = buildDummy({ home, run, scenario: load('nomination-merge-only') });
  const now = d.now();
  const sha = 'a'.repeat(40);
  updateLoopState(home, run, () => {
    let s = applyPlan(newState(run, { target: 'main', switches: { seatRecords: 'on', minorPolicy: 'demonstrated', verifier: 'off' }, now }), d.plan, now);
    s = applyTicketPatch(s, 'T1', { branch: 'impl-T1', implementer: 'ws-impl-T1', status: 'started' }, now);
    return withLoop(s, { ...withLoop(s).loop, emptyHeads: { T1: { head: sha, n: 1, at: now } } });
  });
  const lines: string[] = [];
  const mk = (own: boolean) => newCtx({ home, run, caller: run, fleet: { ...d.fleet, live: () => true }, forge: d.forge, git: { ...d.git, head: async () => sha, remoteHead: async () => sha, isMerged: async () => false, ownPatchEmpty: async () => own }, now: d.now, sleep: d.sleep, log: (l: string) => lines.push(l), options: { ...DEFAULT_OPTIONS, plan: d.plan, stallMs: 60 * 60_000 } }, 1, new Map());
  await stepEmptyHeads(mk(true));
  assert.ok(readLoopState(home, run)!.loop.emptyHeads?.T1, 'a merge-only head is still the empty head');
  await stepEmptyHeads(mk(false));
  assert.equal(readLoopState(home, run)!.loop.emptyHeads?.T1, undefined, 'a head with a patch of its own is no empty head');
});
