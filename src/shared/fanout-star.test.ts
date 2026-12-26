// #724 — the star topology of a fanout run, on the dummy fleet: an idle implementer that pushed and never nominated gets ONE addressed order (bounded by the idle rule); the per-ticket state names the real turn;
// the briefs and orders of every member name `orchestra fanout …` verbs only. The host's refusal of a raw send + the inbox filter are in src/cli/fanout-star-bus.test.ts (real bus).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';
import type { Ev } from './fanout-loop-judge.ts';
import { readEvents, eventsFile } from './fanout-loop-events.ts';
import { renderNominateOrder } from './fanout-nominate.ts';
import { renderConnectAsk, renderSyncOrder } from './fanout-loop.ts';
import { renderPointOrder } from './fanout-open-point.ts';
import { LOOP_BRIEF, IMPLEMENTER_RULES, renderImplementerBrief } from './fanout-implementer-brief.ts';
import { renderFanoutImplementerSkill } from './fanout-implementer-skill.ts';
import { renderFanoutReviewerSkill } from './fanout-reviewer-skill.ts';
import { newState, applyTicketPatch, type FanoutState } from './fanout-state.ts';
import { renderReviewerBrief, REVIEWER_RULES } from './fanout-review-brief.ts';
import { briefInputOf } from './fanout-review.ts';
import { renderPlanBrief } from './fanout-plan-brief.ts';

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fanout-loop-scenarios');
const load = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')));
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-star-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const go = (name: string, opts: Parameters<typeof runDummyLoop>[0]['options'] = {}, home = tmp()) => runDummyLoop({ home, scenario: load(name), options: { stallMs: 4 * 3_600_000, maxPasses: 600, stateEvery: 1, ...opts } });
const first = (evs: Ev[], ev: string, ticket: string): Ev | undefined => evs.find((e) => e.ev === ev && e.ticket === ticket);
const count = (evs: Ev[], ev: string, ticket?: string): number => evs.filter((e) => e.ev === ev && (!ticket || e.ticket === ticket)).length;

test('#724 dummy scenario: push, idle, upstream not reviewed → ONE nominate order → nomination → the dependent is nominated before its upstream is even reviewed, and its review starts before the upstream merges', async () => {
  const home = tmp();
  const r = await go('nominate-order', {}, home);
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  assert.deepEqual(r.violations, []);
  const ev = r.world.events;
  assert.equal(count(ev, 'nominate-order', 'T2'), 1, 'one addressed order');
  assert.equal(count(ev, 'impl-replaced', 'T2'), 0, 'obeyed: nobody is replaced, nothing is re-sent');
  const order = first(ev, 'nominate-order', 'T2')!, nominated = first(ev, 'nominate', 'T2')!, t1Review = first(ev, 'review-record', 'T1')!, t1Merge = first(ev, 'merge', 'T1')!, t2Review = first(ev, 'review-spawn', 'T2')!;
  assert.ok(order.t < nominated.t && nominated.t < t1Review.t, `the nomination (${nominated.t}) comes before the upstream's review (${t1Review.t})`);
  assert.ok(t2Review.t < t1Merge.t, `T2's review starts (${t2Review.t}) before T1 merges (${t1Merge.t})`);
  const journal = readEvents(eventsFile(home, 'nominate-order')).events;
  const orders = journal.filter((e) => e.kind === 'order' && e.order === 'nominate');
  assert.equal(orders.length, 1, 'journaled once');
  assert.deepEqual([orders[0].ticket, orders[0].reason], ['T2', 'nomination-owed']);
});

test('#724 the order is bounded like the others: an agent that ignores it is re-ordered ONCE (#731), then replaced; the fresh one nominates', async () => {
  const r = await go('nominate-order-ignored');
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  assert.equal(count(r.world.events, 'nominate-order', 'T2'), 2, 'the order and the ONE explicit re-order to the first agent (the successor nominates on its own)');
  assert.equal(count(r.world.events, 'reorder-read', 'T2'), 1, 'one re-order, never a second');
  assert.equal(count(r.world.events, 'impl-replaced', 'T2'), 1);
  assert.equal(count(r.world.events, 'nominate', 'T2'), 1, 'the successor nominated');
});

test('#724 no order for a RUNNING implementer (it is not idle) and none when nothing was pushed', async () => {
  const sc = load('nominate-order');
  sc.agents!.T2.implementer = [{ do: 'code', afterMs: 3 * 3_600_000 }, { do: 'nominate' }, { do: 'connect' }]; // coding for hours: running, never idle
  const r = await runDummyLoop({ home: tmp(), scenario: sc, options: { stallMs: 8 * 3_600_000, maxPasses: 600 } });
  assert.equal(count(r.world.events, 'nominate-order'), 0);
});

test('#724 state line: the real turn — `waits for CONNECT from <upstream> (not reviewed yet)`, never `the implementer` for an agent the loop owes nothing to', async () => {
  const r = await go('nominate-order');
  const lines = r.log.filter((l) => /state T2:/.test(l));
  assert.ok(lines.some((l) => /state T2: status=started head=\w+ — .*turn: waits for CONNECT from T1 \(not reviewed yet\)$/.test(l)), lines.slice(0, 6).join('\n'));
  assert.ok(lines.some((l) => /turn: the implementer \S+ \(owes a nomination — order sent\)$/.test(l)), 'after the order, before the nomination: the implementer owes it');
  const waiting = lines.filter((l) => /waits for CONNECT/.test(l));
  assert.ok(waiting.length > 0 && waiting.every((l) => !/turn: the implementer/.test(l)));
});

test('#724 the nomination record is a signal of its own: with the mail stolen, an implementer that nominated through the verb is still read (the legacy ping alone is not)', async () => {
  const sc = load('steal-mail');
  sc.agents = { B: { implementer: [{ do: 'code' }, { do: 'nominate', viaVerb: true }] } };
  const r = await runDummyLoop({ home: tmp(), scenario: sc, options: { stallMs: 30 * 60_000, maxPasses: 600 } });
  assert.deepEqual(r.result.report.merged, ['B'], 'B merged on its record alone');
  assert.ok(!r.result.report.merged.includes('A'), 'A (legacy ping, mail stolen) is still lost — the stolen mail starves it');
});

// ── no raw `orchestra send` anywhere in a fanout member's text ────────────────────────────────────────────────────
const RAW_SEND = /orchestra send\b/;
const stateWithTickets = (): FanoutState => {
  let s = newState('run-x', { target: 'main', repo: null, now: '2026-01-01T00:00:00Z' });
  s = applyTicketPatch(s, 'T1', { status: 'started', dependsOn: [], frozenInterface: 'ledger#1' }, '2026-01-01T00:00:00Z');
  s = applyTicketPatch(s, 'T2', { status: 'started', dependsOn: ['T1'], frozenInterface: 'ledger#1' }, '2026-01-01T00:00:00Z');
  return s;
};
test('#724 the implementer\'s brief (with the loop section), its role file, the reviewer\'s role file and every order of the loop hold no raw `orchestra send`', () => {
  const texts: Record<string, string> = {
    'implementer brief': renderImplementerBrief({ state: stateWithTickets(), ticket: 'T2', loop: true }),
    'LOOP_BRIEF': LOOP_BRIEF, 'IMPLEMENTER_RULES': IMPLEMENTER_RULES,
    'implementer role file': renderFanoutImplementerSkill({ seatRecords: 'on' }),
    'reviewer role file': renderFanoutReviewerSkill({ seatRecords: 'on' }),
    'CONNECT': renderConnectAsk({ ticket: 'T2', upstream: 'T1', branch: 'b', head: 'a'.repeat(40) }),
    'SYNC': renderSyncOrder({ ticket: 'T2', target: 'main', pr: 3, reason: 'merge-conflict', detail: 'x' }),
    'SYNC upstream-changed': renderSyncOrder({ ticket: 'T2', target: 'main', pr: 3, reason: 'upstream-changed', detail: 'x' }),
    'NOMINATE': renderNominateOrder({ ticket: 'T2', head: 'b'.repeat(40), upstreams: ['T1'] }),
    'reviewer brief': renderReviewerBrief(briefInputOf({ run: 'r1', target: 'master', switches: { seatRecords: 'on' }, tickets: { T1: { id: 'T1', dependsOn: [], builtOn: {}, builtOnTree: {}, follows: {}, findings: {}, spec: null, specText: 't', branch: 'b1', pr: null, head: 'a'.repeat(40) } }, decisions: [] } as never, 'T1', { kind: 'spawn', head: 'a'.repeat(40), base: 'b'.repeat(40) })),
    'REVIEWER_RULES': REVIEWER_RULES,
    'plan brief': renderPlanBrief(['T1', 'T2']),
    'OPEN POINT': renderPointOrder(stateWithTickets(), { id: 1, from: 'T1', about: 'T2', text: 'a point', status: 'open', at: '2026-01-01T00:00:00Z' } as never, 1),
  };
  for (const [name, text] of Object.entries(texts)) assert.doesNotMatch(text, RAW_SEND, `${name} names a raw \`orchestra send\``);
  assert.match(texts['reviewer brief'], /orchestra fanout status T1 done/);
  assert.match(texts['implementer brief'], /orchestra fanout nominate/);
  assert.match(texts['implementer brief'], /nomination does NOT wait for a CONNECT/);
  assert.match(texts['implementer role file'], /orchestra fanout nominate <ticket>/);
  assert.match(texts['reviewer role file'], /orchestra fanout status <ticket> done/);
  assert.match(texts['NOMINATE'], /^NOMINATE T2 bbbbbbbbbbbb\nYou owe a nomination: .*orchestra fanout nominate T2.*\nNo CONNECT is due before that/s);
});

// ── a member of a run the LOOP leads reads a loop text: no ledger, no verified-fanout, no raw send, no coordinator ──────────────────────
import { renderLoopImplementerRole, renderLoopReviewerRole } from './fanout-loop-roles.ts';
import { FANOUT_ROLE_FILES } from './fanout-role-files.ts';
import { withLoop } from './fanout-loop-side.ts';
import { isLoopRun } from './fanout-member.ts';
import { FANOUT_POINTER } from './loop-member-skills.ts';
import { renderBatch } from './fanout-loop-corrections.ts';
import { renderCiMessage } from './fanout-loop-ci.ts';
import { renderRunChoices } from './fanout-brief-common.ts';
import { recordChoice } from './fanout-state.ts';

const loopSkillTexts = (): Array<[string, string]> => [['orchestra-spawn', constText('SPAWN_SKILL')], ['orchestra-comms', constText('COMMS_SKILL')], ['orchestra-workspace-admin', constText('WORKSPACE_ADMIN_SKILL')], ['orchestra-rename', constText('RENAME_SKILL')], ['orchestra-status', constText('STATUS_SKILL')], ['orchestra-browser', BROWSER_SKILL]];
const FORBIDDEN = /ledger|verified-fanout|orchestra send|coordinator/i;
test('#724 loop role texts: the rendered text of a loop member holds none of "ledger", "verified-fanout", "orchestra send", "coordinator" — over every policy and switch, briefs and orders included', () => {
  const texts: Array<[string, string]> = [];
  let s = stateWithTickets();
  s = recordChoice(s, { ticket: 'T2', question: 'which name?', rule: 'reversible-default', answer: 'the short one', narrows: undefined } as never, '2026-01-01T00:00:00Z');
  const loopState = { ...s, loopPlan: { at: '2026-01-01T00:00:00Z', hash: 'h', attempts: 1 } } as FanoutState;
  texts.push(['implementer brief', renderImplementerBrief({ state: loopState, ticket: 'T2' })], ['implementer brief (cross-repo, respawn)', renderImplementerBrief({ state: loopState, ticket: 'T2', loop: true, crossRepo: { targetRepo: 'o/r', defaultBranch: 'main' }, continueFrom: { branch: 'b', head: 'a'.repeat(40) } })]);
  for (const minorPolicy of ['legacy', 'refuse', 'spec', 'demonstrated'] as const) for (const acceptance of ['on', 'off'] as const) for (const preNominationChecks of ['on', 'off'] as const) for (const verifier of ['on', 'off'] as const) {
    const sw = { seatRecords: 'on', minorPolicy, acceptance, preNominationChecks, verifier } as const;
    const tag = `${minorPolicy}/${acceptance}/${preNominationChecks}/${verifier}`;
    texts.push([`implementer role ${tag}`, renderLoopImplementerRole(sw)], [`reviewer role ${tag}`, renderLoopReviewerRole(sw)]);
    texts.push([`reviewer brief ${tag}`, renderReviewerBrief(briefInputOf({ ...loopState, switches: sw, tickets: { ...loopState.tickets, T1: { ...loopState.tickets.T1, specText: 't', branch: 'b1', head: 'a'.repeat(40) } } } as never, 'T1', { kind: 'wake', head: 'a'.repeat(40), base: 'b'.repeat(40) }))]);
  }
  texts.push(['plan brief', renderPlanBrief(['T1', 'T2'])], ['choices', renderRunChoices(loopState, 'T2')]);
  texts.push(['CONNECT', renderConnectAsk({ ticket: 'T2', upstream: 'T1', branch: 'b', head: 'a'.repeat(40), choices: renderRunChoices(loopState) })], ['SYNC', renderSyncOrder({ ticket: 'T2', target: 'main', pr: 3, reason: 'merge-conflict', detail: 'x' })],
    ['SYNC upstream', renderSyncOrder({ ticket: 'T2', target: 'main', pr: 3, reason: 'upstream-changed', detail: 'x' })], ['NOMINATE', renderNominateOrder({ ticket: 'T2', head: 'b'.repeat(40), upstreams: ['T1'] })],
    ['OPEN POINT', renderPointOrder(loopState, { id: 1, from: 'T1', about: 'T2', text: 'a point', status: 'open', at: 'x' } as never, 2)], ['CI', renderCiMessage(3, 'a'.repeat(40), [{ name: 'test', status: 'red', logExtract: 'FAIL' } as never])]);
  // #741 (attempt 12B): the listing a member sees is part of what it reads — the description of every skill a loop member KEEPS (the generic ones; the user's / plugins' are filtered by content at the session start) holds none of the words either
  const kept = loopSkillTexts().filter(([, b]) => !FANOUT_POINTER.test(b));
  assert.ok(kept.length >= 3, 'the generic skills a loop member keeps');
  for (const [n, b] of kept) texts.push([`skill description ${n}`, /^description:\s*(.+)$/m.exec(b)?.[1] ?? '']);
  assert.ok(texts.length > 100, String(texts.length));
  for (const [name, text] of texts) assert.doesNotMatch(text, FORBIDDEN, `${name}: ${(FORBIDDEN.exec(text) ?? [''])[0]} … ${text.slice(Math.max(0, (FORBIDDEN.exec(text)?.index ?? 0) - 60), (FORBIDDEN.exec(text)?.index ?? 0) + 60).replace(/\n/g, ' ')}`);
  // #728: no loop text suggests a model (a pre-review subagent inherits the session's; the host refuses another) — a `model` / `opus` / `sonnet` / `haiku` word in any of them is a suggestion to pick one
  for (const [name, text] of texts) assert.doesNotMatch(text, /\b(model|opus|sonnet|haiku)s?\b/i, `${name}: names a model`);
  assert.match(renderLoopImplementerRole(), /ONE fresh-context pre-review: one in-process reviewer subagent \(the Agent tool, not a spawn\)/, 'the pre-review sentence is still there — it just names no model');
  void renderBatch; void withLoop;
});

test('#724 loop role texts: the loop variant is what a loop run installs, at the SAME paths the briefs name; a coordinator-led run keeps the verified-fanout texts', () => {
  const sw = { seatRecords: 'on' } as const;
  for (const f of FANOUT_ROLE_FILES) {
    assert.equal(f.render(sw, true), f.role === 'implementer' ? renderLoopImplementerRole(sw) : renderLoopReviewerRole(sw), `${f.role}: loop`);
    assert.equal(f.render(sw), f.role === 'implementer' ? renderFanoutImplementerSkill(sw) : renderFanoutReviewerSkill(sw), `${f.role}: unchanged without the loop`);
    assert.match(f.render(sw), /ledger/i, 'the verified-fanout text is still there for a coordinator-led run');
  }
  const nodes: Record<string, { id: string; noAgent?: boolean }> = { loop: { id: 'loop', noAgent: true }, plain: { id: 'plain' } };
  assert.deepEqual([isLoopRun('loop', (id) => nodes[id]), isLoopRun('plain', (id) => nodes[id]), isLoopRun('ghost', (id) => nodes[id])], [true, false, false], 'a loop run = its coordinator is a no-agent workspace — the send refusal\'s mark, never a file the run holds');
});

test('#724 the installer writes the loop role texts at the briefs\' paths for a loop run, the verified-fanout ones otherwise', async () => {
  const { installFanoutRoleFiles } = await import('../main/verified-fanout-install.ts');
  const { FANOUT_IMPLEMENTER_SKILL_PATH } = await import('./fanout-implementer-skill.ts');
  for (const loop of [true, false]) {
    const wt = tmp();
    assert.equal(await installFanoutRoleFiles(wt, undefined, { seatRecords: 'on' }, loop), 'written');
    const text = fs.readFileSync(path.join(wt, FANOUT_IMPLEMENTER_SKILL_PATH), 'utf8');
    assert.equal(/ledger/i.test(text), !loop, loop ? 'loop text: no ledger' : 'verified-fanout text');
  }
});

test('#724 sizes: the loop role texts are shorter than the verified-fanout ones they replace in a loop run', () => {
  const sw = { seatRecords: 'on' } as const;
  const size = { impl: [renderFanoutImplementerSkill(sw).length, renderLoopImplementerRole(sw).length], rev: [renderFanoutReviewerSkill(sw).length, renderLoopReviewerRole(sw).length] };
  console.log(`SIZES implementer role ${size.impl[0]} → ${size.impl[1]} · reviewer role ${size.rev[0]} → ${size.rev[1]}`);
  assert.ok(size.impl[1] < size.impl[0] && size.rev[1] < size.rev[0], JSON.stringify(size));
});

// ── what a loop member SEES: role + brief + the skills installed in its worktree ───────────────────────────────────────
import { removeVerifiedFanoutSkill } from '../main/verified-fanout-install.ts';
import { BROWSER_SKILL } from './browser-skill.ts';
import { VERIFIED_FANOUT_SKILL_NAME } from './verified-fanout-skill.ts';
import { blocHtmlInstructionScript } from './bloc-html-instruction.ts';
import { slackLinkedThreadInstructionScript } from './slack-linked-thread-instruction.ts';
import { HOME_ROOT_GUARD_SCRIPT } from './home-root-guard.ts';
import { ROLE_GUARD_SCRIPT } from './role-guard.ts';
import { TMP_GUARD_SCRIPT } from './tmp-guard.ts';
import { SUBAGENT_MODEL_GUARD_SCRIPT } from './subagent-model-guard.ts';
const IMPORTED_SCRIPTS: Record<string, string> = { HOME_ROOT_GUARD_SCRIPT, ROLE_GUARD_SCRIPT, TMP_GUARD_SCRIPT, SUBAGENT_MODEL_GUARD_SCRIPT, BLOC_HTML_INSTRUCTION_SCRIPT: blocHtmlInstructionScript(), SLACK_LINKED_THREAD_INSTRUCTION_SCRIPT: slackLinkedThreadInstructionScript() };

const wsSource = fs.readFileSync(new URL('../main/workspaces.ts', import.meta.url), 'utf8');
const constText = (name: string): string => { if (IMPORTED_SCRIPTS[name]) return IMPORTED_SCRIPTS[name]; const i = wsSource.indexOf(`const ${name} = `); assert.ok(i >= 0, `${name} is in workspaces.ts`); return wsSource.slice(i, wsSource.indexOf('`;', i)); };
test('#724 skills of a loop member: genericSkillsFor drops, by CONTENT, every skill that teaches `orchestra send`; what stays holds none; the bundled verified-fanout skill is removed, not installed', () => {
  const fn = wsSource.slice(wsSource.indexOf('export function genericSkillsFor('), wsSource.indexOf('export async function installOrchestraHooks('));
  assert.match(fn, /const teachesSend = \(body: string\): boolean => FANOUT_POINTER\.test\(body\);/);
  assert.match(fn, /loopRun \? \{ write: all\.filter\(\(\[, b\]\) => !teachesSend\(b\)\)/);
  const SKILLS: Record<string, string> = Object.fromEntries(loopSkillTexts());
  const teaching = Object.entries(SKILLS).filter(([, b]) => FANOUT_POINTER.test(b)).map(([n]) => n);
  assert.deepEqual(teaching, ['orchestra-spawn', 'orchestra-comms', 'orchestra-workspace-admin'], 'the three that teach it are evicted for a loop member; the rest is what it keeps');
  for (const n of ['orchestra-rename', 'orchestra-status', 'orchestra-browser']) assert.doesNotMatch(SKILLS[n], FANOUT_POINTER, n);
  // the install site: written skills come from the filter, the evicted ones are removed, a loop member never gets the bundled verified-fanout
  const inst = wsSource.slice(wsSource.indexOf('const generic = genericSkillsFor(loopRun);'));
  assert.match(inst, /generic\.write\.map\(\(\[name, body\]\) => writeSkill\(name, body\)\)/);
  assert.match(inst, /generic\.evict\.map\(\(name\) => rm\(path\.join\(skillsDir, name\)/);
  assert.match(inst, /loopRun \? removeVerifiedFanoutSkill\(skillsDir\) : installVerifiedFanoutSkill\(/);
  // the hook scripts it carries: none teaches a raw send either
  const ORCHESTRATOR_ONLY = new Set(['ORCHESTRATOR_INSTRUCTION_SCRIPT', 'ORCHESTRATOR_GUARD_SCRIPT']); // fire only for an orchestrator-kind session (a coordinator), never for a member
  for (const m of wsSource.matchAll(/\bw\('[^']+', ([A-Z_]+)\)/g)) if (!ORCHESTRATOR_ONLY.has(m[1])) assert.doesNotMatch(constText(m[1]), /orchestra send\b/, `hook script ${m[1]}`);
});

test('#724 removeVerifiedFanoutSkill: our copy goes, a repo\'s own (unmarked) one and a symlink stay, absent is fine', async () => {
  const { installVerifiedFanoutSkill } = await import('../main/verified-fanout-install.ts');
  const skills = tmp();
  assert.equal(await removeVerifiedFanoutSkill(skills), 'absent');
  assert.equal(await installVerifiedFanoutSkill(skills), 'written');
  assert.equal(await removeVerifiedFanoutSkill(skills), 'removed');
  assert.equal(fs.existsSync(path.join(skills, VERIFIED_FANOUT_SKILL_NAME)), false);
  fs.mkdirSync(path.join(skills, VERIFIED_FANOUT_SKILL_NAME), { recursive: true });
  fs.writeFileSync(path.join(skills, VERIFIED_FANOUT_SKILL_NAME, 'SKILL.md'), '---\nname: verified-fanout\n---\nthe repo\'s own\n');
  assert.equal(await removeVerifiedFanoutSkill(skills), 'skipped-foreign');
  assert.ok(fs.existsSync(path.join(skills, VERIFIED_FANOUT_SKILL_NAME, 'SKILL.md')));
});

test('#724 wake roster (source-pinned): a member whose coordinator is a no-agent workspace is woken by that sender only', () => {
  const roster = fs.readFileSync(new URL('../main/wake-roster.ts', import.meta.url), 'utf8');
  assert.match(roster, /\.\.\.fanoutMemberSender\(ws\),/);
  assert.match(roster, /return c && c\.noAgent === true \? \{ onlySender: c\.id \} : \{\};/);
});

// #726 (plan as a strict object): a loop member's brief carries the interface ENTRIES (kind / shape / where), and its role says so
import { ifaceEntries } from './fanout-iface-fixture.ts';
test('#724 + #726: the loop implementer brief prints the interface entries of its ticket and its upstream; its role file names entries (kind, shape, where), not free text', () => {
  let st = stateWithTickets();
  const hist = (n: number) => Array.from({ length: n }, (_, i) => ({ version: i + 1, entries: ifaceEntries(`old${i}.x`), reason: null, at: '2026-01-01T00:00:00Z' }));
  st = { ...st, tickets: { ...st.tickets, T1: { ...st.tickets.T1, iface: { version: 1, entries: ifaceEntries('orders.state'), history: hist(0) } as never }, T2: { ...st.tickets.T2, iface: { version: 2, entries: ifaceEntries('orders.paid_at'), history: hist(1) } as never } } };
  const brief = renderImplementerBrief({ state: st, ticket: 'T2', loop: true });
  assert.match(brief, /Interface you PROVIDE \(frozen, v2\):[^]*orders\.paid_at[^]*varchar[^]*db\/schema\.sql/);
  assert.match(brief, /### T1 — interface v1[^]*orders\.state/);
  assert.match(renderLoopImplementerRole(), /the entries of the frozen interfaces[^]*¤?kind¤?|the entries of the frozen interfaces[^]*`kind`[^]*`shape`[^]*`where`/);
  assert.doesNotMatch(brief + renderLoopImplementerRole(), FORBIDDEN);
});
