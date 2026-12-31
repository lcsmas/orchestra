// The Boucle's event journal (fanout-loop-events.ts): (A) the line format, (B) the ENUMERATION — every site that logs a line or acts on an agent / the forge / the state carries its typed event (the pause-gates idea: a new
// site is a red test until it says what it journals), (C) every scenario of the dummy fleet produces a journal whose counts equal the dummy WORLD's own ledger of effects (an independent count), (D) no prompt, no secret.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { DUP, EVENT_KINDS, EVENT_STR_MAX, FORBIDDEN_FIELDS, appendEvent, eventsFile, head12, readEvents, sanitizeEvent, type LoopEvent } from './fanout-loop-events.ts';
import { parseScenario, runDummyLoop } from './fanout-loop-dummy.ts';
import { FIXED_ANSWER, newCtx, reportJournalGap, type LoopDeps } from './fanout-loop.ts';
import { readLoopState, updateLoopState, withLoop } from './fanout-loop-side.ts';
import { recordEvent } from './fanout-journal.ts';

const here = path.dirname(new URL(import.meta.url).pathname);
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'loop-events-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

// ── A. the line ──────────────────────────────────────────────────────────────────────────────────────────────────
const ev = (o: Partial<LoopEvent> & { kind: LoopEvent['kind'] }): LoopEvent => ({ reason: 'r', ts: '2026-11-29T00:00:00.000Z', pass: 1, step: 'deliver', ...o });

test('A1 append / read: one JSON line per event, in order; a torn last line is counted, not fatal', () => {
  const f = path.join(tmp(), 'run', 'events.jsonl');
  appendEvent(f, ev({ kind: 'merge', ticket: 'T1', pr: 3 }));
  appendEvent(f, ev({ kind: 'park', ticket: 'T2' }), true);
  fs.appendFileSync(f, '{"kind":"merge","ts":"2026'); // a kill in the middle of a write
  const r = readEvents(f);
  assert.deepEqual(r.events.map((e) => `${e.kind}:${e.ticket}`), ['merge:T1', 'park:T2']);
  assert.equal(r.bad, 1);
  assert.equal(fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.includes('"kind"')).length, 3, 'append-only: the first two lines are still there, nothing rewritten');
  assert.deepEqual(readEvents(path.join(tmp(), 'none.jsonl')), { events: [], bad: 0 });
});

test('A2 the line carries what the brief names, and the file sits next to state.json', () => {
  const home = tmp();
  assert.equal(path.basename(path.dirname(eventsFile(home, 'r1'))), 'r1');
  assert.equal(path.basename(eventsFile(home, 'r1')), 'events.jsonl');
  const l = JSON.parse(appendEvent(eventsFile(home, 'r1'), ev({ kind: 'order', order: 'sync', ticket: 'T1', head: 'a'.repeat(40), upstream: 'T0', point: 4, rule: 'x', actor: 'ws-1', verdict: 'approve' })));
  for (const k of ['ts', 'pass', 'step', 'kind', 'ticket', 'head', 'upstream', 'point', 'rule', 'actor', 'order', 'verdict', 'reason']) assert.ok(k in l, `field ${k}`);
  assert.equal(l.head, 'a'.repeat(12), 'a head is 12 chars');
  assert.equal(head12('abcdef0123456789'), 'abcdef012345');
});

test('A3 no prompt text, no secret: forbidden fields are dropped, a token-shaped string is redacted, every string is cut', () => {
  const l = JSON.parse(appendEvent(path.join(tmp(), 'e.jsonl'), ev({ kind: 'error', prompt: 'do the thing', body: 'x', text: 'y', brief: 'z', message: 'm', token: 't', secret: 's', env: 'e', key: 'k',
    error: `gh said ghp_${'A'.repeat(30)} and Bearer abcdefgh12345678 and sk-${'b'.repeat(30)}`, long: 'w'.repeat(5000) } as never)));
  for (const k of FORBIDDEN_FIELDS) assert.ok(!(k in l), `${k} must not be journaled`);
  assert.ok(!/ghp_|Bearer abc|sk-bbb/.test(JSON.stringify(l)), JSON.stringify(l));
  assert.ok(l.error.includes('[redacted]'));
  assert.ok(l.long.length <= EVENT_STR_MAX);
  assert.equal(sanitizeEvent(ev({ kind: 'skip', note: 'a\nb\u0000c' } as never)).note, 'a b c', 'control characters never break the line');
});

test('A4 record event: findings with severity/action, the rule-3 downgrade, the "as today" answers, the points addressed — never the finding text', () => {
  const head = 'a'.repeat(40);
  const next = { tickets: { T1: { findings: { F1: { severity: 'MINOR', action: 'later', text: 'PROSE-OF-THE-REVIEWER' }, F2: { severity: 'BLOCKING', action: 'fix', evidence: 'measured' } },
    reviews: [{ n: 1, reviewer: 'rev-1', head, tree: null, verdict: 'approve', findings: ['F1', 'F2'], closed: ['F0'], at: 'x', criteria: { '1': 'met' }, ownerCriteria: { 'T0#1': 'met' }, choices: { '2': 'met' } }] } } } as never;
  const input = { findings: { F1: { severity: 'MAJOR', evidence: 'argued', text: 'PROSE-OF-THE-REVIEWER with no file line', action: 'fix' }, F2: { severity: 'BLOCKING', evidence: 'measured', text: 'src/a.ts:3 breaks', action: 'fix' } }, fixed: ['F0'], addressed: [3] };
  const e = recordEvent(next, 'T1', input as never);
  assert.deepEqual(e.findings, ['F1:MINOR:later', 'F2:BLOCKING:fix']);
  assert.deepEqual(e.downgraded, ['F1:MAJOR>MINOR'], 'rule 3: a fix with no file:line and no measurement is recorded as a MINOR later — the journal says it was argued MAJOR');
  assert.deepEqual([e.ownerCriteria, e.criteria, e.choices, e.addressed, e.closed], [['T0#1=met'], ['1=met'], ['2=met'], [3], ['F0']]);
  assert.deepEqual([e.blocking, e.major, e.minor, e.verdict, e.actor, e.head], [1, 0, 1, 'approve', 'rev-1', 'a'.repeat(12)]);
  assert.ok(!JSON.stringify(e).includes('PROSE-OF-THE-REVIEWER'));
});

// ── B. the enumeration ───────────────────────────────────────────────────────────────────────────────────────────
const LOOP_SOURCES = ['fanout-loop.ts', 'fanout-loop-deferred.ts', 'fanout-loop-reread.ts', 'fanout-loop-carry.ts', 'fanout-loop-ladder.ts', 'fanout-loop-containers.ts', 'fanout-loop-ci-missing.ts', 'fanout-loop-ci-claims.ts', 'fanout-loop-ci-preread.ts', 'fanout-loop-ci.ts', 'fanout-loop-corrections.ts', 'fanout-loop-idle.ts', 'fanout-loop-deliver.ts', 'fanout-loop-pause.ts', 'fanout-loop-points.ts', 'fanout-loop-empty.ts', 'fanout-loop-contract-point.ts', 'fanout-relaunch.ts', 'fanout-journal.ts', '../cli/fanout-open-point.ts', '../cli/fanout-choice.ts', 'fanout-member.ts'];
const sourceOf = (f: string): ts.SourceFile => ts.createSourceFile(f, fs.readFileSync(path.join(here, f), 'utf8'), ts.ScriptTarget.Latest, true);
const BUILDER_KIND: Record<string, string> = { idleEvent: 'idle', ownerCriteriaEvent: 'criteria', recordEvent: 'record', criteriaMapEvent: 'criteria-map', criteriaRunEvent: 'criteria-run', settledPointEvents: 'point-settle', cascadeEvents: 'park', outcomeEvent: 'wake-outcome', owedAgent: 'wake|replace' };
const kindsOfExpr = (e: ts.Expression): string[] | null => {
  if (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) return kindsOfExpr(e.expression);
  if (ts.isIdentifier(e) && e.text === 'DUP') return ['DUP'];
  if (ts.isIdentifier(e) && e.text === 'ev') return ['FORWARD']; // a parameter that forwards the event its caller typed (the module's own `log(line, ev)` seam)
  if (ts.isIdentifier(e)) { // `for (const e of settledPointEvents(…)) journalFromVerb(…, e, …)`: the builder's kind
    for (let p: ts.Node | undefined = e.parent; p; p = p.parent) {
      if (ts.isForOfStatement(p) && ts.isVariableDeclarationList(p.initializer) && p.initializer.declarations[0].name.getText() === e.text && ts.isCallExpression(p.expression) && ts.isIdentifier(p.expression.expression) && BUILDER_KIND[p.expression.expression.text]) return [BUILDER_KIND[p.expression.expression.text]];
    }
  }
  if (ts.isCallExpression(e) && ts.isIdentifier(e.expression) && BUILDER_KIND[e.expression.text]) return [BUILDER_KIND[e.expression.text]];
  if (ts.isConditionalExpression(e)) { const a = kindsOfExpr(e.whenTrue), b = kindsOfExpr(e.whenFalse); return a && b ? [...a, ...b] : null; }
  if (ts.isObjectLiteralExpression(e)) {
    for (const p of e.properties) {
      if (ts.isPropertyAssignment(p) && p.name.getText() === 'kind') return litKinds(p.initializer);
      if (ts.isSpreadAssignment(p) && ts.isCallExpression(p.expression) && ts.isIdentifier(p.expression.expression) && BUILDER_KIND[p.expression.expression.text]) return [BUILDER_KIND[p.expression.expression.text]];
    }
  }
  return null;
};
const litKinds = (e: ts.Expression): string[] | null => (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) ? [e.text] : ts.isConditionalExpression(e) ? (() => { const a = litKinds(e.whenTrue), b = litKinds(e.whenFalse); return a && b ? [...a, ...b] : null; })() : null);

/** callee text → index of the event argument. */
const EMITTERS: Record<string, number> = { 'ctx.did': 1, 'ctx.note': 1, 'ctx.once': 1, 'ctx.say': 1, 'ctx.log': 1, 'deps.log': 1, 'note': 1, 'ctx.event': 0, 'journalFromVerb': 3, 'appendEvent': 1 };
const topFunctionOf = (n: ts.Node): string => {
  let name = '(file)';
  for (let p: ts.Node | undefined = n; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p) && p.name) name = p.name.text;
    else if (ts.isVariableDeclaration(p) && p.initializer && (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer)) && ts.isIdentifier(p.name)) name = p.name.text;
  }
  return name;
};
interface Site { file: string; fn: string; callee: string; kinds: string[]; text: string }
function emitSites(): { sites: Site[]; bad: string[]; byFn: Map<string, Set<string>> } {
  const sites: Site[] = [], bad: string[] = [];
  const byFn = new Map<string, Set<string>>();
  for (const f of LOOP_SOURCES) {
    const sf = sourceOf(f);
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const callee = n.expression.getText(sf);
        // a `deps.log` / `deps0.log` inside the journal's own plumbing (newCtx, runLoop's prefixing wrapper) is not a decision
        const plumbing = f === 'fanout-loop.ts' && ((['newCtx', 'runLoop'].includes(topFunctionOf(n)) && callee === 'deps.log') || (topFunctionOf(n) === 'newCtx' && callee === 'appendEvent')); // the journal's own writer and the log's time prefix
        if (callee === 'owedAgent') { const key = `${f}#${topFunctionOf(n)}`; byFn.set(key, new Set([...(byFn.get(key) ?? []), 'wake', 'replace', 'reorder', 'escalate', 'wake-outcome'])); sites.push({ file: f, fn: topFunctionOf(n), callee, kinds: ['wake', 'replace', 'reorder', 'escalate', 'wake-outcome'], text: '' }); } // the helper journals the wake / the replace itself
        if (callee in EMITTERS && !plumbing) {
          const at = `${f}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
          const arg = n.arguments[EMITTERS[callee]];
          const kinds = arg ? kindsOfExpr(arg) : null;
          if (!kinds) bad.push(`${at} ${callee}(…) has no typed event argument`);
          else {
            for (const k of kinds) if (k !== 'DUP' && k !== 'FORWARD' && !(EVENT_KINDS as readonly string[]).includes(k)) bad.push(`${at} unknown kind ${k}`);
            sites.push({ file: f, fn: topFunctionOf(n), callee, kinds, text: at });
            const key = `${f}#${topFunctionOf(n)}`;
            byFn.set(key, new Set([...(byFn.get(key) ?? []), ...kinds.filter((k) => k !== 'DUP' && k !== 'FORWARD')]));
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { sites, bad, byFn };
}

test('B1 every log site of the loop steps passes a typed event of a known kind (a line without one does not compile; this pins the shape and the ids)', () => {
  const { sites, bad } = emitSites();
  assert.deepEqual(bad, []);
  assert.ok(sites.length >= 120, `the enumeration must see the loop's sites (saw ${sites.length})`);
});

test('B2 the only `DUP` sites (a line whose event another call of the same pass journals) are these — a new one is a decision left out of the journal', () => {
  const { sites } = emitSites();
  const dup: Record<string, number> = {};
  for (const s of sites) if (s.kinds.includes('DUP')) dup[`${s.file}#${s.fn}`] = (dup[`${s.file}#${s.fn}`] ?? 0) + 1;
  assert.deepEqual(dup, {
    'fanout-loop.ts#stepReconcile': 3, // adopted / released / parked: runReconcile's own log calls journal adopt / unpark / park
    'fanout-loop.ts#stepCi': 5, // re-run / told / parked / flaky / PAUSED: stepCi (fanout-loop-ci.ts) journals ci-rerun / order ci / park / flaky / pause
    'fanout-loop.ts#stepPauseWatch': 2, // re-run / lifted: journaled in fanout-loop-ci.ts
    'fanout-loop.ts#stepCorrections': 5, // sent / parked / contract-point / blocked: journaled by sendBatch / runCorrections; reviewer-woken: stepReview journals the brief (the host op here is a no-op)
    'fanout-loop.ts#stepStart': 1, // the `waiting:` line: its `hold` event is `ctx.event`, one per reported episode (not deduped like the line)
  });
});

test('B3 every kind of the vocabulary is emitted somewhere, and the kinds the brief names are all there', () => {
  const { sites } = emitSites();
  const used = new Set(sites.flatMap((s) => s.kinds));
  for (const k of EVENT_KINDS) assert.ok(used.has(k), `kind ${k} is never emitted`);
  for (const k of ['plan', 'start', 'order', 'wake', 'replace', 'review-brief', 'record', 'point-open', 'point-settle', 'point-decide', 'hold', 'release-hold', 'deadlock-break', 'deliver-refused', 'merge', 'pause', 'lift', 'park', 'reopen', 'stall-wait-start', 'stall-wait-end', 'skip']) assert.ok(used.has(k), `the brief's kind ${k}`);
});

/** effect callee (suffix) → the kinds one of which the SAME top-level function must journal. */
const EFFECTS: Record<string, string[]> = {
  'fleet.wake': ['order', 'wake', 'recheck', 'containers', 'criteria-ci'], 'fleet.send': ['order', 'answer'], 'fleet.replace': ['replace'], 'fleet.replaceReviewer': ['replace'], 'fleet.spawnReviewer': ['review-brief', 'replace'], 'fleet.start': ['start', 'replace'],
  'forge.merge': ['merge'], 'forge.openPr': ['pr-open', 'start-check'], 'forge.reopen': ['reopen'], 'forge.rerun': ['ci-rerun', 'start-check', 'error'], 'forge.close': ['start-check', 'error'], 'forge.redeliver': ['ci-missing', 'ladder'],
  'parkTicket': ['park'], 'ctx.park': ['park'],
};
/** effect sites whose event is written by their CALLER / by the step that runs first — each with who journals it. */
const JOURNALED_ELSEWHERE: Record<string, string> = {
  'fanout-loop-deliver.ts#wrapFleet:fleet.wake': '#747: the wrapper IS the delivery journal — it writes the `deliver` event of every wake the steps above send (and their own order / wake events say why)',
  'fanout-loop.ts#releaseImplementer:fleet.replace': 'orderImplementer (replace orders-without-new-head) and owedAgent (replace idle-owing) journal the release',
  'fanout-loop-corrections.ts#runCorrections:fleet.spawnReviewer': 'the host op is a no-op on a head stepReview (which runs first) already briefed: the brief is journaled there',
};
test('B4 ENUMERATION of the effect sites — every order / wake / replace / start / merge / PR / re-run / park call sits in a function that journals its kind; a new site changes this table', () => {
  const { byFn } = emitSites();
  const found: Record<string, number> = {};
  const missing: string[] = [];
  for (const f of LOOP_SOURCES.filter((x) => !x.includes('journal') && !x.startsWith('../cli'))) {
    const sf = sourceOf(f);
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const callee = n.expression.getText(sf).replace(/\?\./g, '.').replace(/!$/, '');
        const eff = Object.keys(EFFECTS).find((e) => callee === e || callee.endsWith(`.${e}`));
        if (eff) {
          const fn = topFunctionOf(n);
          found[`${f}#${fn}:${eff}`] = (found[`${f}#${fn}:${eff}`] ?? 0) + 1;
          const kinds = byFn.get(`${f}#${fn}`) ?? new Set<string>();
          if (!EFFECTS[eff].some((k) => kinds.has(k)) && !JOURNALED_ELSEWHERE[`${f}#${fn}:${eff}`]) missing.push(`${f}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${callee} in ${fn} journals none of ${EFFECTS[eff].join('|')}`);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  assert.deepEqual(missing, []);
  assert.deepEqual(found, EFFECT_SITES);
});
const EFFECT_SITES: Record<string, number> = {
  'fanout-loop-deliver.ts#wrapFleet:fleet.wake': 1,
  'fanout-loop.ts#stepStart:fleet.start': 1,
  'fanout-loop.ts#resumeTaken:fleet.wake': 1,
  'fanout-loop.ts#stepMail:fleet.send': 1,
  'fanout-loop.ts#stepNominations:fleet.send': 1,
  'fanout-loop.ts#stepNominateOrders:fleet.wake': 2, // #724: the NOMINATE order (journaled as an `order` event by the same closure); #731: and the same order behind the one explicit re-order (`owedAgent` journals it)
  'fanout-loop.ts#stepReview:fleet.wake': 1,
  'fanout-loop.ts#stepReview:fleet.replaceReviewer': 1,
  'fanout-loop.ts#stepReview:fleet.spawnReviewer': 1,
  'fanout-loop.ts#stepReview:parkTicket': 1,
  'fanout-loop.ts#stepStart:parkTicket': 1,
  'fanout-loop.ts#stepOpen:forge.openPr': 1,
  'fanout-loop.ts#stepConnect:fleet.wake': 2,
  'fanout-loop.ts#orderImplementer:fleet.wake': 1,
  'fanout-loop.ts#orderOpenRefused:fleet.wake': 1, // #1004: the PUSH order (journaled as an `order` event by the same closure; `owedAgent` journals its re-order / replace)
  'fanout-loop.ts#orderImplementer:fleet.replace': 1,
  'fanout-loop.ts#releaseImplementer:fleet.replace': 1,
  'fanout-loop.ts#stepDeliver:forge.merge': 1,
  'fanout-loop.ts#reopenClosed:forge.reopen': 1,
  'fanout-loop.ts#stepReconcile:parkTicket': 0,
  'fanout-loop.ts#runLoop:parkTicket': 1,
  'fanout-loop-reread.ts#stepRereads:fleet.wake': 2, // #751: the re-read order to the reviewer (journaled `reread`) and the same brief again (`owedAgent` journals it)
  'fanout-loop-reread.ts#stepRereads:fleet.spawnReviewer': 1, // #751: a dead reviewer of a re-read is replaced (`replace`)
  'fanout-loop-reread.ts#stepRereads:fleet.replaceReviewer': 1, // #751: a silent one is released by the idle rule (`owedAgent` journals the replace)
  'fanout-loop-reread.ts#stepRereads:parkTicket': 1, // #751: a reviewer that dies every time is parked as `stepReview` does
  'fanout-loop-ladder.ts#stepLadder:fleet.wake': 1, // #771: the ask (+ the batch / reminder it re-dispatches) — typed `ladder` (ask) + `escalate`, and `order` corrections / reminder for what it re-sent
  'fanout-loop-ladder.ts#stepLadder:fleet.replaceReviewer': 1, // #771: the second rung for a silent reviewer — `ladder` (replace) + `replace`
  'fanout-loop-ladder.ts#stepLadder:parkTicket': 1, // #771: the last rung — `ladder` (park) + `park` (reason deadline)
  'fanout-loop-containers.ts#stepContainers:fleet.wake': 1, // #753 rule 2: the ask to stop a waiting member's containers (journaled `containers` asked)
  'fanout-loop-ladder.ts#frozenCi:forge.redeliver': 1, // #823: a CI frozen for its deadline is re-delivered by the ladder (the same close + reopen); journaled `ladder` redeliver / redeliver-failed
  'fanout-loop-ci-missing.ts#stepCiMissing:forge.redeliver': 1, // #775: a head whose CI never dispatched is re-delivered (close + reopen, no new sha); journaled `ci-missing` redeliver / redeliver-failed
  'fanout-loop-ci-preread.ts#stepCiPreRead:fleet.wake': 1, // #1153: the loop's CI reading to the reviewer that waits to approve (journaled `criteria-ci` ci-reading)
  'fanout-loop-ci-claims.ts#gateCiClaims:parkTicket': 1, // #753 rule 1: a CI claim the forge never bears out, after the reviewer was told REREAD_MAX times (journaled `park`)
  'fanout-loop-ci-claims.ts#gateCiClaims:fleet.wake': 1, // #753 rule 1: the reviewer told to record again when the forge does not bear its CI claim out (journaled `criteria-ci` reread-asked)
  'fanout-loop-ci.ts#stepCi:forge.rerun': 3, // one of them: a required check cut by its time limit (journaled `ci-rerun` time-limit)
  'fanout-loop-ci.ts#stepCi:fleet.wake': 6, // one of them: the information about a red that is not required (journaled `skip` ci-optional-red)
  'fanout-loop-ci.ts#stepCi:parkTicket': 2, // the same failure twice, or a required check cut twice (journaled `park`)
  'fanout-loop-ci.ts#stepPauseWatch:forge.rerun': 1,
  'fanout-loop-ci.ts#stepStartCheck:forge.openPr': 1,
  'fanout-loop-ci.ts#stepStartCheck:forge.rerun': 1,
  'fanout-loop-ci.ts#stepStartCheck:forge.close': 1,
  'fanout-loop-corrections.ts#runCorrections:fleet.spawnReviewer': 1,
  'fanout-loop-corrections.ts#runCorrections:parkTicket': 2, // #753: the same-situation / same-tree park and the `disagreement` park (each journals `park`)
  'fanout-loop-corrections.ts#sendBatch:fleet.start': 1,
  'fanout-loop-corrections.ts#sendBatch:fleet.wake': 1,
  'fanout-loop-idle.ts#owedAgent:(none)': 0,
  'fanout-loop-points.ts#stepOpenPoints:fleet.wake': 1,
  'fanout-loop-points.ts#recheckGate:fleet.wake': 1, // #744: the RECHECK ask to the raiser
  'fanout-loop-empty.ts#stepEmptyHeads:fleet.wake': 1, // #744: the order to push work
  'fanout-loop-contract-point.ts#stepContractPoint:fleet.wake': 2, // #733: the confirmed order, the amended order
  'fanout-loop-contract-point.ts#stepContractPoint:fleet.spawnReviewer': 1, // #733: the reviewer reads the new head of an amended contract
  'fanout-loop-contract-point.ts#stepContractPoint:parkTicket': 2, // #733: the escalation of the holder, and of a party that cannot answer the new version
  'fanout-relaunch.ts#stepReconcile:ctx.park': 1,
  'fanout-relaunch.ts#parkBehindDropped:ctx.park': 1,
};
for (const k of Object.keys(EFFECT_SITES)) if (EFFECT_SITES[k] === 0) delete EFFECT_SITES[k]; // rows kept only as notes of what is NOT a site

// ── C. the journal of a whole scenario = the world's own ledger ───────────────────────────────────────────────────
const scenarioDir = path.join(here, 'fanout-loop-scenarios');
const names = fs.readdirSync(scenarioDir).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')).sort();
async function journalOf(name: string): Promise<{ events: LoopEvent[]; world: Record<string, number>; worldEvents: Array<Record<string, unknown>>; exit: number; home: string; run: string }> {
  const home = tmp();
  const scenario = parseScenario(JSON.parse(fs.readFileSync(path.join(scenarioDir, `${name}.json`), 'utf8')));
  const r = await runDummyLoop({ home, scenario, options: { stallMs: 30 * 60_000, maxPasses: 1500 } });
  const run = scenario.run ?? 'dummy-run';
  const world: Record<string, number> = {};
  for (const e of r.world.events) world[e.ev] = (world[e.ev] ?? 0) + 1;
  const { events, bad } = readEvents(eventsFile(home, run));
  assert.equal(bad, 0, `${name}: every line of the journal parses`);
  return { events, world, worldEvents: r.world.events as never, exit: r.result.exit, home, run };
}
const n = (events: LoopEvent[], f: (e: LoopEvent) => boolean): number => events.filter((e) => f(e) && e.repeat === undefined).length;

for (const name of names) {
  test(`C ${name}: the journal's counts equal the dummy world's ledger (merges, PRs, records, orders by type, wakes, replacements, points, pauses)`, async () => {
    const { events, world: w, exit, worldEvents } = await journalOf(name);
    const lostOrIgnored = (re: RegExp): number => worldEvents.filter((x) => (x.ev === 'message-ignored' || x.ev === 'message-lost') && re.test(String(x.text))).length; // #731: a message the agent never read (no turn) / read and did not act on is still a message the loop sent
    const sent = (re: RegExp): number => worldEvents.filter((x) => x.ev === 'sync-order' && re.test(String(x.text))).length;
    assert.ok(events.length > 0, 'a non-empty journal');
    const k = (kind: string, more: (e: LoopEvent) => boolean = () => true): number => n(events, (e) => e.kind === kind && more(e));
    assert.equal(k('merge'), w.merge ?? 0, 'merge');
    assert.equal(k('pr-open'), w['pr-open'] ?? 0, 'pr-open');
    assert.equal(k('record'), w['review-record'] ?? 0, 'record');
    assert.equal(k('order', (e) => ['sync', 'rebase'].includes(String(e.order))) + k('reorder', (e) => ['sync', 'rebase'].includes(String(e.order))), sent(/^SYNC /), 'SYNC orders (a merge conflict, or an upstream merged at another head)');
    assert.equal(k('order', (e) => e.order === 'fix') + k('reorder', (e) => e.order === 'fix'), sent(/^FIX /), 'FIX orders (any other refusal the forge gives)');
    assert.equal(k('order', (e) => e.order === 'connect') + k('wake', (e) => e.role === 'implementer' && e.upstream !== undefined) + k('reorder', (e) => e.order === 'connect'), (w['connect-ask'] ?? 0) + lostOrIgnored(/^CONNECT /), 'CONNECT asks (+ the idle rule\'s same CONNECT again, + the one explicit re-order of it)');
    assert.equal(k('order', (e) => e.order === 'point'), w['point-order'] ?? 0, 'open-point orders');
    assert.equal(k('order', (e) => e.order === 'contract'), w['contract-order'] ?? 0, 'contract-point orders (#733)');
    assert.equal(k('order', (e) => e.order === 'corrections'), (w['corrections-batch'] ?? 0) + lostOrIgnored(/^Corrections for /), 'corrections batches (+ one the author read and did nothing about, sent again by the watch, #751)');
    assert.equal(k('order', (e) => e.order === 'ci'), w['ci-told'] ?? 0, 'CI told to the author');
    assert.equal(k('wake', (e) => e.role === 'reviewer') + k('reorder', (e) => e.role === 'reviewer') + k('reread'), w['review-reminder'] ?? 0, 'reviewer reminders (+ the one explicit re-order, + the re-read of an unchanged head, #751)');
    assert.equal(k('answer'), w.answered ?? 0, 'fixed answers');
    assert.equal(k('point-open'), w.point ?? 0, 'points raised');
    assert.equal(k('reopen', (e) => e.reason === 'reopened'), w['pr-reopen'] ?? 0, 'PRs reopened');
    assert.equal(k('pause', (e) => e.by === 'host'), w['host-pause'] ?? 0, 'host pauses');
    assert.equal(k('lift', (e) => e.by === 'host'), w['host-resume'] ?? 0, 'host resumes');
    // agents started / replaced: the world's spawn = first starts + respawns after a release + deaths replaced; its `impl-replaced` = the implementers released on purpose
    assert.equal(k('start', (e) => e.reason === 'first-start') + k('start', (e) => e.reason === 'respawn-after-release') + k('replace', (e) => e.role === 'implementer' && e.reason === 'died') + k('release-hold'), w.spawn ?? 0, 'implementers started (a start Admission held is spawned by the host when it lets go: the loop sees the hold end)');
    assert.equal(k('replace', (e) => e.role === 'implementer' && e.reason !== 'died'), w['impl-replaced'] ?? 0, 'implementers released');
    assert.equal(k('replace', (e) => e.role === 'reviewer' && e.reason === 'idle-owing'), w['review-released'] ?? 0, 'reviewers released');
    // reviewers briefed: a spawn, a wake on a new head, or a replacement of a dead one (a no-op wake on a head already briefed is not an event)
    assert.equal(k('review-brief') + k('replace', (e) => e.role === 'reviewer' && e.reason === 'died'), (w['review-spawn'] ?? 0) + (w['review-wake'] ?? 0), 'reviewers briefed');
    // the run's end: one `end` exit event with the process exit code
    const end = events.filter((e) => e.kind === 'end' && e.phase === 'exit');
    assert.equal(end.length, 1, 'one exit event');
    assert.equal(end[0].exit, exit, 'the exit code');
    assert.ok(['plan', 'start'].includes(events[0].kind), 'a journal opens with the plan (or, for a hand-made plan, the first start)');
    for (let i = 1; i < events.length; i++) if (events[i].pass !== null && events[i - 1].pass !== null) assert.ok((events[i].pass as number) >= (events[i - 1].pass as number), `pass never goes back (line ${i})`);
  });
}

test('C+ the order TYPE is the refusal that caused it: a merge conflict is `sync`, an upstream merged at another head is `rebase`', async () => {
  const by = (events: LoopEvent[], t: string): number => events.filter((e) => e.kind === 'order' && e.order === t).length;
  const sync = await journalOf('merge-conflict-sync');
  assert.deepEqual([by(sync.events, 'sync'), by(sync.events, 'rebase')], [1, 0]);
  const moved = await journalOf('upstream-merged-moved');
  assert.deepEqual([by(moved.events, 'sync'), by(moved.events, 'rebase')], [0, 1]);
  assert.ok(moved.events.some((e) => e.kind === 'deliver-refused' && e.reason === 'upstream-changed'), 'the refusal that earned the rebase order is journaled with its code');
});

test('C+ a scenario that parks, holds, refuses and reopens: each decision has its own event with its code', async () => {
  const red = await journalOf('red-ci');
  assert.ok(red.events.some((e) => e.kind === 'park' && e.cause === 'ci' && e.actor === 'a person'), 'the CI park names who acts');
  assert.ok(red.events.some((e) => e.kind === 'deliver-refused' && typeof e.reason === 'string'), 'a refusal carries its code');
  const held = await journalOf('held');
  assert.equal(held.events.filter((e) => e.kind === 'hold').length, held.events.filter((e) => e.kind === 'release-hold').length, 'every Admission hold has its release');
  const dead = await journalOf('pr-closed-reopen');
  assert.deepEqual(dead.events.filter((e) => e.kind === 'reopen').map((e) => e.reason), ['reopened']);
  const dl = await journalOf('open-point-deadlock');
  assert.equal(dl.events.filter((e) => e.kind === 'deadlock-break').length, 1);
  assert.ok(dl.events.some((e) => e.kind === 'point-settle'), 'the point is settled by the approving record');
});

test('A5 the journal is gated by the event\'s IDENTITY, not the line\'s words: the same refusal text on a NEW head is a new event (no log line), the same line printed again is `repeat`, DUP journals nothing', () => {
  const home = tmp();
  const lines: string[] = [];
  const deps = { log: (l: string) => lines.push(l), home, run: 'id-run', now: () => '2026-11-29T00:00:00.000Z' } as unknown as LoopDeps;
  const seen = new Map<string, number>();
  const refuse = (head: string) => ({ kind: 'deliver-refused', ticket: 'T1', reason: 'merge-conflict', head } as const);
  const text = 'T1: not deliverable — merge-conflict';
  newCtx(deps, 1, seen).note(text, refuse('h1'));
  newCtx(deps, 2, seen).note(text, refuse('h2')); // same words, a new head: an event, no line
  newCtx(deps, 3, seen).note(text, refuse('h2')); // the same thing again: nothing
  newCtx(deps, 11, seen).note(text, refuse('h2')); // printed again after NOTE_REPEAT_PASSES: the same event, said again
  newCtx(deps, 12, seen).note(text, DUP);
  const evs = readEvents(eventsFile(home, 'id-run')).events;
  assert.deepEqual(evs.map((e) => [e.pass, e.head, e.repeat]), [[1, 'h1', undefined], [2, 'h2', undefined], [11, 'h2', 1]]);
  assert.equal(lines.length, 2, 'the log keeps its own gate (pass 1 and pass 11)');
});

// ── C!. a journal that cannot be written ─────────────────────────────────────────────────────────────────────────
test('C! a journal write that fails never ends the run, is never silent: a prose line, a counter in loop.json, and — once writable again — a journal event with the number lost', async () => {
  const name = 'rts7';
  const scenario = parseScenario(JSON.parse(fs.readFileSync(path.join(scenarioDir, `${name}.json`), 'utf8')));
  const run = scenario.run ?? 'dummy-run';
  const normal = await runDummyLoop({ home: tmp(), scenario, options: { stallMs: 30 * 60_000, maxPasses: 1500 } });
  const home = tmp();
  fs.mkdirSync(eventsFile(home, run), { recursive: true }); // a directory where the journal should be: every append fails (EISDIR)
  const r = await runDummyLoop({ home, scenario, options: { stallMs: 30 * 60_000, maxPasses: 1500 } });
  assert.equal(r.result.exit, normal.result.exit, 'the run is the same run');
  assert.deepEqual(r.result.report.merged, normal.result.report.merged);
  const lines = r.log.filter((l) => l.includes('journal-write-failed'));
  assert.ok(lines.length > 0 && lines.every((l) => /cannot write events\.jsonl/.test(l)), 'a prose line says it');
  assert.ok(lines.length < r.result.passes + 1, 'at most one line per pass, not one per event');
  const jf = readLoopState(home, run)!.loop.journalFailed!;
  assert.ok(jf.count > lines.length, `the counter counts EVERY lost event (${jf.count} events, ${lines.length} lines)`);
  assert.match(jf.last, /EISDIR/);
  fs.rmSync(eventsFile(home, run), { recursive: true });
  const deps = { home, run, now: () => '2026-11-29T12:00:00.000Z' };
  reportJournalGap(deps, 77);
  const evs = readEvents(eventsFile(home, run)).events;
  assert.equal(evs.length, 1);
  assert.deepEqual([evs[0].kind, evs[0].reason, evs[0].lost, evs[0].total, evs[0].pass, evs[0].step], ['error', 'journal-write-failed', jf.count, jf.count, 77, 'journal']);
  reportJournalGap(deps, 78);
  assert.equal(readEvents(eventsFile(home, run)).events.length, 1, 'said once');
  assert.equal(readLoopState(home, run)!.loop.journalFailed!.reported, jf.count);
  updateLoopState(home, run, (cur) => withLoop(cur!, { ...cur!.loop, journalFailed: { ...cur!.loop.journalFailed!, count: jf.count + 2 } })); // two more lost since
  reportJournalGap(deps, 79);
  const again = readEvents(eventsFile(home, run)).events;
  assert.deepEqual([again.length, again[1].lost, again[1].total], [2, 2, jf.count + 2], 'a second gap says only what is new');
});

// ── D. what is NOT in the journal ─────────────────────────────────────────────────────────────────────────────────
test('D no prompt text, no agent prose, no secret in the journal of the scenarios that carry them', async () => {
  for (const name of ['nosafe', 'question', 'open-point-deadlock', 'corrections-fix', 'red-ci']) {
    const { events, home, run } = await journalOf(name);
    const raw = fs.readFileSync(eventsFile(home, run), 'utf8');
    assert.ok(!raw.includes(FIXED_ANSWER.slice(0, 40)), `${name}: the fixed answer's text is not journaled`);
    assert.ok(!/needs T\d to do the thing in src/.test(raw), `${name}: an open point's text is not journaled`);
    assert.ok(!/REMINDER — the loop|CONNECT T\d|SYNC main/.test(raw), `${name}: no order / brief text`);
    for (const e of events) {
      for (const [key, v] of Object.entries(e)) {
        assert.ok(!FORBIDDEN_FIELDS.includes(key), `${name}: field ${key}`);
        if (typeof v === 'string') assert.ok(v.length <= EVENT_STR_MAX, `${name}: ${key} is ${v.length} chars`);
      }
      assert.ok(JSON.stringify(e).length < 1500, `${name}: a line stays short`);
    }
  }
});
