// `fanout audit` (#717): the journal read back. (A) exact counts on a hand-made journal, (B) for each of the 45 dummy scenarios the audit's counts equal the dummy WORLD's own ledger and the state,
// (C) the timeline holds every event of a ticket once, (D) the --ticket filter never changes the run's counts, (E) a golden output of one scenario, (F) the JSON.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { auditJson, describe as describeEvent, renderAudit, renderTimeline, summarize, type AuditInput } from './fanout-audit.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { parseScenario, runDummyLoop } from './fanout-loop-dummy.ts';
import { readLoopState } from './fanout-loop-side.ts';

const here = path.dirname(new URL(import.meta.url).pathname);
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'fanout-audit-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

let clock = Date.parse('2026-11-29T10:00:00.000Z');
const ev = (o: Partial<LoopEvent> & { kind: LoopEvent['kind'] }, secs = 60): LoopEvent => ({ reason: 'r', pass: 1, step: 'deliver', ...o, ts: new Date((clock += secs * 1000)).toISOString() });
const input = (events: LoopEvent[], extra: Partial<AuditInput> = {}): AuditInput => ({ run: 'r1', file: '/x/events.jsonl', events, bad: 0, tickets: [{ id: 'T1', title: 'first', status: 'merged' }, { id: 'T2', title: null, status: 'parked' }], ...extra });

// ── A. exact counts on a journal written by hand ──────────────────────────────────────────────────────────────────
test('A summary: every count of the brief is exact — orders by type, wakes, replacements by role and reason, holds, deadlocks, refusals by reason, downgrades, as-today answers, points, pauses with durations, parks with who acts, human commands', () => {
  const E: LoopEvent[] = [
    ev({ kind: 'plan', reason: 'applied', pass: 1 }),
    ev({ kind: 'start', ticket: 'T1', reason: 'first-start', actor: 'w1' }), ev({ kind: 'start', ticket: 'T2', reason: 'first-start', actor: 'w2' }),
    ev({ kind: 'order', order: 'connect', ticket: 'T2', upstream: 'T1' }), ev({ kind: 'order', order: 'sync', ticket: 'T1' }), ev({ kind: 'order', order: 'sync', ticket: 'T1', n: 2 }), ev({ kind: 'order', order: 'rebase', ticket: 'T2' }),
    ev({ kind: 'wake', role: 'reviewer', ticket: 'T1' }), ev({ kind: 'wake', role: 'implementer', ticket: 'T2' }), ev({ kind: 'wake', role: 'reviewer', ticket: 'T2' }),
    ev({ kind: 'idle', ticket: 'T1', action: 'wake' }), ev({ kind: 'idle', ticket: 'T1', action: 'replace' }),
    ev({ kind: 'replace', role: 'implementer', reason: 'died', ticket: 'T1' }), ev({ kind: 'replace', role: 'implementer', reason: 'orders-without-new-head', ticket: 'T1' }), ev({ kind: 'replace', role: 'reviewer', reason: 'died', ticket: 'T2' }),
    ev({ kind: 'start', ticket: 'T1', reason: 'respawn-after-release' }),
    ev({ kind: 'hold', ticket: 'T2' }), ev({ kind: 'hold', ticket: 'T2' }), ev({ kind: 'release-hold', ticket: 'T2' }),
    ev({ kind: 'deadlock-break', point: 1 }),
    ev({ kind: 'deliver-refused', ticket: 'T1', reason: 'merge-conflict' }), ev({ kind: 'deliver-refused', ticket: 'T1', reason: 'merge-conflict', head: 'h2' }), ev({ kind: 'deliver-refused', ticket: 'T2', reason: 'upstream-changed' }),
    ev({ kind: 'deliver-refused', ticket: 'T2', reason: 'upstream-changed', repeat: 1 }), // said again: not a second refusal
    ev({ kind: 'record', ticket: 'T1', verdict: 'approve', findings: ['F1:MINOR:later', 'F2:MAJOR:fix'], downgraded: ['F1:MAJOR>MINOR'], ownerCriteria: ['T0#1=met', 'T0#2=unmet'], actor: 'rv1' }),
    ev({ kind: 'record', ticket: 'T2', verdict: 'changes-requested', findings: ['F3:BLOCKING:fix'] }),
    ev({ kind: 'choice', ticket: 'T1', reason: 'listed-from-ask' }), ev({ kind: 'choice', ticket: 'T1', reason: 'implementer-choice' }),
    ev({ kind: 'point-open', point: 1, ticket: 'T2', from: 'T1' }), ev({ kind: 'point-settle', point: 1 }), ev({ kind: 'point-decide', point: 2, rule: 'fixed-rule' }), ev({ kind: 'follow-up', point: 3 }),
    ev({ kind: 'pause', by: 'host', actor: 'host:usage_limit' }, 10), ev({ kind: 'pause', by: 'ci', check: 'build' }, 10), ev({ kind: 'lift', by: 'ci', waitedMs: 5 * 60_000 }, 5 * 60), ev({ kind: 'lift', by: 'host' }, 40 * 60 - 310), // nested: the host's pause spans the ci's
    ev({ kind: 'pause', by: 'human', actor: 'ws-0', reason: 'manual-pause', step: 'cli:state-set' }),
    ev({ kind: 'park', ticket: 'T2', reason: 'ci-same-failure-twice', cause: 'ci', actor: 'a person' }),
    ev({ kind: 'command', ticket: 'T2', actor: 'ws-0', reason: 'state-set', keys: ['branch'] }), ev({ kind: 'park', ticket: 'T2', by: 'command', cause: 'situation', reason: 'manual-park', actor: 'ws-0' }),
    ev({ kind: 'merge', ticket: 'T1', pass: 99 }), ev({ kind: 'reopen', reason: 'reopened', ticket: 'T2' }), ev({ kind: 'reopen', reason: 'refused', ticket: 'T2' }), ev({ kind: 'adopt', ticket: 'T1' }), ev({ kind: 'ci-rerun', ticket: 'T1' }), ev({ kind: 'flaky', ticket: 'T1' }),
    ev({ kind: 'stall-wait-start', wait: 'ci:T1:h' }), ev({ kind: 'stall-wait-end', wait: 'ci:T1:h' }), ev({ kind: 'skip', reason: 'wait-expired' }),
    ev({ kind: 'end', phase: 'exit', exit: 3, reason: 'stalled', pass: 40 }),
  ];
  E.push(ev({ kind: 'error', reason: 'journal-write-failed', lost: 3, total: 5 }));
  const s = summarize(input(E, { journalFailed: { count: 5, reported: 3, last: 'ENOSPC: no space left on device', at: '2026-11-29T09:00:00.000Z' } }));
  assert.deepEqual(s.journalWriteFailed, { count: 5, saidInJournal: 3, last: 'ENOSPC: no space left on device', at: '2026-11-29T09:00:00.000Z' }, 'the counter of loop.json, and what the journal itself said');
  assert.deepEqual([s.events, s.repeats, s.passes, s.exit, s.endReason], [E.length - 1, 1, 99, 3, 'stalled'], 'passes = the highest pass seen, not the last event\'s');
  assert.deepEqual(s.tickets, { total: 2, merged: 1, parked: 1, other: 0 });
  assert.deepEqual(s.orders, { total: 4, byType: { connect: 1, rebase: 1, sync: 2 } });
  assert.deepEqual(s.wakes, { total: 3, byRole: { implementer: 1, reviewer: 2 } });
  assert.deepEqual(s.idle, { total: 2, byAction: { replace: 1, wake: 1 } });
  assert.deepEqual(s.replacements, { total: 3, byRole: { implementer: 2, reviewer: 1 }, byReason: { died: 2, 'orders-without-new-head': 1 }, byRoleReason: { 'implementer:died': 1, 'implementer:orders-without-new-head': 1, 'reviewer:died': 1 } });
  assert.deepEqual(s.starts, { first: 2, respawn: 1 });
  assert.deepEqual([s.holds, s.deadlockBreaks], [{ admission: 2, released: 1 }, 1]);
  assert.deepEqual(s.refusals, { total: 3, byReason: { 'merge-conflict': 2, 'upstream-changed': 1 } });
  assert.deepEqual(s.records, { total: 2, approve: 1, changesRequested: 1, findings: { BLOCKING: 1, MAJOR: 1, MINOR: 1 }, actions: { fix: 2, later: 1 } });
  assert.deepEqual(s.downgrades, { total: 1, items: ['T1:F1:MAJOR>MINOR'] });
  assert.deepEqual(s.asToday, { answers: 2, met: 1, unmet: 1 });
  assert.deepEqual(s.choices, { total: 2, answeredByLoop: 1 });
  assert.deepEqual(s.points, { opened: 1, settled: 1, decided: 1, followUps: 1 });
  assert.deepEqual([s.pauses.total, s.pauses.byWho], [3, { ci: 1, host: 1, human: 1 }]);
  assert.deepEqual(s.pauses.ms, { ci: 5 * 60_000, host: 40 * 60_000 }, 'a pause is paired with its lift by who paused: durations are exact');
  assert.deepEqual(s.pauses.spans.map((p) => [p.by, p.ms, p.to === null]), [['ci', 5 * 60_000, false], ['host', 40 * 60_000, false], ['human', null, true]], 'a pause never lifted is said NOT LIFTED');
  assert.deepEqual(s.parks.map((p) => `${p.ticket}:${p.cause}:${p.actor}`), ['T2:ci:a person', 'T2:situation:ws-0']);
  assert.deepEqual([s.merges, s.reopens, s.adopts, s.ciReruns, s.flaky], [1, 1, 1, 1, 1], 'a refused reopen is not a reopened PR');
  assert.deepEqual(s.waits, { started: 1, ended: 1, expired: 1 });
  assert.deepEqual(s.humanCommands.map((c) => `${c.kind}:${c.what}`), ['pause:manual-pause', 'command:set branch', 'park:manual-park']);
  const text = renderAudit(input(E, { journalFailed: { count: 5, reported: 3, last: 'ENOSPC: no space left on device', at: '2026-11-29T09:00:00.000Z' } }), {});
  for (const needle of ['journal-write-failed  5 event(s) are MISSING from this journal (3 of them said in it); last: ENOSPC: no space left on device','orders        4: connect 1, rebase 1, sync 2', 'wakes         3: implementer 1, reviewer 2', 'replacements  3: by role implementer 2, reviewer 1; by reason died 2, orders-without-new-head 1', 'refusals      3: merge-conflict 2, upstream-changed 1', 'downgrades    1: T1:F1:MAJOR>MINOR', 'host (host:usage_limit): 2026-11-29T', '= 40 min', 'NOT LIFTED', 'T2 [ci] ci-same-failure-twice → a person', '3 command(s)', 'DOWNGRADED F1:MAJOR>MINOR', 'as-today T0#1=met T0#2=unmet']) assert.ok(text.includes(needle), `the summary says: ${needle}`);
});

// ── B. every dummy scenario: the audit's counts == the world's ledger and the state ───────────────────────────────
const scenarioDir = path.join(here, 'fanout-loop-scenarios');
const names = fs.readdirSync(scenarioDir).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')).sort();
async function audited(name: string) {
  const home = tmp();
  const scenario = parseScenario(JSON.parse(fs.readFileSync(path.join(scenarioDir, `${name}.json`), 'utf8')));
  const run = scenario.run ?? 'dummy-run';
  const r = await runDummyLoop({ home, scenario, options: { stallMs: 30 * 60_000, maxPasses: 1500 } });
  const w: Record<string, number> = {};
  for (const e of r.world.events) w[e.ev] = (w[e.ev] ?? 0) + 1;
  const { events, bad } = readEvents(eventsFile(home, run));
  const st = readLoopState(home, run)!;
  const tickets = Object.entries(st.tickets).map(([id, t]) => ({ id, title: typeof t.spec === 'string' ? t.spec.split('\n')[0] : null, status: t.status as string }));
  const inp: AuditInput = { run, file: eventsFile(home, run), events, bad, tickets };
  return { r, w, st, inp, s: summarize(inp), home, run, worldEvents: r.world.events as Array<Record<string, unknown>> };
}
for (const name of names) {
  test(`B ${name}: the audit's numbers are the world's (merges, orders by type, wakes, replacements, pauses, records, parks, exit, passes)`, async () => {
    const { r, w, st, s, worldEvents } = await audited(name);
    const sent = (re: RegExp): number => worldEvents.filter((x) => x.ev === 'sync-order' && re.test(String(x.text))).length;
    const unread = (re: RegExp): number => worldEvents.filter((x) => (x.ev === 'message-ignored' || x.ev === 'message-lost') && re.test(String(x.text))).length; // #731: sent, never acted on
    const again = (...o: string[]): number => o.reduce((n, k) => n + (s.reorders.byOrder[k] ?? 0), 0); // the one explicit re-order, per order it repeats
    assert.equal(s.merges, w.merge ?? 0);
    assert.equal(s.records.total, w['review-record'] ?? 0);
    assert.equal((s.orders.byType.sync ?? 0) + (s.orders.byType.rebase ?? 0) + again('sync', 'rebase'), sent(/^SYNC /));
    assert.equal((s.orders.byType.fix ?? 0) + again('fix'), sent(/^FIX /));
    assert.equal((s.orders.byType.connect ?? 0) + (s.wakes.byRole.implementer ?? 0) + again('connect'), (w['connect-ask'] ?? 0) + unread(/^CONNECT /));
    assert.equal(s.orders.byType.point ?? 0, w['point-order'] ?? 0);
    assert.equal((s.orders.byType.nominate ?? 0) + again('nominate'), (w['nominate-order'] ?? 0) + unread(/^NOMINATE /)); // #724: the loop's order to nominate (#756: one the member read and ignored is still one the loop sent)
    assert.equal(s.orders.byType.corrections ?? 0, (w['corrections-batch'] ?? 0) + unread(/^Corrections for /)); // #751: a batch the author read and did nothing about is still a batch the loop sent (and the watch sends it again)
    assert.equal(s.orders.byType.ci ?? 0, w['ci-told'] ?? 0);
    assert.equal((s.wakes.byRole.reviewer ?? 0) + (s.reorders.byRole.reviewer ?? 0) + s.stalls.rereads, w['review-reminder'] ?? 0); // #751: a re-read of an unchanged head is a message to the reviewer too
    assert.equal(s.pauses.byWho.host ?? 0, w['host-pause'] ?? 0);
    assert.equal(s.points.opened, w.point ?? 0);
    assert.equal(s.points.opened, (st.openPoints ?? []).filter((p) => !p.contract).length - s.contracts.points.mergedParties, 'the points of the state are the points of the journal (but the ones the loop opened for a merged party of an amended contract: counted apart)');
    assert.equal(s.contracts.points.opened, (st.openPoints ?? []).filter((p) => p.contract).length, 'the contract points of the state are the contract points of the journal (#733)');
    assert.equal(s.reopens, w['pr-reopen'] ?? 0);
    assert.equal(s.starts.first + s.starts.respawn + (s.replacements.byRoleReason['implementer:died'] ?? 0) + s.holds.released, w.spawn ?? 0, 'implementers started (first, respawned after a release, replaced after a death, let go by Admission)');
    assert.equal((s.replacements.byRole.implementer ?? 0) - (s.replacements.byRoleReason['implementer:died'] ?? 0), w['impl-replaced'] ?? 0, 'implementers released on purpose');
    assert.equal((s.replacements.byRoleReason['reviewer:idle-owing'] ?? 0), w['review-released'] ?? 0, 'reviewers released on purpose');
    assert.equal(s.tickets.merged, Object.values(st.tickets).filter((t) => t.status === 'merged').length, 'merged tickets: the state\'s');
    assert.equal(s.tickets.parked, Object.values(st.tickets).filter((t) => t.status === 'parked').length, 'parked tickets: the state\'s');
    assert.equal(s.merges, s.tickets.merged - s.adopts, 'a ticket is merged by the loop or adopted — never both, never neither');
    assert.equal(s.exit, r.result.exit);
    assert.equal(s.passes, r.result.passes);
    assert.equal(s.badLines, 0);
    assert.ok(s.parks.every((p) => p.actor !== null && p.actor !== ''), 'every park says who must act');
  });
}

// ── C/D. the timeline, the filter ─────────────────────────────────────────────────────────────────────────────────
test('C the timeline of a ticket holds each of its events once, in order; the "still waiting" lines come with --all', async () => {
  const { inp } = await audited('conflict-invisible-replace');
  const quiet = new Set(['skip', 'state', 'mail', 'stall-wait-start', 'stall-wait-end']);
  for (const t of inp.tickets) {
    const mine = inp.events.filter((e) => e.ticket === t.id);
    assert.equal(renderTimeline(inp.events, t.id, true).length, mine.length, `${t.id}: --all lists every event`);
    const main = renderTimeline(inp.events, t.id, false);
    assert.equal(main.length, mine.filter((e) => !quiet.has(e.kind) || (e.kind === 'skip' && e.reason === 'wait-expired')).length);
    const passes = main.map((l) => Number(l.trim().split(/\s+/)[0])).filter((n) => Number.isFinite(n));
    assert.deepEqual(passes, [...passes].sort((a, b) => a - b), `${t.id}: in pass order`);
  }
  const text = renderAudit(inp, {});
  for (const t of inp.tickets) assert.ok(text.includes(`TICKET ${t.id} — ${t.title} [${t.status}]`), `${t.id}: titled from state.json`);
  assert.match(text, /ORDER sync #1 → ws-impl-T2/);
  assert.match(text, /REPLACE implementer → ws-impl-T2 — orders-without-new-head \(ended-twice\) \(2 orders\)/);
  assert.match(text, /RECORD approve by ws-review-T1 @[0-9a-f]{12} #1/);
});

test('D --ticket T: its timeline, its own summary, and the WHOLE run\'s summary — the filter never changes the run\'s counts; an unknown ticket says what exists', async () => {
  const { inp, s } = await audited('conflict-invisible-replace');
  const one = renderAudit(inp, { ticket: 'T2' });
  assert.ok(one.includes('TICKET T2 — ') && !one.includes('TICKET T1 — '));
  assert.ok(one.includes('TICKET SUMMARY — T2 (its events only)') && one.includes('RUN SUMMARY — conflict-invisible-replace (the whole run, whatever --ticket says)'));
  assert.ok(one.includes(`merges        ${s.merges}`), 'the run summary stays the run\'s');
  const j = auditJson(inp, { ticket: 'T2' });
  assert.deepEqual(j.summary, s, 'the JSON run summary is the whole run\'s');
  assert.equal(j.ticketSummary!.orders.total, inp.events.filter((e) => e.ticket === 'T2' && e.kind === 'order' && e.repeat === undefined).length);
  assert.deepEqual(Object.keys(j.timeline), ['T2']);
  assert.match(renderAudit(inp, { ticket: 'T9' }), /no ticket T9 in this run \(tickets: T1, T2\)/);
  const seven = (await audited('rts7')).inp; // the ticket summary counts the ticket's events, the run summary the run's
  const tk = seven.events.find((e) => e.kind === 'order')!.ticket as string;
  const own = seven.events.filter((e) => e.kind === 'order' && e.ticket === tk).length, total = seven.events.filter((e) => e.kind === 'order').length;
  assert.ok(own < total, 'the scenario has orders for several tickets');
  const [mine, whole] = renderAudit(seven, { ticket: tk }).split('RUN SUMMARY');
  assert.match(mine, new RegExp(`orders        ${own}: connect ${own}`));
  assert.match(whole, new RegExp(`orders        ${total}: connect ${total}`));
});

// ── E. golden ─────────────────────────────────────────────────────────────────────────────────────────────────────
test('E golden: the audit of the `pause-order` scenario (a host pause, SYNC orders, idle rule, a replaced implementer) is byte for byte the recorded one', async () => {
  const { inp, home } = await audited('pause-order');
  const out = renderAudit(inp, {}).split(home).join('<home>');
  const golden = path.join(here, 'fanout-audit-golden', 'pause-order.txt');
  if (process.env.UPDATE_GOLDEN === '1') fs.writeFileSync(golden, out);
  assert.equal(out, fs.readFileSync(golden, 'utf8'), 'regenerate with UPDATE_GOLDEN=1 only when the layout changed ON PURPOSE');
});

// ── F. the JSON, the lines ────────────────────────────────────────────────────────────────────────────────────────
test('F --json: one document — run, summary, tickets (title, status, events), timeline per ticket — and it round-trips', async () => {
  const { inp, s } = await audited('open-point-deadlock');
  const j = JSON.parse(JSON.stringify(auditJson(inp, {})));
  assert.equal(j.run, inp.run);
  assert.deepEqual(j.summary, JSON.parse(JSON.stringify(s)));
  assert.deepEqual(j.tickets.map((t: { id: string }) => t.id), inp.tickets.map((t) => t.id));
  for (const t of j.tickets) assert.equal(j.timeline[t.id].length, t.events);
  assert.ok(j.summary.deadlockBreaks === 1 && j.summary.points.settled === 1);
});

test('F describe(): every kind of the vocabulary has a line that names what happened (no raw JSON, no empty text)', () => {
  const base = { ts: '2026-11-29T10:00:00.000Z', pass: 3, step: 'x', reason: 'because', pr: 4, head: 'abcdef123456', order: 'sync', role: 'reviewer', actor: 'ws-1', upstream: 'T0', what: 'a thing', point: 2, n: 1, findings: ['F1:MAJOR:fix'], verdict: 'approve', review: 1, blocking: 0, major: 0, minor: 0, by: 'host', check: 'build', checks: ['build'], status: 'started', wait: 'ci:T1:h', turn: 'someone', why: 'a reason', exit: 0, phase: 'exit', keys: ['branch'], error: 'boom', from: 'ws-2', about: 'T2', rule: 'fixed-rule', answers: ['T0#1=met'], boundMin: 5, waitedMin: 3, idleMin: 2, action: 'wake' } as const;
  for (const kind of ['plan', 'start', 'order', 'wake', 'replace', 'idle', 'review-brief', 'record', 'criteria', 'approval-held', 'point-open', 'point-settle', 'point-decide', 'follow-up', 'hold', 'release-hold', 'deadlock-break', 'deliver-refused', 'merge', 'adopt', 'pause', 'lift', 'park', 'unpark', 'reopen', 'pr-open', 'head', 'nominate', 'mail', 'answer', 'choice', 'ci-rerun', 'flaky', 'start-check', 'stall-wait-start', 'stall-wait-end', 'skip', 'error', 'diverge', 'state', 'end', 'command'] as const) {
    const line = describeEvent({ ...base, kind, ticket: 'T1' } as LoopEvent);
    assert.ok(line.length > 3 && !line.includes('{') && !line.includes('undefined') && !line.includes('[object'), `${kind}: ${JSON.stringify(line)}`);
  }
});
