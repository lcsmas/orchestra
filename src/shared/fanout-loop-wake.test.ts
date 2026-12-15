// #823 — the Boucle wakes on mail and a pass costs seconds. Arms: N = the nap (fake clock, fake bus), S = the live signal (mail sequence + a member's journal records), L = the loop on the dummy fleet (virtual clock, fake bus),
// P = the pass line, G = the git port's ONE `ls-remote` + at most one fetch per CHANGED branch per pass, F = the forge's ONE read per PR per pass. Mutants: scripts/fanout-wake-mutants.mjs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NAP_BURST_MS, NAP_CHECK_MS, PassTimer, nap, type LoopSignal } from './fanout-loop-pass.ts';
import { createLoopSignal, memberRecordsIn } from './fanout-loop-signal.ts';
import { parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';
import { readLoopState } from './fanout-loop-side.ts';
import { createLiveGit } from './fanout-loop-live-git.ts';
import { createLiveForge } from './fanout-loop-live-forge.ts';
import { FakeForge } from './fanout-loop-live-fake-gh.ts';

const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-wake-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const POLL = 60_000;

/** a fake clock + a fake bus: `sleep` moves the clock; mail lands at the given clock times (ms) and the signal sees it from then on */
function world(mailAt: number[]) {
  let clock = 0;
  const sleeps: number[] = [];
  const seqNow = (): number => mailAt.filter((t) => t <= clock).length;
  let mark = 0;
  const signal: LoopSignal = { async mark() { mark = seqNow(); }, async changed() { const s = seqNow(); return s > mark ? `new mail (#${s})` : null; } };
  return { signal, sleeps, now: () => clock, sleep: async (ms: number) => { sleeps.push(ms); clock += ms; } };
}

test('N1 AC1 — with the loop sleeping, a mail starts the next pass within 5 s (fake clock, fake bus)', async () => {
  for (const at of [0, 400, 2_400, 17_300, 55_000]) {
    const w = world([at]);
    const r = await nap({ sleep: w.sleep, signal: w.signal, pollMs: POLL });
    assert.equal(r.by, 'signal', `a mail at ${at} ms ends the nap`);
    assert.ok(w.now() - at <= 5_000, `mail at ${at} ms → pass starts at ${w.now()} ms (${w.now() - at} ms later; AC: ≤ 5000)`);
    assert.ok(w.now() < POLL || at >= 55_000, 'and not at the poll deadline');
  }
});

test('N2 AC2 — with no mail the cadence is unchanged: ONE sleep(pollMs) without a signal, exactly pollMs in slices with one', async () => {
  const a = world([]);
  assert.deepEqual(await nap({ sleep: a.sleep, pollMs: POLL }), { by: 'poll' });
  assert.deepEqual(a.sleeps, [POLL], 'no signal: the old single sleep');
  const b = world([]);
  assert.deepEqual(await nap({ sleep: b.sleep, signal: b.signal, pollMs: POLL }), { by: 'poll' });
  assert.equal(b.now(), POLL, 'a signal that never fires: the pass starts exactly pollMs later');
  assert.ok(b.sleeps.every((s) => s <= NAP_CHECK_MS));
  const c = world([]);
  await nap({ sleep: c.sleep, signal: c.signal, pollMs: 2_500 });
  assert.equal(c.now(), 2_500, 'a poll shorter than a slice is not stretched');
});

test('N3 AC3 — a burst of N mails triggers ONE wake, not N (the nap returns once, after the burst settled)', async () => {
  const burst = Array.from({ length: 12 }, (_, k) => 5_000 + k * 150); // 12 mails in 1.8 s
  const w = world(burst);
  const r = await nap({ sleep: w.sleep, signal: w.signal, pollMs: POLL });
  assert.equal(r.by, 'signal');
  assert.ok(w.now() >= burst.at(-1)!, `the pass starts after the LAST mail of the burst (${w.now()} ≥ ${burst.at(-1)})`);
  assert.ok(w.now() - burst[0] <= 5_000, `and still within 5 s of the first (${w.now() - burst[0]} ms)`);
  if (r.by === 'signal') assert.match(r.token, /#12\b/, 'the token names the whole lot: the one pass reads all 12');
});

test('N4 a mail that keeps coming cannot hold the pass off for ever: the burst is capped at NAP_BURST_MS after the first sign', async () => {
  const w = world(Array.from({ length: 200 }, (_, k) => 3_000 + k * 300)); // a mail every 300 ms for a minute
  const r = await nap({ sleep: w.sleep, signal: w.signal, pollMs: POLL });
  assert.equal(r.by, 'signal');
  assert.ok(w.now() - 3_000 <= NAP_CHECK_MS + NAP_BURST_MS + NAP_CHECK_MS, `ended ${w.now() - 3_000} ms after the first mail`);
});

test('N5 a signal that cannot be read never ends the loop and never lengthens the sleep: the rest of the nap is the plain poll', async () => {
  const w = world([]);
  const broken: LoopSignal = { async mark() { /* fine */ }, async changed() { throw new Error('bus locked'); } };
  const r = await nap({ sleep: w.sleep, signal: broken, pollMs: POLL });
  assert.equal(r.by, 'broken');
  assert.equal(w.now(), POLL, 'the pass starts at pollMs, as it would have');
});

test('N6 a clock that does not move cannot make the nap spin (time is counted in the slices asked for)', async () => {
  let calls = 0;
  const r = await nap({ sleep: async () => { calls++; }, signal: { async mark() {}, async changed() { return null; } }, pollMs: POLL });
  assert.equal(r.by, 'poll');
  assert.equal(calls, POLL / NAP_CHECK_MS);
});

// ── S: the live signal ───────────────────────────────────────────────────────────────────────────────────────────────
test('S1 the live signal: mail above the mark ends the nap; mail at or below it (read by the pass) does not; the token moves with more mail', async () => {
  let top = 7;
  const dir = tmp();
  const s = createLoopSignal({ mailSeq: () => top, journalFile: path.join(dir, 'events.jsonl') });
  await s.mark();
  assert.equal(await s.changed(), null, 'what is already there is the pass\'s own');
  top = 9;
  const t1 = await s.changed();
  assert.match(t1!, /#9\b/);
  top = 12;
  assert.notEqual(await s.changed(), t1, 'more mail = another token (the burst settle)');
  await s.mark();
  assert.equal(await s.changed(), null, 'a new pass re-marks');
});

test('S1b the signal says WHEN the oldest new thing landed (the audit\'s mail → pass delay): the earlier of the bus message and the member record; none = null; a new mark forgets it', async () => {
  let top = 3;
  const dir = tmp(), journal = path.join(dir, 'events.jsonl');
  const asked: number[] = [];
  const s = createLoopSignal({ mailSeq: () => top, mailSince: (seq) => { asked.push(seq); return 5_000; }, journalFile: journal });
  await s.mark();
  assert.equal(await s.changed(), null);
  assert.equal(s.since!(), null, 'nothing new: no time');
  top = 4;
  await s.changed();
  assert.equal(s.since!(), 5_000, 'the bus message');
  assert.deepEqual(asked, [3], 'asked for the first message ABOVE the mark');
  fs.appendFileSync(journal, `${JSON.stringify({ kind: 'record', pass: null, ts: new Date(2_000).toISOString() })}\n`);
  assert.match((await s.changed())!, /mail #4 \+ 1 record of a member/);
  assert.equal(s.since!(), 2_000, 'the OLDEST of the two');
  await s.mark();
  assert.equal(await s.changed(), null);
  assert.equal(s.since!(), null, 'a new pass starts clean');
});

test('S2 a member\'s journal record wakes the loop; the loop\'s own lines (a pass number) never do; a half-written line waits', async () => {
  const dir = tmp();
  const file = path.join(dir, 'events.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ kind: 'wake', pass: 3, ts: 'x' })}\n${JSON.stringify({ kind: 'record', pass: null, step: 'cli:record', ts: 'x' })}\n`); // a member's record BEFORE the pass began is the pass's own to read
  const s = createLoopSignal({ mailSeq: () => 1, journalFile: file });
  await s.mark();
  fs.appendFileSync(file, `${JSON.stringify({ kind: 'order', pass: 4, ts: 'x' })}\n`);
  assert.equal(await s.changed(), null, 'the loop\'s own journal line is not a signal');
  fs.appendFileSync(file, '{"kind":"record","pass":null,"step":"cli:rec');
  assert.equal(await s.changed(), null, 'a line still being written is not counted yet');
  fs.appendFileSync(file, 'ord","ts":"x"}\n');
  assert.match((await s.changed())!, /1 record of a member/);
  fs.appendFileSync(file, `${JSON.stringify({ kind: 'point-open', pass: null, step: 'cli:open-point', ts: 'x' })}\n`);
  assert.match((await s.changed())!, /2 records of a member/);
  assert.equal(memberRecordsIn('{"pass":null}\n{"pass":2}\nnot json "pass":null\n'), 1);
});

// ── L: the loop itself, on the dummy fleet (virtual clock, fake bus) ───────────────────────────────────────────────────
const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fanout-loop-scenarios');
const load = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')));
const OPTS = { stallMs: 30 * 60_000, maxPasses: 1500 };
/** per mail: the virtual ms between its landing on the bus and the loop reading it */
function delays(events: Array<Record<string, unknown>>): number[] {
  const posted = new Map<number, number>();
  const out: number[] = [];
  for (const e of events) {
    if (e.ev === 'mail-posted') posted.set(e.seq as number, e.t as number);
    else if (e.ev === 'mail-read' && e.reader === 'loop' && posted.has(e.seq as number)) { out.push((e.t as number) - posted.get(e.seq as number)!); posted.delete(e.seq as number); }
  }
  return out;
}

test('L1 AC1 on the loop: every mail the dummy fleet posts is read within 5 s of landing (wake on); with it off the same run reads some of them a poll later', async () => {
  const on = await runDummyLoop({ home: tmp(), scenario: load('corrections-fix'), options: OPTS, wake: true });
  const off = await runDummyLoop({ home: tmp(), scenario: load('corrections-fix'), options: OPTS });
  const dOn = delays(on.world.events as never), dOff = delays(off.world.events as never);
  assert.ok(dOn.length >= 3 && dOff.length >= 3, `the scenario posts mail (${dOn.length} / ${dOff.length})`);
  assert.ok(Math.max(...dOn) <= 5_000, `wake on: slowest mail read ${Math.max(...dOn)} ms after it landed`);
  assert.ok(Math.max(...dOff) > 5_000, `wake off (control): the slowest waited ${Math.max(...dOff)} ms — the arm can fail`);
  assert.deepEqual(on.violations, []);
  assert.equal(on.result.exit, off.result.exit, 'the same ending');
});

test('L2 AC2 on the loop: a pass that no mail woke starts exactly pollMs after the last (every shorter gap is a logged wake); with the wake off every gap is pollMs', async () => {
  const gaps = (log: string[]): Array<{ gap: number; woke: boolean }> => {
    const out: Array<{ gap: number; woke: boolean }> = [];
    let prev: number | null = null, woke = false;
    for (const l of log) {
      const m = /^(\S+) (woken after|pass \d+ took)/.exec(l);
      if (!m) continue;
      if (m[2] === 'woken after') { woke = true; continue; }
      const t = Date.parse(m[1]);
      if (prev !== null) out.push({ gap: t - prev, woke });
      prev = t; woke = false;
    }
    return out;
  };
  const on = await runDummyLoop({ home: tmp(), scenario: load('slow-ci'), options: OPTS, wake: true });
  const off = await runDummyLoop({ home: tmp(), scenario: load('slow-ci'), options: OPTS });
  const gOn = gaps(on.log), gOff = gaps(off.log);
  assert.ok(gOn.length > 5 && gOff.length > 5);
  assert.ok(gOff.every((g) => g.gap === POLL), 'wake off: the cadence is pollMs, always');
  assert.ok(gOn.some((g) => g.gap === POLL && !g.woke), 'wake on: quiet stretches keep the pollMs cadence');
  assert.deepEqual(gOn.filter((g) => g.gap !== POLL && !g.woke), [], 'wake on: a gap shorter than pollMs is always a wake the log names');
  assert.deepEqual(on.violations, []);
  assert.equal(on.result.exit, off.result.exit);
});

test('L3 AC3 on the loop: N mails that land together are read by ONE pass (one `mail-read` batch at one instant)', async () => {
  const on = await runDummyLoop({ home: tmp(), scenario: load('rts7'), options: OPTS, wake: true });
  const reads = (on.world.events as Array<Record<string, unknown>>).filter((e) => e.ev === 'mail-read' && e.reader === 'loop');
  const byInstant = new Map<number, number>();
  for (const r of reads) byInstant.set(r.t as number, (byInstant.get(r.t as number) ?? 0) + 1);
  const posts = (on.world.events as Array<Record<string, unknown>>).filter((e) => e.ev === 'mail-posted');
  assert.ok(posts.length >= 7, `seven tickets post their nominations (${posts.length})`);
  assert.ok(byInstant.size < posts.length, `${posts.length} mails read in ${byInstant.size} passes — fewer than one pass per mail`);
  assert.deepEqual(on.violations, []);
});

test('L5 most-depended under the wake: the same four merges, in dependency order; the ready-first ticket goes first and the most-depended one follows within seconds', async () => {
  const on = await runDummyLoop({ home: tmp(), scenario: load('most-depended'), options: OPTS, wake: true });
  const merges = (on.world.events as Array<Record<string, unknown>>).filter((e) => e.ev === 'merge');
  assert.deepEqual(merges.map((m) => m.ticket).sort(), ['A', 'B', 'C', 'D']);
  const at = (t: string): number => merges.find((m) => m.ticket === t)!.t as number;
  assert.ok(at('A') < at('C') && at('C') < at('D'), 'A before C before D');
  assert.ok(Math.abs(at('A') - at('B')) <= 5_000, `A and B merge within ${Math.abs(at('A') - at('B'))} ms of each other`);
  assert.equal(on.result.exit, 0);
});

test('L6 the loop tells its ports a pass begins — git and forge, once per pass — and has the open PRs read at once (prefetch: only PRs of unfinished tickets)', async () => {
  const c = { git: 0, forge: 0, prefetch: [] as number[][], finished: [] as string[] };
  const home = tmp();
  const sc = load('most-depended'); // tickets merge one after the other: later passes must not read the merged ones
  const r = await runDummyLoop({ home, scenario: sc, options: OPTS, wrap: (d) => ({ ...d, git: { ...d.git, beginPass() { c.git++; } }, forge: { ...d.forge, beginPass() { c.forge++; }, prefetch(ns: number[]) {
    c.prefetch.push(ns);
    const st = readLoopState(home, sc.run ?? 'dummy-run');
    for (const n of ns) { const t = Object.entries(st?.tickets ?? {}).find(([, x]) => x.pr === n); if (!t || t[1].status === 'merged' || t[1].status === 'parked') c.finished.push(`#${n} ${t?.[0] ?? '?'} ${t?.[1].status ?? 'unknown'}`); }
  } } }) });
  assert.equal(c.git, r.result.passes, 'git: one beginPass per pass');
  assert.equal(c.forge, r.result.passes, 'forge: one beginPass per pass');
  assert.ok(c.prefetch.length >= r.result.passes - 1, 'every pass but the first (no state yet) names its PRs');
  assert.ok(c.prefetch.some((ns) => ns.length > 0) && c.prefetch.flat().every((n) => Number.isInteger(n) && n > 0), 'the open PRs are named');
  assert.deepEqual(c.finished, [], 'no PR of a merged / parked ticket is read');
  assert.ok(c.prefetch.flat().length > 0 && c.prefetch.every((ns) => new Set(ns).size === ns.length), 'each PR once per pass');
});

// ── P: the pass line ─────────────────────────────────────────────────────────────────────────────────────────────────
test('P1 AC4 — every pass logs `pass N took Xs — gh K calls Ys, git K calls Ys, slowest: <step> Ys`, from the loop\'s own clock', async () => {
  const seen: Array<{ pass: number; ms: number; steps: Array<{ step: string; ms: number }> }> = [];
  const r = await runDummyLoop({ home: tmp(), scenario: load('slow-ci'), options: OPTS, onPass: (p) => seen.push(p) });
  const lines = r.log.filter((l) => /\bpass \d+ took /.test(l));
  assert.equal(lines.length, r.result.passes, 'one line per pass');
  for (const l of lines) assert.match(l, /pass \d+ took \d+\.\ds — gh \d+ calls? \d+\.\ds, git \d+ calls? \d+\.\ds, slowest: [a-z]+ \d+\.\ds$|pass \d+ took \d+\.\ds — gh\/git not metered, slowest: [a-z]+ \d+\.\ds$/);
  assert.equal(seen.length, r.result.passes);
  assert.deepEqual(seen.map((p) => p.pass), lines.map((l) => Number(/pass (\d+) took/.exec(l)![1])));
  for (const p of seen) assert.deepEqual(p.steps.map((s) => s.step).slice(0, 3), ['reconcile', 'plan', 'start']);
});

test('P2 the line names the step that took longest, with its seconds', () => {
  const t = new PassTimer(1_000);
  t.step('reconcile', 2_300); t.step('ci', 14_900); t.step('deliver', 400);
  assert.equal(t.line(7, 1_000 + 18_000), 'pass 7 took 18.0s — gh/git not metered, slowest: ci 14.9s');
  assert.equal(t.line(7, 1_000 + 18_000, { gh: { n: 6, ms: 9_400 }, git: { n: 1, ms: 700 } }), 'pass 7 took 18.0s — gh 6 calls 9.4s, git 1 call 0.7s, slowest: ci 14.9s');
  assert.equal(t.line(7, 1_000 + 18_000, { gh: { n: 1, ms: 400 }, git: { n: 2, ms: 700 } }), 'pass 7 took 18.0s — gh 1 call 0.4s, git 2 calls 0.7s, slowest: ci 14.9s');
  assert.equal(new PassTimer(0).line(1, 0), 'pass 1 took 0.0s — gh/git not metered, slowest: none');
});

// ── G: the git port ──────────────────────────────────────────────────────────────────────────────────────────────────
function fakeGit(remote: Record<string, string>, tracking: Record<string, string> = {}) {
  const calls: string[][] = [];
  const track = { ...tracking };
  const git = async (args: string[]) => {
    calls.push(args);
    if (args[0] === 'ls-remote') return { code: 0, stdout: Object.entries(remote).map(([b, s]) => `${s}\trefs/heads/${b}`).join('\n') + '\n', stderr: '' };
    if (args[0] === 'fetch') { const b = /refs\/heads\/([^:]+):/.exec(args.at(-1)!)![1]; if (remote[b]) track[b] = remote[b]; return { code: 0, stdout: '', stderr: '' }; }
    if (args[0] === 'rev-parse') { const ref = args.at(-1)!.replace(/\^\{commit\}$/, ''); const m = /^refs\/remotes\/origin\/(.+)$/.exec(ref); if (m && track[m[1]]) return { code: 0, stdout: `${track[m[1]]}\n`, stderr: '' }; return { code: 1, stdout: '', stderr: '' }; }
    return { code: 1, stdout: '', stderr: '' };
  };
  return { git, calls, track };
}
const SHA = (c: string): string => c.repeat(40);

test('G1 a pass reads the remote ONCE: one ls-remote, no fetch for a branch whose tracking ref is already there, however many reads', async () => {
  const f = fakeGit({ 'impl-1': SHA('a'), 'impl-2': SHA('b') }, { 'impl-1': SHA('a'), 'impl-2': SHA('b') });
  const g = createLiveGit({ git: f.git });
  g.beginPass?.();
  for (let k = 0; k < 6; k++) { await g.head('impl-1'); await g.head('impl-2'); }
  assert.equal(f.calls.filter((c) => c[0] === 'ls-remote').length, 1);
  assert.equal(f.calls.filter((c) => c[0] === 'fetch').length, 0, 'nothing moved: nothing fetched');
});

test('G2 a branch that MOVED is fetched once per pass, not once per read; the next pass looks again', async () => {
  const remote: Record<string, string> = { 'impl-1': SHA('c') };
  const f = fakeGit(remote, { 'impl-1': SHA('a') });
  const g = createLiveGit({ git: f.git });
  g.beginPass?.();
  for (let k = 0; k < 5; k++) assert.equal(await g.head('impl-1'), SHA('c'), 'the read sees the pushed head');
  assert.equal(f.calls.filter((c) => c[0] === 'fetch').length, 1);
  remote['impl-1'] = SHA('d');
  g.beginPass?.();
  assert.equal(await g.head('impl-1'), SHA('d'), 'a new pass sees the new push');
  assert.equal(f.calls.filter((c) => c[0] === 'fetch').length, 2);
  assert.equal(f.calls.filter((c) => c[0] === 'ls-remote').length, 2);
});

test('G2b reads that overlap share ONE fetch (the loop reads a branch from several tickets\' guards at once)', async () => {
  const f = fakeGit({ 'impl-1': SHA('c') }, { 'impl-1': SHA('a') });
  const g = createLiveGit({ git: f.git });
  g.beginPass?.();
  const heads = await Promise.all([g.head('impl-1'), g.head('impl-1'), g.head('impl-1'), g.tree('impl-1')]);
  assert.deepEqual(heads.slice(0, 3), [SHA('c'), SHA('c'), SHA('c')]);
  assert.equal(f.calls.filter((c) => c[0] === 'fetch').length, 1);
  assert.equal(f.calls.filter((c) => c[0] === 'ls-remote').length, 1);
});

test('G2c a branch the remote does not have (never pushed) is not fetched', async () => {
  const f = fakeGit({ 'impl-1': SHA('a') }, { 'impl-1': SHA('a') });
  const g = createLiveGit({ git: f.git });
  g.beginPass?.();
  await g.head('only-local'); await g.head('only-local');
  assert.equal(f.calls.filter((c) => c[0] === 'fetch').length, 0);
});

test('G3 a port that never hears of a pass keeps #614\'s behaviour (a fetch per read); an unreadable ls-remote falls back to fetching', async () => {
  const f = fakeGit({ 'impl-1': SHA('a') }, { 'impl-1': SHA('a') });
  const g = createLiveGit({ git: f.git });
  await g.head('impl-1'); await g.head('impl-1');
  assert.equal(f.calls.filter((c) => c[0] === 'fetch').length, 2);
  const calls: string[][] = [];
  const g2 = createLiveGit({ git: async (a) => { calls.push(a); return a[0] === 'ls-remote' ? { code: 128, stdout: '', stderr: 'offline' } : { code: 1, stdout: '', stderr: '' }; } });
  g2.beginPass?.();
  await g2.head('impl-1');
  assert.equal(calls.filter((c) => c[0] === 'fetch').length, 1, 'ls-remote unknown = fetch, once');
});

// ── F: the forge ─────────────────────────────────────────────────────────────────────────────────────────────────────
test('F1 a pass reads a pull request ONCE: prState + checks + actionsRuns + checks again = one `gh pr view`; a new pass reads again; a write to it forgets the read', async () => {
  const gh = new FakeForge();
  const forge = createLiveForge({ gh: gh.gh, repo: 'o/r', deliver: async () => ({ ok: true }) });
  gh.push('b1', 'a'.repeat(40));
  const { n } = await forge.openPr({ branch: 'b1', base: 'main', title: 't' });
  const views = (): number => gh.calls.filter((c) => c[0] === 'pr' && c[1] === 'view').length;
  forge.beginPass?.();
  const before = views();
  await forge.prState(n); await forge.checks(n, 'a'.repeat(40)); await forge.actionsRuns?.(n, 'a'.repeat(40)); await forge.checks(n, 'a'.repeat(40)); await forge.prState(n);
  assert.equal(views() - before, 1, 'one read for five questions');
  forge.beginPass?.();
  await forge.prState(n);
  assert.equal(views() - before, 2, 'a new pass reads again');
  await forge.merge(n, 'a'.repeat(40), 'merge');
  await forge.prState(n);
  assert.equal(views() - before, 3, 'a write forgets the read');
});

test('F3 (#929) a published JUNIT report is downloaded ONCE although the run is still going: the next pass asks for the run list, its jobs and its artifact list, never for the report again — a report published later is downloaded once', async () => {
  const H = 'a'.repeat(40);
  const calls: string[] = [];
  let running = true;
  const gh = async (args: string[]) => {
    calls.push(args.slice(0, 3).join(' '));
    const out = (x: unknown) => ({ code: 0, stdout: typeof x === 'string' ? x : JSON.stringify(x), stderr: '' });
    if (args[0] === 'pr' && args[1] === 'view') return out({ state: 'OPEN', headRefOid: H, mergeable: 'MERGEABLE', statusCheckRollup: [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/o/r/actions/runs/9/job/91', startedAt: 't0', completedAt: 't1' }, { __typename: 'CheckRun', name: 'rig', status: running ? 'IN_PROGRESS' : 'COMPLETED', conclusion: running ? '' : 'SUCCESS', detailsUrl: 'https://github.com/o/r/actions/runs/9/job/92', startedAt: 't0', completedAt: running ? '0001-01-01T00:00:00Z' : 't2' }] });
    if (args[0] === 'run' && args[1] === 'list') return out([{ databaseId: 9 }]);
    if (args[0] === 'run' && args[1] === 'view') return out({ jobs: [{ databaseId: 91, name: 'unit', status: 'completed', conclusion: 'success' }, { databaseId: 92, name: 'rig', status: running ? 'in_progress' : 'completed', conclusion: running ? '' : 'success' }] });
    if (args[0] === 'api') return out({ artifacts: [{ id: 1, name: 'junit-unit', created_at: 't1' }, ...(running ? [] : [{ id: 2, name: 'junit-rig', created_at: 't2' }])] });
    return { code: 1, stdout: '', stderr: 'unsupported' };
  };
  const xml = (f: string): string => `<testsuites><testsuite name="${f}"><testcase name="t" classname="${f}" file="${f}"/></testsuite></testsuites>`;
  const forge = createLiveForge({ gh, repo: 'o/r', deliver: async () => ({ ok: true }), fetchReport: async (run, name) => { calls.push(`download ${run} ${name}`); return [xml(name === 'junit-unit' ? 'src/a.test.ts' : 'scripts/rig.mjs')]; } });
  const downloads = (): number => calls.filter((c) => c.startsWith('download')).length;
  forge.beginPass?.();
  const a = await forge.ciTestLog!(7, H, ['src/a.test.ts']);
  assert.equal(downloads(), 1, 'the published report was downloaded');
  assert.equal(a!.reports.find((r) => r.name === 'junit-unit')!.files['src/a.test.ts']?.verdict, 'PASS');
  assert.equal(a!.jobs.find((j) => j.name === 'rig')!.status, 'pending');
  forge.beginPass?.();
  const b = await forge.ciTestLog!(7, H, ['src/a.test.ts']);
  assert.equal(downloads(), 1, 'next pass, run still going: the report is NOT downloaded again');
  assert.deepEqual(b, a);
  running = false;
  forge.beginPass?.();
  const c = await forge.ciTestLog!(7, H, ['src/a.test.ts']);
  assert.equal(downloads(), 2, 'the other job published its report: IT is downloaded once, the first one still not');
  assert.equal(c!.jobs.find((j) => j.name === 'rig')!.status, 'green');
  forge.beginPass?.();
  const d = await forge.ciTestLog!(7, H, ['src/a.test.ts']);
  assert.equal(downloads(), 2);
  assert.equal(calls.filter((x) => x === 'run list --commit').length, 3, 'whole head finished and rollup unchanged: even the run list is not asked again');
  assert.deepEqual(d, c);
});

test('F4 a red job\'s failed log: read once when the run is over; while the run is going `gh` refuses, so it is asked again only when a job of the PR finishes', async () => {
  const H = 'b'.repeat(40);
  let unfinished = 2;
  const calls: string[] = [];
  const gh = async (args: string[]) => {
    const out = (x: unknown) => ({ code: 0, stdout: typeof x === 'string' ? x : JSON.stringify(x), stderr: '' });
    if (args[0] === 'pr' && args[1] === 'view') return out({ state: 'OPEN', headRefOid: H, mergeable: 'MERGEABLE', statusCheckRollup: [{ __typename: 'CheckRun', name: 'typecheck', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/5/job/51', startedAt: 't0', completedAt: 't1' }, ...Array.from({ length: unfinished }, (_, k) => ({ __typename: 'CheckRun', name: `rig${k}`, status: 'IN_PROGRESS', conclusion: '', detailsUrl: `https://github.com/o/r/actions/runs/5/job/6${k}`, startedAt: 't0', completedAt: '0001-01-01T00:00:00Z' }))] });
    if (args[0] === 'run' && args.includes('--log-failed')) { calls.push('log-failed'); return unfinished > 0 ? { code: 1, stdout: '', stderr: 'run 5 is still in progress; logs will be available when it is complete' } : out('src/x.ts(3,1): error TS2322\n'); }
    return { code: 1, stdout: '', stderr: 'unsupported' };
  };
  const forge = createLiveForge({ gh, repo: 'o/r', deliver: async () => ({ ok: true }) });
  const pass = async (): Promise<string | undefined> => { forge.beginPass?.(); return (await forge.checks(3, H)).find((c) => c.name === 'typecheck')!.logExtract; };
  assert.equal(await pass(), undefined);
  assert.equal(await pass(), undefined);
  assert.equal(await pass(), undefined);
  assert.equal(calls.length, 1, 'three passes, the run still going, nothing finished meanwhile: ONE ask');
  unfinished = 1;
  assert.equal(await pass(), undefined);
  assert.equal(calls.length, 2, 'a job of the PR finished: asked again');
  unfinished = 0;
  assert.match((await pass())!, /TS2322/);
  assert.equal(calls.length, 3);
  assert.match((await pass())!, /TS2322/);
  assert.match((await pass())!, /TS2322/);
  assert.equal(calls.length, 3, 'the run is over and the log kept: never asked again');
});

test('F2 the pass\'s pull requests are read at once (prefetch): N PRs = N reads started together, each step then finds its own', async () => {
  const gh = new FakeForge();
  const forge = createLiveForge({ gh: gh.gh, repo: 'o/r', deliver: async () => ({ ok: true }) });
  const ns: number[] = [];
  for (const b of ['b1', 'b2', 'b3']) { gh.push(b, 'a'.repeat(40)); ns.push((await forge.openPr({ branch: b, base: 'main', title: 't' })).n); }
  forge.beginPass?.();
  const before = gh.calls.length;
  forge.prefetch?.(ns);
  assert.equal(gh.calls.length - before, 3, 'three reads started synchronously');
  for (const n of ns) await forge.prState(n);
  assert.equal(gh.calls.length - before, 3, 'and no step read again');
});
