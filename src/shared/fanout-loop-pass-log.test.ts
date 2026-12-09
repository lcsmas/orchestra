// #823 (richer log) — what every pass says: a start line with its reason, ONE state line (ticket state@head, what it waits on, who), an end line with the gh / git bill, the `sleeping until` line, the same data as a typed `pass` event,
// and the audit's pass statistics. Arms: R = the log lines on the dummy fleet (virtual clock), M = the exec meter, E = the `pass` event, A = the audit. Mutants: scripts/fanout-wake-mutants.mjs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseScenario, runDummyLoop } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents } from './fanout-loop-events.ts';
import { NAP_CHECK_MS } from './fanout-loop-pass.ts';
import { meterExec } from './fanout-loop-meter.ts';
import type { CallMeter, CallStats } from './fanout-loop-pass.ts';
import { renderAudit, renderSummary, summarize } from './fanout-audit.ts';

const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-passlog-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const POLL = 60_000;
const OPTS = { pollMs: POLL };
const load = (n: string) => parseScenario(JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fanout-loop-scenarios', `${n}.json`), 'utf8')));
const passOf = (l: string): number | null => { const m = /\bpass (\d+) (?:start|state|took)/.exec(l); return m ? Number(m[1]) : null; };
const fakeMeter = (): CallMeter & { resets: number } => {
  let n = 0;
  const m = { resets: 0, reset() { m.resets++; n = 0; }, snapshot(): CallStats { n++; return { gh: { n: 3 * n, ms: 1_200 * n }, git: { n, ms: 300 } }; } };
  return m;
};

// ── R: the log lines ─────────────────────────────────────────────────────────────────────────────────────────────────
test('R1 every pass opens with `pass N start — <reason>`: first pass / poll / the mail that woke it (`mail #N`)', async () => {
  const r = await runDummyLoop({ home: tmp(), scenario: load('corrections-fix'), options: OPTS, wake: true });
  const starts = r.log.filter((l) => /\bpass \d+ start — /.test(l));
  assert.equal(starts.length, r.result.passes, 'one start line per pass, even with nothing new');
  assert.match(starts[0]!, /pass 1 start — first pass$/);
  const why = starts.slice(1).map((l) => /start — (.+)$/.exec(l)![1]!);
  assert.ok(why.every((w) => w === 'poll' || /^mail #\d+$/.test(w) || /^\d+ records? of a member$/.test(w)), `reasons: ${[...new Set(why)].join(' | ')}`);
  assert.ok(why.some((w) => /^mail #\d+$/.test(w)), 'a pass woken by mail names the mail');
  assert.ok(why.includes('poll'), 'a quiet pass says poll');
  const off = await runDummyLoop({ home: tmp(), scenario: load('slow-ci'), options: OPTS });
  assert.ok(off.log.filter((l) => /\bpass \d+ start — /.test(l)).slice(1).every((l) => /start — poll$/.test(l)), 'no signal: always poll');
});

test('R2 before sleeping the loop says `sleeping until HH:MM:SSZ (poll) or next mail` — the time is the pass end + pollMs; no signal = no « or next mail »', async () => {
  const on = await runDummyLoop({ home: tmp(), scenario: load('slow-ci'), options: OPTS, wake: true });
  const sl = on.log.filter((l) => /sleeping until /.test(l));
  assert.ok(sl.length >= on.result.passes - 1, 'one per pass that is followed by another');
  for (const l of sl) {
    const m = /^(\S+) sleeping until (\d\d:\d\d:\d\dZ) \(poll\) or next mail$/.exec(l);
    assert.ok(m, l);
    assert.equal(new Date(Date.parse(m![1]!) + POLL).toISOString().slice(11, 19) + 'Z', m![2], 'the deadline is the poll');
  }
  const off = await runDummyLoop({ home: tmp(), scenario: load('slow-ci'), options: OPTS });
  const so = off.log.filter((l) => /sleeping until /.test(l));
  assert.ok(so.length > 3 && so.every((l) => /sleeping until \d\d:\d\d:\d\dZ \(poll\)$/.test(l)), 'wake off: just the poll');
});

test('R3 ONE state line per pass: each active ticket `T status@head8 waits <what> <who>`, the settled ones counted', async () => {
  const r = await runDummyLoop({ home: tmp(), scenario: load('most-depended'), options: OPTS, wake: true });
  const lines = r.log.filter((l) => /\bpass \d+ state — /.test(l));
  assert.equal(lines.length, r.result.passes, 'a line every pass, even when nothing changed');
  assert.deepEqual(lines.map(passOf), lines.map((_, k) => k + 1));
  const body = (l: string): string => /state — (.+)$/.exec(l)![1]!;
  assert.ok(lines.every((l) => /\S+ [a-z-]+@(none|[0-9a-f]{8}) waits [a-z-]+/.test(body(l)) || /no active ticket|merged or parked/.test(body(l))), lines.find((l) => !/waits/.test(l)) ?? 'ok');
  assert.ok(lines.some((l) => /[A-D] [a-z]+@[0-9a-f]{8} waits connect(-wait)? [A-D](?: |$)/.test(body(l))), 'a ticket held by another names the ticket it waits for');
  assert.ok(lines.some((l) => / waits implementing ws-impl-/.test(body(l))) && lines.some((l) => / waits review ws-revie/.test(body(l))), 'a ticket waiting on a member names it');
  assert.ok(lines.some((l) => /@[0-9a-f]{8} waits [a-z-]+ \S+/.test(body(l))), 'a ticket with a head shows its 8-char head and who it waits on');
  assert.match(body(lines.at(-1)!), /^\(no active ticket\) · 4 merged or parked$/, 'the end of the run counts what settled');
  assert.ok(lines.some((l) => /waits ci · [A-D] .* · [1-3] merged or parked$/.test(body(l)) || /· [1-3] merged or parked$/.test(body(l))), 'a part-settled run counts its settled tickets');
  assert.ok(lines.every((l) => l.split(' · ').length === (body(l).match(/ waits /g) ?? []).length + (/merged or parked/.test(body(l)) ? 1 : 0) || /no active/.test(l)), 'one segment per ticket');
});

test('R4 the end line carries the bill: `pass N took Xs — gh K calls Ys, git K calls Ys, slowest: <step> Ys`, from the meter the pass reset', async () => {
  const m = fakeMeter();
  const r = await runDummyLoop({ home: tmp(), scenario: load('slow-ci'), options: OPTS, calls: m });
  const ends = r.log.filter((l) => /\bpass \d+ took /.test(l));
  assert.equal(m.resets, r.result.passes, 'the meter is reset at the start of EACH pass');
  assert.equal(ends.length, r.result.passes);
  for (const l of ends) assert.match(l, /pass \d+ took \d+\.\ds — gh 3 calls 1\.2s, git 1 call 0\.3s, slowest: [a-z]+ \d+\.\ds$/);
  const bare = await runDummyLoop({ home: tmp(), scenario: load('slow-ci'), options: OPTS });
  assert.ok(bare.log.filter((l) => /\bpass \d+ took /.test(l)).every((l) => /gh\/git not metered/.test(l)), 'no meter wired: the line says so, it never invents zeros');
});

// ── M: the meter ─────────────────────────────────────────────────────────────────────────────────────────────────────
test('M1 meterExec counts and times every `gh` and `git` process (sums concurrent ones), ignores others, resets per pass', async () => {
  let clock = 0;
  const realNow = Date.now;
  Date.now = () => clock;
  try {
    const m = meterExec(async (cmd) => { clock += cmd === 'gh' ? 400 : cmd === 'git' ? 100 : 7; return { code: 0, stdout: '', stderr: '' }; });
    for (const [c, a] of [['gh', ['pr', 'view']], ['gh', ['run', 'list']], ['git', ['ls-remote']], ['node', ['-v']]] as const) await m.exec(c, [...a], {});
    const s = m.meter.snapshot();
    assert.equal(s.gh.n, 2); assert.equal(s.git.n, 1);
    assert.equal(s.gh.ms, 800, 'the times are SUMMED'); assert.equal(s.git.ms, 100, 'and `node` is nobody\'s bill');
    await assert.rejects(m.exec('git', ['fetch'], {}).then(() => { throw new Error('x'); }), /x/);
    const failing = meterExec(async () => { clock += 50; throw new Error('boom'); });
    await assert.rejects(failing.exec('gh', [], {}), /boom/);
    assert.equal(failing.meter.snapshot().gh.n, 1, 'a call that throws is still a call');
    m.meter.reset();
    assert.deepEqual(m.meter.snapshot(), { gh: { n: 0, ms: 0 }, git: { n: 0, ms: 0 } });
  } finally { Date.now = realNow; }
});

// ── E: the typed `pass` event ────────────────────────────────────────────────────────────────────────────────────────
test('E1 events.jsonl holds one typed `pass` event per pass — reason, ms, gh / git bill, slowest step, the tickets — and a mail wake carries its delay', async () => {
  const home = tmp();
  const m = fakeMeter();
  const r = await runDummyLoop({ home, scenario: load('corrections-fix'), options: OPTS, wake: true, calls: m });
  const evs = readEvents(eventsFile(home, r.world.run)).events.filter((e) => e.kind === 'pass');
  assert.equal(evs.length, r.result.passes, 'one per pass');
  assert.deepEqual(evs.map((e) => e.pass), evs.map((_, k) => k + 1));
  for (const e of evs) {
    assert.ok(['start', 'poll', 'signal'].includes(String(e.reason)), `reason ${String(e.reason)}`);
    assert.equal(typeof e.ms, 'number');
    assert.equal(e.gh, 3, 'the gh count is the meter\'s (reset each pass)');
    assert.equal(e.ghMs, 1_200); assert.equal(e.git, 1); assert.equal(e.gitMs, 300);
    assert.equal(typeof e.git, 'number'); assert.equal(typeof e.gitMs, 'number');
    assert.equal(typeof e.slowest, 'string'); assert.equal(typeof e.slowestMs, 'number');
    assert.ok(Array.isArray(e.tickets));
  }
  assert.equal(evs[0]!.reason, 'start');
  const mail = evs.filter((e) => e.reason === 'signal' && /^mail #/.test(String(e.trigger)));
  assert.ok(mail.length > 0, 'the scenario posts mail');
  assert.ok(mail.every((e) => typeof e.trigger === 'string' && /^mail #\d+$/.test(String(e.trigger)) && typeof e.delayMs === 'number' && Number(e.delayMs) >= 0 && Number(e.delayMs) <= 5_000), 'a mail wake names the mail and the delay (≤ 5 s)');
  assert.ok(mail.some((e) => Number(e.delayMs) >= NAP_CHECK_MS), `the delay is the real wait (the nap looks once a second): ${mail.map((e) => e.delayMs).join(', ')}`);
  assert.ok(evs.filter((e) => e.reason === 'poll').every((e) => e.delayMs === undefined && e.trigger === undefined), 'a poll has no delay and no trigger');
  assert.ok(evs.some((e) => (e.tickets as string[]).some((t) => / waits /.test(t))), 'the pass event carries the same per-ticket line as the log');
});

// ── A: the audit ─────────────────────────────────────────────────────────────────────────────────────────────────────
const pass = (n: number, ms: number, extra: Record<string, unknown> = {}) => ({ kind: 'pass', ts: `2026-01-01T00:${String(n).padStart(2, '0')}:00.000Z`, pass: n, step: 'finish', reason: 'poll', ms, gh: 4, ghMs: ms / 2, git: 1, gitMs: 10, slowest: 'ci', slowestMs: ms / 2, tickets: [], ...extra });
const summ = (events: unknown[]) => summarize({ run: 'r', events: events as never, bad: 0, tickets: [], journalFailed: null } as never);

test('A1 the audit prints the pass count, the median and max pass duration and the median / max mail → pass delay', () => {
  const s = summ([pass(1, 20_000, { reason: 'start' }), pass(2, 4_000, { reason: 'signal', delayMs: 1_000 }), pass(3, 3_000, { reason: 'signal', delayMs: 3_000 }), pass(4, 9_000), pass(5, 3_500, { reason: 'signal', delayMs: 2_000 })]);
  assert.deepEqual(s.passTimes, { count: 5, medianMs: 4_000, maxMs: 20_000, byReason: { poll: 1, signal: 3, start: 1 }, mailDelays: 3, medianDelayMs: 2_000, maxDelayMs: 3_000 });
  const text = renderSummary(s, 'T').join('\n');
  assert.match(text, /pass times\s+5 pass\(es\) · median 4\.0s · max 20\.0s · mail→pass delay median 2\.0s · max 3\.0s over 3 wake\(s\)/);
});

test('A2 an even count takes the middle pair; no mail wake says so; no pass event = no line (an old journal reads as before)', () => {
  const s = summ([pass(1, 2_000), pass(2, 6_000)]);
  assert.equal(s.passTimes!.medianMs, 4_000);
  assert.equal(s.passTimes!.medianDelayMs, null);
  assert.match(renderSummary(s, 'T').join('\n'), /mail→pass delay n\/a \(no mail woke a pass\)/);
  const none = summ([{ kind: 'wake', ts: '2026-01-01T00:00:00.000Z', pass: 1, step: 'x' }]);
  assert.equal(none.passTimes, undefined);
  assert.ok(!renderSummary(none, 'T').join('\n').includes('pass times'));
});

test('A3 end to end: the audit of a real dummy run counts its passes from the journal and the delay stays under 5 s', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('corrections-fix'), options: OPTS, wake: true });
  const { events, bad } = readEvents(eventsFile(home, r.world.run));
  const s = summarize({ run: r.world.run, events, bad, tickets: [], journalFailed: null } as never);
  assert.equal(s.passTimes!.count, r.result.passes);
  assert.ok(s.passTimes!.mailDelays > 0 && s.passTimes!.maxDelayMs! <= 5_000, `max delay ${s.passTimes!.maxDelayMs}`);
});

test('A4 the pass events are the summary\'s, not the timeline\'s: a run\'s audit lists no `pass` row among the run events', () => {
  const evs = [pass(1, 3_000, { reason: 'start' }), pass(2, 2_000)];
  const text = renderAudit({ run: 'r', events: evs as never, bad: 0, tickets: [], journalFailed: null } as never, {});
  assert.doesNotMatch(text, /pass took/);
  assert.match(text, /pass times\s+2 pass\(es\)/);
});
