// #675 — the reviewer sees the ticket, its numbered criteria and EVERY choice of the run; a choice that narrows a criterion can be challenged. Every arm drives the production verbs
// (`choice --narrows`, `record` with `criteria` / `--on-choice`) and the renderers (review brief, implementer brief, corrections batch, CONNECT ask).
import { withActions } from '../shared/fanout-test-actions.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FanoutDeps, Runner } from './fanout-state.ts';
import { runChoice } from './fanout-choice.ts';
import { runRecord } from './fanout-record.ts';
import type { IdentityResolution } from '../shared/session-identity.ts';
import { applyTicketPatch, newState, readState, setPlan, stateFile, writeStateAtomic, type FanoutState } from '../shared/fanout-state.ts';
import { briefInputOf, renderBriefOf } from '../shared/fanout-review.ts';
import { renderReviewerBrief } from '../shared/fanout-review-brief.ts';
import { renderImplementerBrief } from '../shared/fanout-implementer-brief.ts';
import { renderBatch } from '../shared/fanout-loop-corrections.ts';
import { renderConnectAsk } from '../shared/fanout-loop.ts';
import { renderRunChoices } from '../shared/fanout-brief-common.ts';
import { criteriaLines, quotesCriterion } from '../shared/fanout-criteria.ts';
import { countsThrough } from '../shared/fanout-record.ts';
import { PRESERVED_CRITERION } from '../shared/fanout-contracts.ts';

const NOW = '2026-11-27T10:00:00.000Z';
const A = 'a'.repeat(40);
const offline: Runner = () => ({ code: 1, stdout: '', stderr: 'offline' });
const HOST: IdentityResolution = { source: 'host', runId: 'r1', generation: null };
const mkHome = (t: { after: (fn: () => void) => void }): string => {
  const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-complete-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const depsOf = (home: string, who: string, stdin = ''): FanoutDeps => ({ env: { ORCHESTRA_HOME: home, ORCHESTRA_WS_ID: who }, cwd: home, runner: offline, now: () => NOW, readStdin: () => stdin, identity: HOST });
const brief = { n: 1, kind: 'spawn' as const, head: A, base: null, hash: '1'.repeat(64), text: 'brief', reviewer: 'rev1', at: NOW };

const S1 = 'A later manual trigger gets the same effect as the carrier status.';
const S2 = 'The admin sees the line holding the new device.';
const TEXT_T1 = `Move the device to the supplier.\n\n## Scope\n${S1}\n\n## Acceptance criteria\n- [ ] ${S2}\n- [ ] The RMA is created at the supplier.\n`;

/** run r1, seatRecords=on; T1 (impl1, reviewer rev1) has the ticket text TEXT_T1 (2 numbered criteria); T2 (impl2) has a one-line text with none; T3 has no text at all. */
function seed(home: string, o: { t1Text?: string | null } = {}): void {
  let s = newState('r1', { now: NOW, switches: { seatRecords: 'on', minorPolicy: 'spec' } as never });
  s = setPlan(s, ['T1', 'T2', 'T3'], 'declare', NOW);
  s = applyTicketPatch(s, 'T2', { dependsOn: [], spec: 'spec/T2.md' }, NOW, { specText: 'Just a sentence, no criterion in it.' });
  s = applyTicketPatch(s, 'T3', { dependsOn: [] }, NOW);
  const t1Text = o.t1Text === undefined ? TEXT_T1 : o.t1Text;
  s = applyTicketPatch(s, 'T1', { dependsOn: [], status: 'nominated', branch: 't1', head: A, implementer: 'impl1', ...(t1Text !== null ? { spec: 'spec/T1.md' } : {}) }, NOW, t1Text !== null ? { specText: t1Text } : {});
  s = applyTicketPatch(s, 'T2', { implementer: 'impl2' }, NOW);
  s = applyTicketPatch(s, 'T3', { implementer: 'impl3' }, NOW);
  s = { ...s, tickets: { ...s.tickets, T1: { ...s.tickets.T1, review: { reviewer: { id: 'rev1', name: 'review-T1', at: NOW }, head: A, base: null, briefs: [brief] } } } };
  writeStateAtomic(stateFile(home, 'r1'), s);
}
const load = (home: string): FanoutState => readState(stateFile(home, 'r1'))!;
const choose = (home: string, who: string, ticket: string, q: string, taken: string, narrows?: string) =>
  runChoice([ticket, '--run', 'r1', '--question', q, '--taken', taken, ...(narrows !== undefined ? ['--narrows', narrows] : [])], depsOf(home, who));
const rec = (home: string, verdict: string, json: unknown, extra: string[] = []) =>
  runRecord(['T1', '--run', 'r1', '--head', A, '--verdict', verdict, '--json', '-', ...extra], depsOf(home, 'rev1', JSON.stringify(withActions(json))));
const MAJOR = (text: string, specSentence?: string) => ({ severity: 'MAJOR', evidence: 'argued', text, ...(specSentence !== undefined ? { specSentence } : {}) });
const reviewBrief = (home: string): string => renderBriefOf(load(home), 'T1', { kind: 'spawn', head: A, base: null }).text;

// ── 1. every choice of the run, in every brief ─────────────────────────────────────────────────────────────────
test('rule 1: the review brief, the implementer brief, the corrections batch and the CONNECT ask all list every choice of the run (every ticket\'s, with its narrows)', (t) => {
  const home = mkHome(t); seed(home);
  assert.equal(choose(home, 'impl1', 'T1', 'react to the event or the state?', 'the event', S1).code, 0);
  assert.equal(choose(home, 'impl2', 'T2', 'does the mark emit an event?', 'no, state only').code, 0);
  const s = load(home);
  const want = [/1\. \[T1\b[^\]]*\] react to the event or the state\? → TAKEN: the event\n   Choice 1 narrows: « A later manual trigger gets the same effect as the carrier status\. »/, /2\. \[T2\] does the mark emit an event\? → TAKEN: no, state only\n   Choice 2 narrows: none declared/];
  for (const w of want) {
    assert.match(reviewBrief(home), w, 'review brief');
    assert.match(renderImplementerBrief({ state: s, ticket: 'T3' }), w, 'implementer brief (T3 owns none of them)');
    assert.match(renderBatch(s, 'T1', { r: { n: 1, reviewer: 'rev1', head: A, tree: null, verdict: 'changes-requested', findings: [], closed: [], at: NOW }, fix: [] }, 1, false), w, 'corrections batch');
    assert.match(renderConnectAsk({ ticket: 'T1', upstream: 'T2', branch: 't2', head: A, choices: renderRunChoices(s) }), w, 'CONNECT ask');
  }
  assert.match(reviewBrief(home), /## Choices of the run/);
});

test('rule 1 default path: no choice ⇒ no section, byte-identical — every renderer prints exactly what it printed before', (t) => {
  const home = mkHome(t); seed(home, { t1Text: null });
  const s = load(home);
  assert.equal(renderRunChoices(s), '');
  assert.doesNotMatch(reviewBrief(home), /Choices of the run|Acceptance criteria|"criteria"/);
  assert.doesNotMatch(renderImplementerBrief({ state: s, ticket: 'T1' }), /Choices of the run/);
  const i = briefInputOf(s, 'T1', { kind: 'spawn', head: A, base: null });
  const { choicesText: _c, criteria: _k, ...bare } = i;
  assert.equal(renderReviewerBrief(i), renderReviewerBrief(bare), 'an empty choicesText / criteria prints nothing');
  assert.equal(renderConnectAsk({ ticket: 'T1', upstream: 'T2', branch: 't2', head: A }), renderConnectAsk({ ticket: 'T1', upstream: 'T2', branch: 't2', head: A, choices: '' }));
  assert.doesNotMatch(renderConnectAsk({ ticket: 'T1', upstream: 'T2', branch: 't2', head: A }), /Choices of the run/);
});

// ── 2. the ticket text and its numbered criteria ───────────────────────────────────────────────────────────────
test('criteriaLines: checkbox items anywhere + list items under an acceptance-criteria heading, in reading order; nothing else', () => {
  assert.deepEqual(criteriaLines(TEXT_T1), [S2, 'The RMA is created at the supplier.']);
  assert.deepEqual(criteriaLines('- [x] done one\r\n* [ ] second one\n1. [ ] third one'), ['done one', 'second one', 'third one']);
  assert.deepEqual(criteriaLines('## Acceptance criteria\n- one\n- two\n## Notes\n- not a criterion'), ['one', 'two']);
  assert.deepEqual(criteriaLines('Just prose.\n- a plain bullet\n'), []);
  assert.deepEqual(criteriaLines(null), []);
  assert.equal(quotesCriterion(S2, [S2]), true);
  assert.equal(quotesCriterion(S1, [S2]), false);
});

test('rule 2: the review brief renders `## Ticket text` then the numbered `## Acceptance criteria`, and names `criteria` in the record command', (t) => {
  const home = mkHome(t); seed(home);
  const b = reviewBrief(home);
  const iT = b.indexOf('## Ticket text'), iC = b.indexOf('## Acceptance criteria');
  assert.ok(iT >= 0 && iC > iT, 'ticket text, then the criteria');
  assert.match(b, new RegExp(`## Acceptance criteria\\n1\\. ${S2.replace(/\./g, '\\.')}\\n2\\. The RMA is created at the supplier\\.`));
  assert.match(b, /"criteria":\{"1":"met\|unmet",…\}/);
});

test('rule 2: approve is refused without an answer for EVERY numbered criterion ([criteria-missing]); all met ⇒ recorded and stored; the default (no criteria in the text) needs none', (t) => {
  const home = mkHome(t); seed(home);
  const none = rec(home, 'approve', { findings: {} });
  assert.equal(none.code, 2); assert.match(none.stderr, /^\[criteria-missing\] approve without an answer for criterion 1, 2 of 2/);
  const partial = rec(home, 'approve', { criteria: { '1': 'met' } });
  assert.equal(partial.code, 2); assert.match(partial.stderr, /^\[criteria-missing\].*criterion 2 of 2/);
  const unk = rec(home, 'approve', { criteria: { '1': 'met', '2': 'met', '3': 'met' } });
  assert.equal(unk.code, 2); assert.match(unk.stderr, /^\[criteria-unknown\].*names 3/);
  const bad = rec(home, 'approve', { criteria: { '1': 'maybe' } });
  assert.equal(bad.code, 2); assert.match(bad.stderr, /^\[record-json\]/);
  assert.equal(load(home).tickets.T1.reviews, undefined, 'nothing was recorded by a refusal');
  const ok = rec(home, 'approve', { criteria: { '1': 'met', '2': 'met' } });
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(load(home).tickets.T1.reviews![0].criteria, { '1': 'met', '2': 'met' });
  // default path: a ticket whose text has no numbered criterion approves with no `criteria`
  const home2 = mkHome(t); seed(home2, { t1Text: 'No criterion line here, only prose that is long enough.' });
  assert.equal(rec(home2, 'approve', { findings: {} }).code, 0);
  const home3 = mkHome(t); seed(home3, { t1Text: null });
  assert.equal(rec(home3, 'approve', { findings: {} }).code, 0, 'no ticket text at all: nothing to answer');
});

test('rule 2: an `unmet` criterion is a BLOCKING finding — approve is refused, changes-requested records it open', (t) => {
  const home = mkHome(t); seed(home);
  const ap = rec(home, 'approve', { criteria: { '1': 'met', '2': 'unmet' } });
  assert.equal(ap.code, 2); assert.match(ap.stderr, /^\[approve-open-finding\].*criterion-2 BLOCKING/);
  const cr = rec(home, 'changes-requested', { criteria: { '1': 'met', '2': 'unmet' } });
  assert.equal(cr.code, 0, cr.stderr);
  const t1 = load(home).tickets.T1;
  assert.equal(t1.findings['criterion-2'].severity, 'BLOCKING');
  assert.match(t1.findings['criterion-2'].text!, /criterion 2 is unmet on this head: The RMA is created at the supplier\./);
  assert.deepEqual(countsThrough(t1, 1).open, ['criterion-2']);
  const home2 = mkHome(t); seed(home2);
  const clash = rec(home2, 'changes-requested', { criteria: { '2': 'unmet' }, findings: { 'criterion-2': MAJOR('mine') } });
  assert.equal(clash.code, 2); assert.match(clash.stderr, /^\[criteria-finding-clash\]/);
});

// ── 3. a choice declares what it narrows ───────────────────────────────────────────────────────────────────────
test('rule 3: --narrows is stored verbatim, checked against the ticket text ([choice-narrows-not-in-text] / [choice-narrows-no-text]), and rendered "Choice n narrows: « … »"', (t) => {
  const home = mkHome(t); seed(home);
  const miss = choose(home, 'impl1', 'T1', 'q', 'a', 'A sentence that the ticket does not contain at all.');
  assert.equal(miss.code, 2); assert.match(miss.stderr, /^\[choice-narrows-not-in-text\]/);
  const noText = choose(home, 'impl3', 'T3', 'q', 'a', 'Anything long enough to be quoted here.');
  assert.equal(noText.code, 2); assert.match(noText.stderr, /^\[choice-narrows-no-text\]/);
  const folded = choose(home, 'impl1', 'T1', 'q', 'a', S1.toLowerCase());
  assert.equal(folded.code, 2, 'no case-fold: the sentence is literal'); assert.match(folded.stderr, /^\[choice-narrows-not-in-text\]/);
  const short = choose(home, 'impl1', 'T1', 'q', 'a', 'Scope'); // in the text, but under 15 characters: no sentence
  assert.equal(short.code, 1, short.stderr);
  assert.equal(load(home).choices, undefined, 'a refusal records nothing');
  assert.equal(choose(home, 'impl1', 'T1', 'react to the event or the state?', 'the event', S1).code, 0);
  assert.equal(load(home).choices![0].narrows, S1);
  assert.match(reviewBrief(home), /Choice 1 narrows: « A later manual trigger gets the same effect as the carrier status\. »/);
  assert.equal(choose(home, 'impl1', 'T1', 'another', 'taken').code, 0);
  assert.equal(load(home).choices![1].narrows, undefined);
  assert.match(reviewBrief(home), /Choice 2 narrows: none declared/);
});

test('rule 3: --on-choice no longer exempts a finding whose accepted specSentence IS the sentence the choice narrows — it keeps its severity, and a note says so', (t) => {
  const home = mkHome(t); seed(home);
  assert.equal(choose(home, 'impl1', 'T1', 'react to the event or the state?', 'the event', S1).code, 0);
  const ap = rec(home, 'approve', { criteria: { '1': 'met', '2': 'met' }, choices: { '1': 'F1' }, findings: { F1: MAJOR('the manual trigger gets no effect', S1) } }, ['--on-choice', 'F1=1']);
  assert.equal(ap.code, 2, 'the finding is not exempt: approve is refused'); assert.match(ap.stderr, /^\[approve-open-finding\].*F1 MAJOR/);
  const cr = rec(home, 'changes-requested', { findings: { F1: MAJOR('the manual trigger gets no effect', S1) } }, ['--on-choice', 'F1=1']);
  assert.equal(cr.code, 0, cr.stderr);
  assert.match(cr.stderr, /--on-choice F1=1 NOT applied \(#675\): its specSentence is the sentence choice 1 narrows — F1 keeps its severity \(MAJOR\)/);
  const t1 = load(home).tickets.T1;
  assert.equal(t1.findings.F1.onChoice, undefined);
  assert.deepEqual(countsThrough(t1, 1).open, ['F1'], 'F1 is open and blocks');
});

test('rule 3 controls: a finding about the choice that quotes ANOTHER sentence, or none, is still exempt (#641 unchanged)', (t) => {
  const home = mkHome(t); seed(home);
  assert.equal(choose(home, 'impl1', 'T1', 'react to the event or the state?', 'the event', S1).code, 0);
  const ok = rec(home, 'approve', { criteria: { '1': 'met', '2': 'met' }, choices: { '1': 'met' }, findings: { F1: MAJOR('a product choice we would not have made', S2), F2: MAJOR('no quote at all') } }, ['--on-choice', 'F1=1,F2=1']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.doesNotMatch(ok.stderr, /NOT applied/);
  assert.equal(load(home).tickets.T1.findings.F1.onChoice, 1);
  assert.equal(load(home).tickets.T1.findings.F2.onChoice, 1);
});

test('rule 3: a choice that declared NO narrows — a finding that quotes an acceptance criterion line keeps its severity; one that quotes another line of the text, or nothing, stays exempt', (t) => {
  const home = mkHome(t); seed(home);
  assert.equal(choose(home, 'impl1', 'T1', 'the new device: created or must exist?', 'must already exist').code, 0);
  const cr = rec(home, 'changes-requested', { findings: { F1: MAJOR('the line never holds the new device', S2) } }, ['--on-choice', 'F1=1']);
  assert.equal(cr.code, 0, cr.stderr);
  assert.match(cr.stderr, /NOT applied \(#675\): choice 1 declared nothing it narrows and the finding quotes an acceptance criterion/);
  assert.equal(load(home).tickets.T1.findings.F1.onChoice, undefined);
  const home2 = mkHome(t); seed(home2);
  assert.equal(choose(home2, 'impl1', 'T1', 'q', 'a').code, 0);
  const ok = rec(home2, 'approve', { criteria: { '1': 'met', '2': 'met' }, findings: { F1: MAJOR('about the scope sentence, not a criterion', S1), F2: MAJOR('no quote') } }, ['--on-choice', 'F1=1,F2=1']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(load(home2).tickets.T1.findings.F1.onChoice, 1, 'a Scope sentence is not a criterion line');
});

// ── #708 rank 4 — a choice that narrows its ticket is an ANNOTATION: shown, answered, never blocking ──────────────
const recRaw = (home: string, verdict: string, json: unknown, extra: string[] = []) =>
  runRecord(['T1', '--run', 'r1', '--head', A, '--verdict', verdict, '--json', '-', ...extra], depsOf(home, 'rev1', JSON.stringify(json)));
const CRIT = { criteria: { '1': 'met', '2': 'met' } };
test('rank 4: `fanout choice --narrows` opens NO open point (the ticket is not held); the review brief lists the narrowing choice and the verdict it wants', async (t) => {
  const home = mkHome(t); seed(home);
  assert.equal(choose(home, 'impl1', 'T1', 'react to the event or the state?', 'the event', S1).code, 0);
  assert.equal(load(home).openPoints, undefined, 'no point: the annotation orders nothing and blocks nothing');
  const { openPointRefusal } = await import('../shared/fanout-open-point.ts');
  assert.equal(openPointRefusal(load(home), 'T1'), null, 'the ticket is free to merge');
  assert.equal(load(home).choices![0].narrows, S1);
  assert.match(reviewBrief(home), /## Choices of this ticket that narrow its text\n- choice 1 took « the event » and narrows « A later manual trigger[^\n]*\n[\s\S]*"choices":\{"1":"met\|<finding id>"\}/, 'the review brief lists the narrowing choice and the verdict it wants');
  assert.doesNotMatch(reviewBrief(home), /Open points about this ticket|settles the choice's open point/, 'and no point to settle');
});
test('rank 4 must-FAIL: an approve with no verdict for a narrowing choice is refused [choices-missing], nothing written — like a missing criterion; a changes-requested needs none', (t) => {
  const home = mkHome(t); seed(home);
  assert.equal(choose(home, 'impl1', 'T1', 'q', 'the event', S1).code, 0);
  const before = fs.readFileSync(stateFile(home, 'r1'), 'utf8');
  const none = recRaw(home, 'approve', { ...CRIT, findings: {} });
  assert.equal(none.code, 2); assert.match(none.stderr, /^\[choices-missing\] approve without a verdict for choice 1 of T1, which narrows its ticket: add "choices":\{"1":"met\|<finding id>"\}/);
  assert.equal(fs.readFileSync(stateFile(home, 'r1'), 'utf8'), before);
  const unk = recRaw(home, 'approve', { ...CRIT, choices: { '1': 'met', '2': 'met' } });
  assert.equal(unk.code, 2); assert.match(unk.stderr, /^\[choices-unknown\].*names 2/);
  const nofind = recRaw(home, 'approve', { ...CRIT, choices: { '1': 'F9' } });
  assert.equal(nofind.code, 2); assert.match(nofind.stderr, /^\[choices-finding-unknown\].*F9 is not a finding of this record/);
  const bad = recRaw(home, 'approve', { ...CRIT, choices: { '1': 'two words' } });
  assert.equal(bad.code, 2); assert.match(bad.stderr, /^\[record-json\]/);
  const cr = recRaw(home, 'changes-requested', { findings: { F1: { severity: 'MAJOR', evidence: 'argued', text: 'src/a.ts:9 the manual trigger has no effect', action: 'fix' } } });
  assert.equal(cr.code, 0, cr.stderr);
});
test('rank 4: an approve answering the choice `met` records it and merges free; a finding id on an approve is the finding\'s own severity (a MINOR later does not hold) — no point either way', (t) => {
  const home = mkHome(t); seed(home);
  assert.equal(choose(home, 'impl1', 'T1', 'q', 'the event', S1).code, 0);
  const kept = recRaw(home, 'approve', { ...CRIT, choices: { '1': 'F1' }, findings: { F1: { severity: 'MINOR', evidence: 'argued', text: 'the manual trigger gets no effect', action: 'later' } } });
  assert.equal(kept.code, 0, kept.stderr);
  assert.equal(load(home).openPoints, undefined);
  assert.deepEqual(load(home).tickets.T1.reviews![0].choices, { '1': 'F1' });
  const home2 = mkHome(t); seed(home2);
  assert.equal(choose(home2, 'impl1', 'T1', 'q', 'the event', S1).code, 0);
  const ok = recRaw(home2, 'approve', { ...CRIT, choices: { '1': 'met' } });
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(load(home2).tickets.T1.reviews![0].choices, { '1': 'met' });
  assert.equal(load(home2).openPoints, undefined);
  const home3 = mkHome(t); seed(home3);
  assert.equal(choose(home3, 'impl1', 'T1', 'q', 'the event', S1).code, 0);
  const blocked = recRaw(home3, 'approve', { ...CRIT, choices: { '1': 'F1' }, findings: { F1: { severity: 'MAJOR', evidence: 'measured', text: 'src/a.ts:3 the manual trigger gets no effect', action: 'fix' } } });
  assert.equal(blocked.code, 2); assert.match(blocked.stderr, /^\[approve-open-finding\]/, 'a finding that says the choice cuts the sentence blocks by its own severity');
});

// ── Rule 3 — a finding says fix or later ─────────────────────────────────────────────────────────────────────────
test('Rule 3 must-FAIL: a finding with no `action` (or a bad one) is refused [finding-action] naming it; nothing written; "action":"fix|later" is in the review brief and the role file', (t) => {
  const home = mkHome(t); seed(home);
  const before = fs.readFileSync(stateFile(home, 'r1'), 'utf8');
  const r = recRaw(home, 'changes-requested', { findings: { F1: { severity: 'MAJOR', evidence: 'argued', text: 'a real problem', action: 'fix' }, F2: { severity: 'MINOR', evidence: 'argued', text: 'a nit' } } });
  assert.equal(r.code, 2); assert.match(r.stderr, /^\[finding-action\] finding F2: no "action"/);
  for (const bad of ['now', 'Fix', 3, null]) { const q = recRaw(home, 'changes-requested', { findings: { F1: { severity: 'MAJOR', evidence: 'argued', text: 'a real problem', action: bad } } }); assert.equal(q.code, 2); assert.match(q.stderr, /^\[finding-action\] finding F1/); }
  assert.equal(fs.readFileSync(stateFile(home, 'r1'), 'utf8'), before);
  assert.match(reviewBrief(home), /"text":"<the finding>","action":"fix\|later"/);
  assert.match(reviewBrief(home), /a finding with no action is refused/);
});
test('Rule 3: a MINOR with action "fix" holds the approve and justifies changes-requested (it goes back to its implementer, minorPolicy or not); "later" does neither', async (t) => {
  const home = mkHome(t); seed(home);
  const fixMinor = { findings: { F1: { severity: 'MINOR', evidence: 'argued', text: 'src/job/digest.ts:51 the watermark skips a late commit', action: 'fix' } } };
  const ap = recRaw(home, 'approve', { ...CRIT, ...fixMinor });
  assert.equal(ap.code, 2); assert.match(ap.stderr, /^\[approve-open-finding\].*F1 MINOR/);
  const cr = recRaw(home, 'changes-requested', fixMinor);
  assert.equal(cr.code, 0, cr.stderr);
  const st = load(home);
  assert.equal(st.tickets.T1.findings.F1.action, 'fix');
  const { mustFixOf } = await import('../shared/fanout-loop-corrections.ts');
  assert.deepEqual(mustFixOf(st, 'T1', { n: 1 }), { fix: ['F1'], noted: [] }, 'the corrections path sends it to the implementer');
  const { mergeBlockRefusal } = await import('../shared/fanout-state.ts');
  assert.match(mergeBlockRefusal(st, 'T1')!.detail, /1 finding\(s\) carry action "fix" and are neither settled nor decided: F1 \(MINOR/);
  const home2 = mkHome(t); seed(home2);
  const later = { findings: { F1: { severity: 'MINOR', evidence: 'argued', text: 'the watermark skips a late commit', action: 'later' } } };
  assert.equal(recRaw(home2, 'changes-requested', later).code, 2, 'a "later" MINOR is no reason to send the ticket back');
  assert.equal(recRaw(home2, 'approve', { ...CRIT, ...later }).code, 0);
});

// ── #708 rank 5 — a `fix` needs ground: `measured`, or a cited file:line; else it is recorded `later` and the output says so ──
test('rank 5: `unfoundedFixes` — an argued `fix` with no file:line is unfounded; measured, a cited file:line, `later` and a process finding are not', async () => {
  const { unfoundedFixes } = await import('../shared/fanout-record.ts');
  const f = (o: Record<string, unknown>) => ({ severity: 'MINOR', evidence: 'argued', text: 'the mark reads the whole history', action: 'fix', ...o });
  assert.deepEqual(unfoundedFixes({ A: f({}), B: f({ evidence: 'measured' }), C: f({ text: 'src/a/b.ts:42 reads the whole history' }), D: f({ action: 'later' }), E: f({ kind: 'process' }), G: f({ text: 'see readAftershipTracking.ts:61-63' }), H: f({ text: 'the 12:30 job runs twice' }), I: f({ text: 'not verified against the docs, version 2:1' }) }), ['A', 'H', 'I'], 'a clock time or a ratio is no file:line');
});
test('rank 5: an argued `fix` with no file:line is recorded as a MINOR `later` at ANY severity — exit 0, a note names it, it holds nothing (no round, no refused approve); measured or cited stays what it was', async (t) => {
  const home = mkHome(t); seed(home);
  const body = { findings: { F1: { severity: 'BLOCKING', evidence: 'argued', text: 'the mark reads the whole history (not verified: the docs gave 403)', action: 'fix', specSentence: S1 }, F2: { severity: 'MINOR', evidence: 'measured', text: 'the mark reads the whole history', action: 'fix', report: { input: 'a stale fault then a refusal', happens: 'the mark is set', where: 'src/x.ts:61', proof: 'ran it' } }, F3: { severity: 'MAJOR', evidence: 'argued', text: 'src/x.ts:61 reads every checkpoint', action: 'fix' } } };
  const r = recRaw(home, 'changes-requested', body);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /note: F1 \(BLOCKING\) is recorded as a MINOR "later", not "fix" \(#708\)/);
  assert.doesNotMatch(r.stderr, /note: F[23] /);
  const st = load(home);
  const f1 = st.tickets.T1.findings.F1;
  assert.deepEqual([f1.severity, f1.action, f1.specSentence], ['MINOR', 'later', undefined]);
  assert.match(f1.text!, /^\[argued BLOCKING, no file:line: recorded as a MINOR "later", it holds nothing\] the mark reads the whole history/, 'the original severity stays in the text');
  assert.deepEqual([st.tickets.T1.findings.F2.action, st.tickets.T1.findings.F3.severity, st.tickets.T1.findings.F3.action], ['fix', 'MAJOR', 'fix']);
  const { mustFixOf } = await import('../shared/fanout-loop-corrections.ts');
  assert.deepEqual(mustFixOf(st, 'T1', { n: 1 }).fix.sort(), ['F2', 'F3'], 'F1 is not sent back');
  const home2 = mkHome(t); seed(home2);
  const only = recRaw(home2, 'changes-requested', { findings: { F1: body.findings.F1 } });
  assert.equal(only.code, 2); assert.match(only.stderr, /^\[changes-no-finding\].*F1 was argued with no file:line, so recorded as a MINOR "later" that holds nothing/, 'nothing held: no round, and the refusal says why');
  const home3 = mkHome(t); seed(home3);
  const ap = recRaw(home3, 'approve', { ...CRIT, findings: { F1: body.findings.F1 } });
  assert.equal(ap.code, 0, ap.stderr); assert.match(ap.stderr, /F1 \(BLOCKING\) is recorded as a MINOR "later"/);
  const home4 = mkHome(t); seed(home4);
  assert.equal(recRaw(home4, 'approve', { ...CRIT, findings: { F3: body.findings.F3 } }).code, 2, 'a BLOCKING/MAJOR that cites file:line still holds the approve');
  const home5 = mkHome(t); seed(home5);
  assert.equal(recRaw(home5, 'approve', { ...CRIT, findings: { F1: { ...body.findings.F1, evidence: 'measured', report: { input: 'x y z', happens: 'x y z', where: 'src/x.ts:61', proof: 'ran it' } } } }).code, 2, 'a measured BLOCKING still holds the approve');
});

// ── #708 R-A — the owner's "as today" criteria reach the consumer's review ───────────────────────────────────────
const OWNER_TEXT = 'Move the device to the supplier RMA.\n\n## Acceptance criteria\n- [ ] A parcel in the state has its device in rma.\n- [ ] A MON, BEA or ENV parcel is not touched, as today.\n- [ ] A non-B2B order stays unchanged.\n- [ ] The admin page shows the RMA.\n';
/** T2 owns contract c1 and T1 (the ticket with a reviewer) consumes it. `trigger`/`scope` land in the contract as the plan would write them. */
function seedContract(home: string, o: { read?: string[]; scope?: string; ownerText?: string } = {}): void {
  let s = load(home);
  s = applyTicketPatch(s, 'T2', { spec: 'spec/T2.md' }, NOW, { specText: o.ownerText ?? OWNER_TEXT });
  writeStateAtomic(stateFile(home, 'r1'), { ...s, contracts: [{ id: 'c1', owner: 'T2', must: 'a parcel in the state has its device in rma', consumers: ['T1'], trigger: { kind: 'state', name: 'parcels.state = returned_to_sender', ...(o.read ? { read: o.read } : {}) }, ...(o.scope ? { scope: o.scope } : {}) }] });
}
const CK = { criteria: { '1': 'met', '2': 'met' }, contracts: { c1: 'met' }, contractEvidence: { c1: 'src/h.ts:20' } };
test('R-A: the consumer\'s review brief lists the OWNER\'s preserved-behaviour criteria (as today / unchanged / still), with their key and the verdict wanted; the owner\'s own brief, and a run with no contract, list none', (t) => {
  const home = mkHome(t); seed(home); seedContract(home);
  const b = reviewBrief(home);
  assert.match(b, /## Owner criteria this ticket must not break[^\n]*\n- T2#2\. A MON, BEA or ENV parcel is not touched, as today\.\n- T2#3\. A non-B2B order stays unchanged\.\n/);
  assert.doesNotMatch(b, /T2#1\.|T2#4\./, 'only the criteria that state preserved behaviour');
  assert.match(b, /"ownerCriteria":\{"T2#2":"met\|unmet","T2#3":"met\|unmet"\}[^\n]*integrated one/);
  assert.match(b, /,"ownerCriteria":\{"<owner>#<n>":"met\|unmet",…\}/, 'and the record json line');
  assert.match(renderImplementerBrief({ state: load(home), ticket: 'T1' }), /## Behaviour an owner ticket keeps[^\n]*\n- T2#2\. A MON, BEA or ENV parcel is not touched, as today\.\n- T2#3\./);
  assert.doesNotMatch(renderImplementerBrief({ state: load(home), ticket: 'T2' }), /Behaviour an owner ticket keeps/);
  const own = renderBriefOf(load(home), 'T2', { kind: 'spawn', head: A, base: null }).text;
  assert.doesNotMatch(own, /Owner criteria/, 'the OWNER answers its own criteria as criteria');
  const home2 = mkHome(t); seed(home2);
  assert.doesNotMatch(reviewBrief(home2), /Owner criteria/);
  const P = PRESERVED_CRITERION;
  for (const yes of ['Stays as it does today', 'A MON parcel is unchanged', 'the line is still empty', "L'ENV n'est pas touché", "comme aujourd'hui", 'AS TODAY']) assert.ok(P.test(yes), yes);
  for (const no of ['Installs the package', 'a stillborn parcel', 'The admin sees the line', 'changed by the admin']) assert.ok(!P.test(no), no);
});
test('R-A must-FAIL: a consumer\'s approve with no answer for an owner criterion is refused [owner-criteria-missing] naming it; an unknown key is refused; `unmet` is a BLOCKING finding; all `met` is recorded', (t) => {
  const home = mkHome(t); seed(home); seedContract(home);
  const before = fs.readFileSync(stateFile(home, 'r1'), 'utf8');
  const none = recRaw(home, 'approve', { ...CK });
  assert.equal(none.code, 2); assert.match(none.stderr, /^\[owner-criteria-missing\] approve without an answer for owner criterion T2#2, T2#3:.*"ownerCriteria":\{"T2#2":"met\|unmet","T2#3":"met\|unmet"\}/);
  assert.equal(fs.readFileSync(stateFile(home, 'r1'), 'utf8'), before, 'nothing written');
  const half = recRaw(home, 'approve', { ...CK, ownerCriteria: { 'T2#2': 'met' } });
  assert.equal(half.code, 2); assert.match(half.stderr, /^\[owner-criteria-missing\].*T2#3/);
  const unk = recRaw(home, 'approve', { ...CK, ownerCriteria: { 'T2#2': 'met', 'T2#3': 'met', 'T2#1': 'met' } });
  assert.equal(unk.code, 2); assert.match(unk.stderr, /^\[owner-criteria-unknown\].*T2#1/);
  const um = recRaw(home, 'approve', { ...CK, ownerCriteria: { 'T2#2': 'unmet', 'T2#3': 'met' } });
  assert.equal(um.code, 2); assert.match(um.stderr, /^\[approve-open-finding\].*kept-T2#2 BLOCKING/, 'unmet = a BLOCKING finding: no approve');
  const cr = recRaw(home, 'changes-requested', { ...CK, ownerCriteria: { 'T2#2': 'unmet', 'T2#3': 'met' } });
  assert.equal(cr.code, 0, cr.stderr);
  const st = load(home);
  assert.deepEqual([st.tickets.T1.findings['kept-T2#2'].severity, st.tickets.T1.findings['kept-T2#2'].action], ['BLOCKING', 'fix']);
  assert.match(st.tickets.T1.findings['kept-T2#2'].text!, /T2's criterion 2 \(behaviour it keeps\) is unmet on this head, the integrated one: A MON, BEA or ENV parcel is not touched, as today\./);
  const home2 = mkHome(t); seed(home2); seedContract(home2);
  const ok = recRaw(home2, 'approve', { ...CK, ownerCriteria: { 'T2#2': 'met', 'T2#3': 'met' } });
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(load(home2).tickets.T1.reviews![0].ownerCriteria, { 'T2#2': 'met', 'T2#3': 'met' });
  const home3 = mkHome(t); seed(home3); seedContract(home3, { ownerText: 'Move the device.\n\n## Acceptance criteria\n- [ ] The RMA is created.\n' });
  assert.equal(recRaw(home3, 'approve', { ...CK }).code, 0, 'an owner with no preserved-behaviour criterion asks nothing more');
});

// ── #708 R-B — a contract that names what the consumer must READ ────────────────────────────────────────────────
const HANDLER = ['import { OnIntegrationEvent } from "x";', '', '@Injectable()', 'export class MoveDevice {', '  @OnIntegrationEvent(ParcelReturnedToSender)', '  async handle(e) {', '    // the event also fires for a parcel with no state', '    await this.move(e.parcelId);', '  }', '', '  async other(parcel) {', '    if (parcel.state !== ParcelState.ReturnedToSender) return;', '    await this.draft(parcel);', '  }', '}'].join('\n');
const runnerFor = (files: Record<string, string>): Runner => (_c, args) => (args[0] === 'show' ? (files[args[1].split(':')[1]] !== undefined ? { code: 0, stdout: files[args[1].split(':')[1]], stderr: '' } : { code: 128, stdout: '', stderr: 'fatal: path does not exist' }) : { code: 1, stdout: '', stderr: 'offline' });
const recRead = (home: string, evidence: string, files: Record<string, string> = { 'src/h.ts': HANDLER }) => runRecord(['T1', '--run', 'r1', '--head', A, '--verdict', 'approve', '--json', '-'], { ...depsOf(home, 'rev1', JSON.stringify({ ...CRIT, contracts: { c1: 'met' }, contractEvidence: { c1: evidence }, ownerCriteria: { 'T2#2': 'met', 'T2#3': 'met' } })), runner: runnerFor(files) });
test('R-B: a consumer\'s `met` whose cited line (±3, `git show <head>:<file>`) does not match `trigger.read` is refused [contracts-evidence-read]; a line that reads it is accepted; no `read` = accepted as before', (t) => {
  const READ = ['ParcelState.ReturnedToSender'];
  const home = mkHome(t); seed(home); seedContract(home, { read: READ });
  const before = fs.readFileSync(stateFile(home, 'r1'), 'utf8');
  const ev = recRead(home, 'src/h.ts:5 the handler subscribes');
  assert.equal(ev.code, 2); assert.match(ev.stderr, /^\[contracts-evidence-read\] contract c1:.*\(trigger\.read "?ParcelState\.ReturnedToSender"?\): src\/h\.ts:5 \(±3 lines\) holds none of "ParcelState\.ReturnedToSender"/);
  assert.equal(fs.readFileSync(stateFile(home, 'r1'), 'utf8'), before, 'nothing written');
  assert.equal(recRead(home, 'src/h.ts:12 the guard').code, 0, 'line 12 reads the state');
  const home2 = mkHome(t); seed(home2); seedContract(home2, { read: READ });
  assert.equal(recRead(home2, 'src/h.ts:9').code, 0, '±3 lines: line 9 is within 3 of line 12');
  const home3 = mkHome(t); seed(home3); seedContract(home3, { read: READ });
  assert.match(recRead(home3, 'src/h.ts:8').stderr, /^\[contracts-evidence-read\]/, '4 lines away is out');
  assert.match(recRead(home3, 'the handler').stderr, /^\[contracts-evidence-read\].*cite the line as <file:line>/);
  assert.match(recRead(home3, 'src/gone.ts:3').stderr, /^\[contracts-evidence-read\].*src\/gone\.ts could not be read on the head/);
  const home4 = mkHome(t); seed(home4); seedContract(home4);
  assert.equal(recRead(home4, 'src/h.ts:5 the handler subscribes').code, 0, 'no trigger.read: the evidence is accepted as it was');
});
test('R-B: `scope` and `trigger.read` (literal symbols) are stored, shown in every brief of the contract (owner, consumer, reviewer); a regexp STRING is refused', (t) => {
  const home = mkHome(t); seed(home); seedContract(home, { read: ['ParcelState.ReturnedToSender', 'returned_to_sender'], scope: 'stock/supplier parcels of a B2B order, not MON/BEA/ENV' });
  const b = reviewBrief(home);
  assert.match(b, /- c1: T2 MUST — .*\(consumers: T1\) — scope: stock\/supplier parcels of a B2B order, not MON\/BEA\/ENV — trigger: state parcels\.state = returned_to_sender \(a consumer's code must read it: ParcelState\.ReturnedToSender \| returned_to_sender\)/);
  assert.match(b, /the cited line ±3 must hold one of those symbols or the record is refused/);
  assert.match(renderImplementerBrief({ state: load(home), ticket: 'T1' }), /scope: stock\/supplier parcels/);
  assert.match(renderImplementerBrief({ state: load(home), ticket: 'T2' }), /scope: stock\/supplier parcels/);
  const s = load(home);
  assert.throws(() => writeAndRead(home, { ...s, contracts: [{ ...s.contracts![0], trigger: { kind: 'state', name: 'x', read: '(' as unknown as string[] } }] }), /trigger/);
  assert.throws(() => writeAndRead(home, { ...s, contracts: [{ ...s.contracts![0], trigger: { kind: 'state', name: 'x', read: ['a b'] } }] }), /read\[0\] must be ONE literal symbol/);
});
function writeAndRead(home: string, s: FanoutState): FanoutState { writeStateAtomic(stateFile(home, 'r1'), s); return load(home); }
