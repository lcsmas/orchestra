// #604 (ledger #613 FROZEN v1) — the plan CHECK: every ticket present, no cycle, each interface holds an exact name, no free text; applyPlan records it as the run's plan; no run decision after it.
// Each rule has a must-pass and a must-fail arm. Mutants: scripts/e2e-fanout-plan.mjs.
import { renderContracts } from './fanout-contracts.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLAN_REASON_CODES, PlanError, applyPlan, canonicalKind, checkPlan, interfaceEntries, isWhere, interfaceNames, isExactName, normaliseEmitter, normaliseWhere, parsePlan, repoPathsIn, resolveDependencyPair, planHash, validatePlan, type Plan, type PlanContract, type PlanReason, type PlanReasonCode } from './fanout-plan.ts';
import { planAgentName, renderPlanBrief } from './fanout-plan-brief.ts';
import { roleOfName } from './fleet-roles.ts';
import { SeatRefusal, addDecision, newState, parseState, planMissing, readyTickets, setSwitches, type FanoutState } from './fanout-state.ts';

const NOW = '2026-11-25T10:00:00.000Z';
const ids = ['A', 'B', 'C'];
const good = (): Plan => ({
  version: 1,
  tickets: [
    { id: 'A', title: 'orders table', spec: 'ledger #1 §A', specText: 'The orders table.\n\n## Acceptance criteria\n- [ ] has a status column', dependsOn: [] },
    { id: 'B', title: 'orders API', spec: 'ledger #1 §B', specText: 'The orders API, built on the table.', dependsOn: ['A'] },
    { id: 'C', title: 'unrelated', spec: 'ledger #1 §C', specText: 'Something unrelated to the orders.', dependsOn: [] },
  ],
  interfaces: { A: `${E('orders.status', 'column', "enum('open'|'shipped')")}\n${E('OrderCreated', 'event', '{ orderId: string }', 'new src/orders/events.ts')}` },
  noSharedBehaviour: ['A-B'],
});
const codes = (r: { reasons: Array<{ code: PlanReasonCode }> }): PlanReasonCode[] => r.reasons.map((x) => x.code);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
/** #682: one filled interface line — `name` — kind: …; shape: … */
const E = (name: string, kind = 'column', shape = 'string', where = 'src/orders/order.ts'): string => `\`${name}\` — kind: ${kind}; shape: ${shape}; where: ${where}`;
const seatState = (): FanoutState => newState('r1', { now: NOW, switches: { seatRecords: 'on' } });

test('must-pass: a complete plan is ok, in both forms (object and JSON text)', () => {
  assert.deepEqual(checkPlan(good(), ids), { ok: true, reasons: [] });
  assert.equal(validatePlan(good(), ids).ok, true);
  assert.equal(validatePlan(JSON.stringify(good()), ids).ok, true);
  assert.deepEqual(parsePlan(JSON.stringify(good())).tickets.map((t) => t.id), ids);
});

test('must-fail: a ticket of the run missing from the plan', () => {
  const p = good(); p.tickets = p.tickets.filter((t) => t.id !== 'C');
  const r = checkPlan(p, ids);
  assert.equal(r.ok, false);
  assert.deepEqual(codes(r), ['plan-ticket-missing']);
  assert.match(r.reasons[0].detail, /ticket C/);
});

test('must-fail: a ticket in the plan that is not in the run', () => {
  const p = good(); p.tickets.push({ id: 'Z', title: 'extra', spec: 's', specText: 'extra ticket text', dependsOn: [] });
  const r = checkPlan(p, ids);
  assert.deepEqual(codes(r), ['plan-ticket-unknown']);
  assert.match(r.reasons[0].detail, /ticket Z/);
});

test('must-fail: a ticket named twice', () => {
  const p = good(); p.tickets.push({ ...p.tickets[2] });
  assert.deepEqual(codes(checkPlan(p, ids)), ['plan-duplicate-ticket']);
});

test('must-fail: a cycle (2 and 3 tickets), and a self-dependency is a bad dependency', () => {
  const two = good(); two.tickets[0].dependsOn = ['B']; two.interfaces.B = E('POST /orders', 'route', '{ id: string }');
  const r2 = checkPlan(two, ids);
  assert.deepEqual(codes(r2), ['plan-cycle']);
  assert.match(r2.reasons[0].detail, /A -> B -> A|B -> A -> B/);
  const three = good(); three.tickets[0].dependsOn = ['C']; three.tickets[2].dependsOn = ['B']; three.interfaces.C = E('c.col'); three.interfaces.B = E('b.col'); three.noSharedBehaviour = ['A-B', 'B-C', 'C-A'];
  assert.deepEqual(codes(checkPlan(three, ids)), ['plan-cycle']);
  const self = good(); self.tickets[2].dependsOn = ['C'];
  assert.ok(codes(checkPlan(self, ids)).includes('plan-bad-dependency'));
});

test('must-fail: a dependency on a ticket that is not in the plan', () => {
  const p = good(); p.tickets[1].dependsOn = ['A', 'Q'];
  const r = checkPlan(p, ids);
  assert.deepEqual(codes(r), ['plan-bad-dependency']);
  assert.match(r.reasons[0].detail, /B depends on Q/);
});

test('must-fail: an interface keyed on a ticket that is not in the plan', () => {
  const p = good(); p.interfaces.Q = E('q.col');
  const r = checkPlan(p, ids);
  assert.deepEqual(codes(r), ['plan-ticket-unknown']);
  assert.match(r.reasons[0].detail, /interfaces\.Q/);
});

test('must-fail: a depended-on ticket with no interface (absent, blank)', () => {
  const none = good(); none.interfaces = {};
  assert.deepEqual(codes(checkPlan(none, ids)), ['plan-interface-missing']);
  const blank = good(); blank.interfaces.A = '   ';
  assert.deepEqual(codes(checkPlan(blank, ids)), ['plan-interface-missing']);
});

test('must-fail: an interface with no exact name in backticks (prose, empty ticks, one char, punctuation only, unbalanced)', () => {
  for (const text of ['the orders table with its status column', 'see `` here', 'the ` x ` column', 'uses `->` and `::`', 'half `orders.status']) {
    const p = good(); p.interfaces.A = text;
    assert.deepEqual(codes(checkPlan(p, ids)), ['plan-interface-no-name'], text);
  }
  const p = good(); p.interfaces.A = `a span that is no name: \`${'x'.repeat(250)}\``; // a name is short: 250 characters between two ticks is a sentence
  assert.deepEqual(codes(checkPlan(p, ids)), ['plan-interface-no-name']);
  assert.deepEqual(interfaceNames('column `orders.status`, `POST /orders`, `OrderCreated`'), ['orders.status', 'POST /orders', 'OrderCreated']);
});

test('must-fail: free text — a decision, a note, an order at the top or on a ticket; an over-long title; a multi-line spec', () => {
  for (const key of ['decisions', 'notes', 'order']) {
    const p = { ...clone(good()), [key]: 'build A first, then wait for it to merge' };
    assert.ok(codes(validatePlan(p, ids)).includes('plan-free-text'), key);
    assert.throws(() => parsePlan(p), (e) => e instanceof PlanError && e.reasons.some((r) => r.code === 'plan-free-text'));
  }
  const onTicket = clone(good()) as { tickets: Array<Record<string, unknown>> }; onTicket.tickets[1].note = 'wait for A';
  assert.ok(codes(validatePlan(onTicket, ids)).includes('plan-free-text'));
  const long = clone(good()); long.tickets[0].title = 'x'.repeat(121);
  assert.ok(codes(validatePlan(long, ids)).includes('plan-free-text'));
  const ok120 = clone(good()); ok120.tickets[0].title = 'x'.repeat(120); ok120.tickets[0].specText = 'y'.repeat(130);
  assert.equal(validatePlan(ok120, ids).ok, true);
  const multi = clone(good()); multi.tickets[0].spec = 'ledger\nand wait for B';
  assert.ok(codes(validatePlan(multi, ids)).includes('plan-free-text'));
});

test('must-fail: not JSON, wrong version, wrong types — plan-bad-json', () => {
  for (const raw of ['not json {', '[]', '"x"', JSON.stringify({ ...good(), version: 2 }), JSON.stringify({ version: 1, tickets: 'A', interfaces: {} }), JSON.stringify({ version: 1, tickets: [], interfaces: 3 }), JSON.stringify({ version: 1, tickets: [{ id: 'A b', title: 't', spec: 's', dependsOn: [] }], interfaces: {} })]) {
    assert.ok(codes(validatePlan(raw, ids)).includes('plan-bad-json'), raw);
  }
  const noDeps = clone(good()) as { tickets: Array<Record<string, unknown>> }; delete noDeps.tickets[0].dependsOn;
  assert.ok(codes(validatePlan(noDeps, ids)).includes('plan-bad-json'));
});

test('every reason code of the frozen list is reachable (no dead code)', () => {
  const seen = new Set<PlanReasonCode>();
  const feed = (raw: unknown, want = ids): void => { for (const c of codes(validatePlan(raw, want))) seen.add(c); };
  feed('nope'); feed({ ...good(), notes: 'x' });
  const miss = good(); miss.tickets.pop(); feed(miss);
  const unk = good(); unk.tickets.push({ id: 'Z', title: 't', spec: 's', specText: 'text', dependsOn: [] }); feed(unk);
  const nost = good(); nost.tickets[0].specText = ''; feed(nost);
  const shortt = good(); shortt.tickets[0].specText = 'x'; feed(shortt);
  const k1 = good(); k1.contracts = [{ id: 'c1', owner: 'A', must: '', consumers: ['B'], trigger: { kind: 'state', name: 'x.state' } }]; feed(k1);
  const k2 = good(); k2.contracts = [{ id: 'c1', owner: 'Q', must: 'does x', consumers: ['B'], trigger: { kind: 'state', name: 'x.state' } }]; feed(k2);
  const k3 = good(); k3.contracts = [{ id: 'c1', owner: 'A', must: 'does x', consumers: ['A'], trigger: { kind: 'state', name: 'x.state' } }]; feed(k3);
  const k4 = good(); k4.contracts = [{ id: 'c1', owner: 'A', must: 'does x', consumers: ['B'], trigger: { kind: 'state', name: 'x.state' } }, { id: 'c1', owner: 'A', must: 'does y', consumers: ['C'], trigger: { kind: 'state', name: 'x.state' } }]; feed(k4);
  const dup = good(); dup.tickets.push({ ...dup.tickets[0] }); feed(dup);
  const cyc = good(); cyc.tickets[0].dependsOn = ['B']; feed(cyc);
  const noi = good(); noi.interfaces = {}; feed(noi);
  const non = good(); non.interfaces.A = 'prose'; feed(non);
  const bad = good(); bad.tickets[1].dependsOn = ['Q']; feed(bad);
  const nk = good(); nk.interfaces.A = '`orders.status` — shape: string'; feed(nk);
  const ns = good(); ns.interfaces.A = '`orders.status` — kind: column'; feed(ns);
  const nm = good(); nm.interfaces.A = '`a.b` and `c.d` — kind: column; shape: string'; feed(nm);
  const nw = good(); nw.interfaces.A = '`orders.status` — kind: column; shape: string'; feed(nw);
  const cm = good(); delete cm.noSharedBehaviour; feed(cm);
  const nb = good(); nb.noSharedBehaviour = ['A-C']; feed(nb);
  const nt = clone(withContract()) as { contracts: Array<Record<string, unknown>> }; delete nt.contracts[0].trigger; feed(nt);
  feed(withContract({ trigger: { kind: 'event', name: 'OrderCreated' } }));
  assert.deepEqual([...seen].sort(), [...PLAN_REASON_CODES].sort());
});

test('#675 must-fail: an empty / absent / blank specText is refused plan-spec-text-missing; one shorter than the title, plan-spec-text-short; free text in it is no key', () => {
  for (const v of ['', '   \n ', undefined, 7]) {
    const p = clone(good()) as { tickets: Array<Record<string, unknown>> }; if (v === undefined) delete p.tickets[1].specText; else p.tickets[1].specText = v;
    assert.deepEqual(codes(validatePlan(p, ids)), ['plan-spec-text-missing'], String(v));
  }
  const short = clone(good()); short.tickets[0].specText = 'orders'; // 6 chars < the 12 of its title
  assert.deepEqual(codes(validatePlan(short, ids)), ['plan-spec-text-short']);
  const exact = clone(good()); exact.tickets[0].specText = 'orders table'; // as long as its title: accepted
  assert.equal(validatePlan(exact, ids).ok, true);
  const ctl = clone(good()); ctl.tickets[0].specText = 'text with a \u0000 control char';
  assert.ok(codes(validatePlan(ctl, ids)).includes('plan-free-text'));
});

test('#675: applyPlan stores specText verbatim in tickets.<id>.specText (CRLF → LF) next to the spec reference; planHash covers it', () => {
  const st = applyPlan(seatState(), good(), NOW);
  assert.equal(st.tickets.A.specText, 'The orders table.\n\n## Acceptance criteria\n- [ ] has a status column');
  assert.equal(st.tickets.A.spec, 'ledger #1 §A');
  const crlf = clone(good()); crlf.tickets[0].specText = 'The orders table.\r\n- [ ] has a status column';
  assert.equal(applyPlan(seatState(), crlf, NOW).tickets.A.specText, 'The orders table.\n- [ ] has a status column');
  const other = clone(good()); other.tickets[1].specText = 'a different description of B';
  assert.notEqual(planHash(other), planHash(good()), 'a changed ticket text is a different plan');
});

test('#675: the plan brief asks for specText verbatim', () => {
  const b = renderPlanBrief(['A', 'B'], { run: 'r1' });
  assert.match(b, /"specText": "<the ticket's FULL description, verbatim>"/);
  assert.match(b, /refuses an empty one or one shorter than the title/);
});

const withContract = (c: Partial<PlanContract> = {}): Plan => { const p = good(); p.contracts = [{ id: 'c1', owner: 'A', must: 'every path that sets the status dispatches OrderCreated through one function', consumers: ['B', 'C'], trigger: { kind: 'state', name: 'x.state' }, ...c }]; const m = [p.contracts[0].owner, ...p.contracts[0].consumers]; if (m.includes('A') && m.includes('B')) delete p.noSharedBehaviour; return p; };
test('#680 must-pass: a contract (owner, one sentence, consumers) is a valid plan; a plan with none (absent or []) is as before', () => {
  assert.equal(validatePlan(withContract(), ids).ok, true);
  assert.equal(validatePlan({ ...clone(good()), contracts: [] }, ids).ok, true);
  assert.equal(validatePlan(JSON.stringify(withContract()), ids).plan?.contracts?.[0].consumers.join(), 'B,C');
  assert.equal(parsePlan({ ...clone(good()), contracts: [] }).contracts, undefined);
});

test('#680 must-fail: unknown owner / unknown consumer / empty must / consumer = owner / no consumer / twice the same id / free text in a contract', () => {
  assert.deepEqual(codes(validatePlan(withContract({ owner: 'Z' }), ids)), ['plan-contract-unknown-ticket']);
  assert.deepEqual(codes(validatePlan(withContract({ consumers: ['B', 'Z'], trigger: { kind: 'state', name: 'x.state' } }), ids)), ['plan-contract-unknown-ticket']);
  assert.deepEqual(codes(validatePlan(withContract({ must: '  ' }), ids)), ['plan-contract-empty']);
  assert.deepEqual(codes(validatePlan(withContract({ consumers: [], trigger: { kind: 'state', name: 'x.state' } }), ids)), ['plan-contract-empty']);
  assert.deepEqual(codes(validatePlan(withContract({ consumers: ['A', 'B'], trigger: { kind: 'state', name: 'x.state' } }), ids)), ['plan-contract-self']);
  const dup = withContract(); dup.contracts!.push({ ...dup.contracts![0] });
  assert.deepEqual(codes(validatePlan(dup, ids)), ['plan-contract-duplicate']);
  const note = clone(withContract()) as { contracts: Array<Record<string, unknown>> }; note.contracts[0].note = 'wait for A';
  assert.ok(codes(validatePlan(note, ids)).includes('plan-free-text'));
  assert.ok(codes(validatePlan(withContract({ must: 'two\nlines' }), ids)).includes('plan-free-text'));
  assert.ok(codes(validatePlan({ ...clone(good()), contracts: 'x' }, ids)).includes('plan-bad-json'));
  assert.ok(codes(validatePlan(withContract({ id: 'a b' }), ids)).includes('plan-bad-json'));
});

test('#680: applyPlan records the contracts in the state (strict reader round-trip); planHash covers them and is unchanged for a plan with none', () => {
  const st = applyPlan(seatState(), withContract(), NOW);
  assert.deepEqual(st.contracts, withContract().contracts);
  assert.deepEqual(parseState(JSON.parse(JSON.stringify(st))).contracts, st.contracts);
  assert.equal(applyPlan(seatState(), good(), NOW).contracts, undefined);
  assert.notEqual(planHash(withContract()), planHash(good()));
  assert.equal(planHash({ ...good(), contracts: [] }), planHash(good()), 'an empty list is no contract');
  assert.throws(() => parseState({ ...JSON.parse(JSON.stringify(st)), contracts: [{ id: 'c1', owner: 'A', must: 'x y', consumers: ['A'], trigger: { kind: 'state', name: 'x.state' } }] }), /cannot consume its own contract/);
});

test('#680: the plan brief asks for one contract per sentence that names another ticket\'s behaviour, from a fixed text', () => {
  const b = renderPlanBrief(['A', 'B'], { run: 'r1' });
  assert.match(b, /"contracts": \[ \{ "id": "<short id>", "owner": "<ticket>", "must": "<the behaviour, one sentence>", "consumers": \["<ticket>"\], "trigger": \{ "kind": "state\|event", "name": "<name>", "emitters": \["<path>:<line>"\], "read": "<regexp>" \}, "scope": "<which entities>" \} \]/);
  assert.match(b, /write ONE contract for every sentence of a ticket that names ANOTHER ticket's behaviour/);
  assert.equal(renderPlanBrief(['A', 'B'], { run: 'r1' }), b, 'deterministic');
});

test('validatePlan reports ALL reasons at once (one retry can fix them all)', () => {
  const p = { ...clone(good()), notes: 'x' } as Record<string, unknown> & Plan;
  p.tickets = p.tickets.filter((t) => t.id !== 'C'); p.interfaces = {};
  assert.deepEqual(codes(validatePlan(p, ids)).sort(), ['plan-free-text', 'plan-interface-missing', 'plan-ticket-missing']);
});

test('applyPlan: records the plan, the dependencies, the interfaces v1, the specs and the marker; the run is ready to start', () => {
  const st = applyPlan(seatState(), good(), NOW);
  assert.deepEqual(st.plan?.tickets, ids);
  assert.deepEqual(st.tickets.B.dependsOn, ['A']);
  assert.equal(st.tickets.B.depsDeclared, true);
  assert.equal(st.tickets.C.depsDeclared, true);
  assert.deepEqual(st.tickets.A.iface, { version: 1, text: good().interfaces.A, history: [] });
  assert.equal(st.tickets.A.spec, 'ledger #1 §A');
  assert.deepEqual(st.loopPlan, { at: NOW, hash: planHash(good()), attempts: 1 });
  assert.deepEqual(planMissing(st), []);
  assert.deepEqual(readyTickets(st), ids);
  assert.deepEqual(parseState(JSON.parse(JSON.stringify(st))).loopPlan, st.loopPlan); // survives the strict reader
  assert.equal(applyPlan(seatState(), good(), NOW, 2).loopPlan?.attempts, 2);
});

test('applyPlan: a dependency may name a LATER ticket of the plan; a plan that fails the check is never recorded', () => {
  const p = good(); p.tickets = [p.tickets[1], p.tickets[0], p.tickets[2]];
  assert.deepEqual(applyPlan(seatState(), p, NOW).tickets.B.dependsOn, ['A']);
  const bad = good(); bad.interfaces = {};
  assert.throws(() => applyPlan(seatState(), bad, NOW), (e) => e instanceof SeatRefusal && e.refusal === 'plan-invalid');
});

test('applyPlan: refused under seatRecords=off; the same plan again is a no-op; another plan is refused', () => {
  assert.throws(() => applyPlan(newState('r1', { now: NOW }), good(), NOW), (e) => e instanceof SeatRefusal && e.refusal === 'seat-records-off');
  const st = applyPlan(seatState(), good(), NOW);
  assert.equal(applyPlan(st, good(), '2026-11-25T11:00:00.000Z'), st);
  const other = good(); other.tickets[0].title = 'another';
  assert.throws(() => applyPlan(st, other, NOW), (e) => e instanceof SeatRefusal && e.refusal === 'plan-already-applied');
  const otherNames = good(); otherNames.interfaces.A = E('orders.state'); // same tickets, other names: another plan
  assert.throws(() => applyPlan(st, otherNames, NOW), (e) => e instanceof SeatRefusal && e.refusal === 'plan-already-applied');
});

test('applyPlan: refused once the run has spawned (a started ticket) — nothing is rewritten under a live seat; a ticket named like an Object member is a plain ticket', () => {
  let st = seatState();
  st = applyPlan(st, good(), NOW);
  const spawned = { ...st, loopPlan: undefined, plan: undefined, tickets: { ...st.tickets, A: { ...st.tickets.A, status: 'started' as const } } } as FanoutState;
  delete (spawned as { loopPlan?: unknown }).loopPlan; delete (spawned as { plan?: unknown }).plan;
  assert.throws(() => applyPlan(spawned, good(), NOW), (e) => e instanceof SeatRefusal && e.refusal === 'plan-after-spawn');
  const odd = good(); odd.tickets[0].id = 'constructor'; odd.tickets[1].dependsOn = ['constructor']; odd.interfaces = {}; odd.noSharedBehaviour = ['constructor-B'];
  const r = checkPlan(odd, ['constructor', 'B', 'C']);
  assert.deepEqual(codes(r), ['plan-interface-missing']); // not a TypeError on the inherited member
});

test('no run decision after the plan; and none BEFORE it either (it would ride in every brief verbatim: [plan-after-decision])', () => {
  const before = addDecision(seatState(), 'Write code only after every upstream is merged', 'r1', NOW);
  assert.equal(before.decisions?.length, 1);
  assert.throws(() => applyPlan(before, good(), NOW), (e) => e instanceof SeatRefusal && e.refusal === 'plan-after-decision');
  assert.equal(applyPlan(seatState(), good(), NOW).decisions, undefined);
  const st = applyPlan(seatState(), good(), NOW);
  assert.throws(() => addDecision(st, 'wait for the upstream candidate', 'r1', NOW), (e) => e instanceof SeatRefusal && e.refusal === 'decision-after-plan');
  void setSwitches;
});

test('the loopPlan marker cannot be forged with an extra key or a bad hash', () => {
  const st = JSON.parse(JSON.stringify(applyPlan(seatState(), good(), NOW)));
  assert.throws(() => parseState({ ...st, loopPlan: { ...st.loopPlan, note: 'x' } }), /unknown/i);
  assert.throws(() => parseState({ ...st, loopPlan: { ...st.loopPlan, hash: 'abc' } }), /sha256/);
});

test('brief: ≤ 1 screen for 7 tickets, lists every ticket and the schema, names the one command, deterministic, no order to wait', () => {
  const t7 = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
  const b = renderPlanBrief(t7, { run: 'c77b2530-198b' });
  assert.ok(b.split('\n').length <= 48, `${b.split('\n').length} lines`);
  assert.ok(b.length <= 5_800, `${b.length} chars`); // #720: 5,600 → 5,800 for the 3-round + tolerant-where sentences
  for (const id of t7) assert.match(b, new RegExp(`^- ${id}$`, 'm'));
  assert.match(b, /"version": 1/);
  assert.match(b, /orchestra fanout plan submit <file> --run c77b2530-198b/);
  assert.match(b, /up to 3 correction rounds[^\n]*A refusal after the 3rd ends the run/);
  assert.match(b, /ONE repo path is read as it/);
  assert.match(b, /under \$TMPDIR \(scratch only[^\n]*run decision is blocked\)[^\n]*submit -/); // the real explorer guard: scratch Write allowed, a repository file / a run decision blocked
  assert.doesNotMatch(b, /denied/);
  assert.match(b, /ONE token/);
  assert.equal(renderPlanBrief(t7, { run: 'c77b2530-198b' }), b);
  assert.doesNotMatch(b, /wait for|after .* merge|one at a time/i);
  assert.match(b, /tickets themselves declare/);
});

test('the agent name is explo-plan-<run8> and carries the explorer role', () => {
  assert.equal(planAgentName('c77b2530-198b-4dc9-bc1b-ef387ad5efdf'), 'explo-plan-c77b2530');
  assert.equal(planAgentName('é!'), 'explo-plan-e');
  assert.equal(planAgentName('---'), 'explo-plan-run');
  assert.equal(roleOfName(planAgentName('c77b2530-198b')), 'explorer');
});

test('names (review r1 m1): ONE token or `METHOD /path`; a backticked sentence, a placeholder, digits are no name; prose around names is allowed', () => {
  for (const ok of ['orders.status', 'POST /orders', 'OrderCreated', '/orders/:id', 'GET /orders?customer=<id>', 'order_lines.order_id', 'Mutation.createOrder', 'v1']) assert.equal(isExactName(ok), true, ok);
  for (const no of ['do not start A until B is merged to master', 'the thing', '10', 'it', 'TODO', 'tbd', 'FIXME', 'x', '--', 'a b', 'POST orders', 'FETCH /orders', 'x'.repeat(81), 'POST /orders now']) assert.equal(isExactName(no), false, no);
  for (const text of ['`do not start A until B is merged to master`', 'the `thing` that A needs', '`10`', '`it`', '`TODO`', 'Wait. `do not write code until B merges`']) {
    const p = good(); p.interfaces.A = text;
    assert.deepEqual(codes(checkPlan(p, ids)), ['plan-interface-no-name'], text);
  }
  const prose = good(); prose.interfaces.A = `Build against these; the rest is up to you.\n${E('orders.status', 'column', 'pending|paid')}\n${E('OrderCreated', 'event', '{ orderId: string }')}`;
  assert.equal(checkPlan(prose, ids).ok, true);
  assert.deepEqual(interfaceNames('`orders.status`, `a long sentence about nothing`, `POST /orders`'), ['orders.status', 'POST /orders']);
});

test('an EMPTY plan is [plan-ticket-missing] (a refusal with a reason, not "could not run")', () => {
  const empty = { version: 1, tickets: [], interfaces: {} };
  assert.deepEqual(codes(validatePlan(empty, [])), ['plan-ticket-missing']);
  assert.deepEqual(codes(validatePlan(empty, ids)), ['plan-ticket-missing', 'plan-ticket-missing', 'plan-ticket-missing', 'plan-ticket-missing']);
  assert.throws(() => applyPlan(seatState(), empty as unknown as Plan, NOW), (e) => e instanceof SeatRefusal && e.refusal === 'plan-invalid');
});

// ── #682: a name is frozen with its KIND and SHAPE; a dependency shares a contract or says it shares none ──────────────────────────────────────────────
const bad682 = (p: Plan | unknown): ReturnType<typeof validatePlan> => validatePlan(p, ids);

test('#682 must-pass: an interface line with name + kind + shape (every kind) is accepted; prose lines without a name are ignored', () => {
  for (const kind of ['field', 'column', 'event', 'function', 'route', 'query', 'mutation']) {
    const p = good(); p.interfaces.A = `Notes for the dependents.\n${E('orders.status', kind, 'string')}`;
    assert.equal(bad682(p).ok, true, kind);
  }
  assert.deepEqual(interfaceEntries(good().interfaces.A).map((e) => [e.kind, e.shape, e.where]), [['column', "enum('open'|'shipped')", 'src/orders/order.ts'], ['event', '{ orderId: string }', 'new src/orders/events.ts']]);
});

test('#682 must-fail: a name with no kind (absent, unknown kind) is refused plan-interface-no-kind, naming the ticket, its dependents and the line', () => {
  for (const text of ['`orders.status` — shape: string; where: src/a.ts', '`orders.status` — kind: widget; shape: string; where: src/a.ts', '`orders.status` — kind: ; shape: string; where: src/a.ts']) {
    const p = good(); p.interfaces.A = text;
    const r = bad682(p);
    assert.deepEqual(codes(r), ['plan-interface-no-kind'], text);
    assert.match(r.reasons[0].detail, /interfaces\.A \(B build on it\)[^]*orders\.status[^]*no kind/);
  }
});

test('#682 must-fail: a name with no shape (absent, filler) is refused plan-interface-no-shape', () => {
  for (const text of ['`orders.status` — kind: column; where: src/a.ts', '`orders.status` — kind: column; shape:; where: src/a.ts', '`orders.status` — kind: column; shape: TBD; where: src/a.ts', '`orders.status` — kind: column; shape: 7; where: src/a.ts']) {
    const p = good(); p.interfaces.A = text;
    assert.deepEqual(codes(bad682(p)), ['plan-interface-no-shape'], text);
  }
  const both = good(); both.interfaces.A = '`orders.status`'; // a bare name: both are missing
  assert.deepEqual(codes(bad682(both)), ['plan-interface-no-kind', 'plan-interface-no-shape', 'plan-interface-no-where']);
  const second = good(); second.interfaces.A = `${E('a.b')}\n\`OrderCreated\``; // ONE incomplete line among complete ones is still refused
  assert.deepEqual(codes(bad682(second)), ['plan-interface-no-kind', 'plan-interface-no-shape', 'plan-interface-no-where']);
});

test('#682 must-fail: two names on one line is refused plan-interface-multi-name (one entry per line)', () => {
  const p = good(); p.interfaces.A = '`a.b` and `c.d` — kind: column; shape: string; where: src/a.ts';
  assert.deepEqual(codes(bad682(p)), ['plan-interface-multi-name']);
});

test('#682 must-pass: a dependency pair is covered by a contract naming both, or by noSharedBehaviour (either order)', () => {
  assert.equal(bad682(good()).ok, true); // A-B declared
  assert.equal(bad682(withContract()).ok, true); // A-B covered by c1 (A owns, B consumes)
  const rev = good(); rev.noSharedBehaviour = ['B-A']; assert.equal(bad682(rev).ok, true);
  const viaConsumers = good(); delete viaConsumers.noSharedBehaviour; viaConsumers.contracts = [{ id: 'c1', owner: 'C', must: 'does x', consumers: ['A', 'B'], trigger: { kind: 'state', name: 'x.state' } }]; // both are parties of one contract: they share it
  assert.equal(bad682(viaConsumers).ok, true);
  assert.equal(parsePlan(JSON.stringify(good())).noSharedBehaviour?.join(), 'A-B');
});

test('#682 must-fail: a dependency with no contract and no declaration is refused plan-contract-missing, naming the pair and both ways out', () => {
  const p = good(); delete p.noSharedBehaviour;
  const r = bad682(p);
  assert.deepEqual(codes(r), ['plan-contract-missing']);
  assert.match(r.reasons[0].detail, /^A-B: B depends on A and no contract names both[^]*"noSharedBehaviour": \["A-B"\]/);
  const other = withContract({ consumers: ['C'], trigger: { kind: 'state', name: 'x.state' } }); delete other.noSharedBehaviour; // a contract that does not name B does not cover A-B
  assert.deepEqual(codes(bad682(other)), ['plan-contract-missing']);
});

test('#682 must-fail: a declaration that is no dependency pair, or that a contract contradicts, is refused plan-no-shared-bad', () => {
  for (const entry of ['A-C', 'A', 'A-Z', 'A-A', 'B-C', '']) {
    const p = good(); p.noSharedBehaviour = ['A-B', entry];
    assert.ok(codes(bad682(p)).includes('plan-no-shared-bad') || entry === '', entry);
  }
  const contradict = withContract(); contradict.noSharedBehaviour = ['A-B'];
  const r = bad682(contradict);
  assert.deepEqual(codes(r), ['plan-no-shared-bad']);
  assert.match(r.reasons[0].detail, /contradicts a contract naming both A and B/);
  assert.ok(codes(bad682({ ...clone(good()), noSharedBehaviour: 'A-B' })).includes('plan-bad-json'));
  assert.ok(codes(bad682({ ...clone(good()), noSharedBehaviour: [7] })).includes('plan-bad-json'));
});

test('#682: a ticket id holding "-" still resolves its pair (NMC-5066-NMC-5067)', () => {
  const p: Plan = { version: 1, tickets: [{ id: 'NMC-1', title: 'one', spec: 's', specText: 'text of one', dependsOn: [] }, { id: 'NMC-2', title: 'two', spec: 's', specText: 'text of two', dependsOn: ['NMC-1'] }], interfaces: { 'NMC-1': E('x.y') }, noSharedBehaviour: ['NMC-1-NMC-2'] };
  assert.equal(validatePlan(p, ['NMC-1', 'NMC-2']).ok, true);
  assert.deepEqual(resolveDependencyPair('NMC-2-NMC-1', p), ['NMC-2', 'NMC-1']);
  assert.equal(resolveDependencyPair('NMC-1-NMC-3', p), null);
});

test('#682: applyPlan records noSharedBehaviour (strict reader round-trip); planHash covers it; a plan with none is unchanged', () => {
  const st = applyPlan(seatState(), good(), NOW);
  assert.deepEqual(st.noSharedBehaviour, ['A-B']);
  assert.deepEqual(parseState(JSON.parse(JSON.stringify(st))).noSharedBehaviour, ['A-B']);
  assert.equal(applyPlan(seatState(), withContract(), NOW).noSharedBehaviour, undefined);
  const other = good(); other.noSharedBehaviour = ['B-A'];
  assert.notEqual(planHash(other), planHash(good()));
  assert.throws(() => parseState({ ...JSON.parse(JSON.stringify(st)), noSharedBehaviour: [] }), /noSharedBehaviour/);
});

test('#682: the plan brief shows a FILLED interface entry and a FILLED contract, names kind / shape / noSharedBehaviour, and the example itself passes the check', () => {
  const b = renderPlanBrief(['A', 'B'], { run: 'r1' });
  assert.match(b, /A filled interface[^]*`parcels\.state` — kind: column; shape: enum/);
  assert.match(b, /A filled contract[^]*"must": "every path that sets parcels\.state/);
  assert.match(b, /kind: field\|column\|event\|function\|route\|query\|mutation/);
  assert.match(b, /"noSharedBehaviour": \["A-B"\]/);
  assert.match(b, /EVERY dependency needs one: for each pair of tickets joined by a dependency[^\n]*noSharedBehaviour/);
  const ex = /"interfaces": (\{ "NMC-1": ".*?" \})/.exec(b)![1];
  const iface = (JSON.parse(ex) as Record<string, string>)['NMC-1'];
  assert.equal(interfaceEntries(iface).filter((e) => e.kind && e.shape && e.where).length, 3, 'every line of the brief\'s example is a complete entry');
});

// the bench shape of host 2 attempt 3: 7 tickets in a chain, name-only interfaces, 0 contracts — what the plan agent wrote and what is refused now
const chain7 = (): Plan => {
  const t = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
  return { version: 1, tickets: t.map((id, i) => ({ id, title: `ticket ${id}`, spec: `linear:${id}`, specText: `Description of ${id}.\n- [ ] it works`, dependsOn: i ? [t[i - 1]] : [] })), interfaces: Object.fromEntries(t.slice(0, 6).map((id) => [id, `\`${id}.api\`, \`${id}Done\``])), contracts: [] };
};
const ids7 = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
test('#682 bench shape (7 tickets, chain): name-only interfaces + 0 contracts are refused per ticket and per pair; the filled plan passes', () => {
  const r = validatePlan(chain7(), ids7);
  assert.equal(r.ok, false);
  const c = r.reasons.map((x) => x.code);
  assert.equal(c.filter((x) => x === 'plan-interface-no-kind').length, 6, 'one bare line per depended-on ticket');
  assert.equal(c.filter((x) => x === 'plan-interface-no-shape').length, 6);
  assert.equal(c.filter((x) => x === 'plan-interface-multi-name').length, 6);
  assert.deepEqual(r.reasons.filter((x) => x.code === 'plan-contract-missing').map((x) => x.detail.split(':')[0]), ['T1-T2', 'T2-T3', 'T3-T4', 'T4-T5', 'T5-T6', 'T6-T7']);
  const fill = chain7();
  fill.interfaces = Object.fromEntries(ids7.slice(0, 6).map((id) => [id, `${E(`${id}.api`, 'function', '() => void')}\n${E(`${id}Done`, 'event', '{ ticket: string }')}`]));
  fill.contracts = [{ id: 'c1', owner: 'T1', must: 'every path of T1 emits T1Done through T1.api', consumers: ['T2'], trigger: { kind: 'state', name: 'x.state' } }];
  fill.noSharedBehaviour = ['T2-T3', 'T3-T4', 'T4-T5', 'T5-T6', 'T6-T7'];
  assert.deepEqual(validatePlan(fill, ids7).reasons, []);
  const half = clone(fill); half.noSharedBehaviour = ['T2-T3', 'T3-T4', 'T4-T5', 'T5-T6']; // T6-T7 left unsaid
  assert.deepEqual(validatePlan(half, ids7).reasons.map((x) => x.detail.split(':')[0]), ['T6-T7']);
});

test('#682 where: an entry with no where (absent, empty, `new` alone, a sentence, a guess without a path) is refused plan-interface-no-where, naming the line', () => {
  for (const where of [null, '', 'new', 'new ', 'the order entity', 'TBD', 'orders']) {
    const p = good(); p.interfaces.A = `\`orders.status\` — kind: column; shape: string${where === null ? '' : `; where: ${where}`}`;
    const r = bad682(p);
    assert.deepEqual(codes(r), ['plan-interface-no-where'], String(where));
    assert.match(r.reasons[0].detail, /interfaces\.A \(B build on it\)[^]*orders\.status[^]*no where/);
  }
  for (const where of ['src/orders/order.ts', 'src/orders/order.ts:42', 'src/orders/order.ts:40-60', 'new src/orders/events.ts', 'new: src/orders/events.ts', 'New libs/x/y.ts', 'schema.sql']) {
    const p = good(); p.interfaces.A = E('orders.status', 'column', 'string', where);
    assert.equal(bad682(p).ok, true, where);
  }
  assert.equal(isWhere('new'), false);
});

test('#682 where: a shape holding `;` keeps its text and the where after it is read', () => {
  const [e] = interfaceEntries('`OrderCreated` — kind: event; shape: { id: string; at: ISO date }; where: new src/o.ts');
  assert.deepEqual([e.shape, e.where], ['{ id: string; at: ISO date }', 'new src/o.ts']);
});

test('#682 brief: it tells the agent to READ the code the tickets name before writing interfaces, and names where', () => {
  const b = renderPlanBrief(['A', 'B'], { run: 'r1' });
  assert.match(b, /THEN READ THE CODE the tickets name[^\n]*BEFORE you write any interface/);
  assert.match(b, /where: <the path of the existing code it extends, or new <module path>>/);
  assert.match(b, /Code to READ: the target repository is your working directory/);
});

test('#682 brief: each checked-out repository is rendered with its path (a 2-repo run renders 2 paths); the brief is deterministic', () => {
  const co = [{ repo: 'mobile-club/monorepo-loop', path: '/h/fanout/r1/plan-src/mobile-club__monorepo-loop' }, { repo: 'mobile-club/next-api', path: '/h/fanout/r1/plan-src/mobile-club__next-api' }];
  const b = renderPlanBrief(['A', 'B'], { run: 'r1', checkouts: co });
  assert.match(b, /Code to READ \(the target repositories, checked out for you, read-only\):\n- mobile-club\/monorepo-loop → \/h\/fanout\/r1\/plan-src\/mobile-club__monorepo-loop\n- mobile-club\/next-api → \/h\/fanout\/r1\/plan-src\/mobile-club__next-api\n/);
  assert.equal((b.match(/→ \//g) ?? []).length, 2);
  assert.doesNotMatch(b, /is your working directory/);
  assert.equal(renderPlanBrief(['A', 'B'], { run: 'r1', checkouts: co }), b);
  assert.match(renderPlanBrief(['A'], { run: 'r1', checkouts: [co[0]] }), /the target repository, checked out for you/);
});

// ── Rule 2 — a cross-ticket contract names its trigger ──────────────────────────────────────────────────────────
const reasonsOf = (raw: unknown): Array<{ code: string; detail: string }> => validatePlan(raw, ids).reasons;
test('Rule 2 must-fail: a contract with no trigger is refused plan-contract-no-trigger, naming the contract and the fix', () => {
  const p = clone(withContract()) as { contracts: Array<Record<string, unknown>> }; delete p.contracts[0].trigger;
  const r = reasonsOf(p);
  assert.deepEqual(r.map((x) => x.code), ['plan-contract-no-trigger']);
  assert.match(r[0].detail, /^contract c1: no trigger — what sets it off\? add "trigger":\{"kind":"state"/);
  for (const bad of [null, 'state', {}, { kind: 'cron', name: 'x' }, { kind: 'state', name: '' }, { kind: 'state', name: 'two\nlines' }, { kind: 'state', name: 'x', emitters: ['a.ts:1'] }, { kind: 'state', name: 'x', extra: 1 }]) {
    const q = clone(withContract()) as { contracts: Array<Record<string, unknown>> }; q.contracts[0].trigger = bad;
    assert.deepEqual(codes(validatePlan(q, ids)), ['plan-contract-no-trigger'], JSON.stringify(bad));
  }
});
test('Rule 2 must-fail: an event trigger with no emitters, or an emitter that is not <path>:<line> / new <path>, is refused plan-contract-no-emitters naming the contract and the event', () => {
  for (const emitters of [undefined, [], ['parcel.service.ts'], ['a.ts:0'], ['a.ts:x'], [3], 'a.ts:1']) {
    const r = reasonsOf(withContract({ trigger: { kind: 'event', name: 'ParcelReturnedToSender', ...(emitters !== undefined ? { emitters: emitters as never } : {}) } }));
    assert.deepEqual(r.map((x) => x.code), ['plan-contract-no-emitters'], JSON.stringify(emitters));
    assert.match(r[0].detail, /^contract c1: /);
    assert.match(r[0].detail, /ParcelReturnedToSender/);
  }
});
test('Rule 2 must-pass: a state trigger, or an event listing its emitters (file:line, or new <path>), is a valid plan; the trigger is in the hash, the state and the contracts brief', () => {
  const st = withContract({ trigger: { kind: 'state', name: 'parcels.state = returned_to_sender' } });
  const ev = withContract({ trigger: { kind: 'event', name: 'ParcelReturnedToSender', emitters: ['src/parcel/parcel.service.ts:1787', 'new src/parcel/events.ts'] } });
  assert.equal(validatePlan(st, ids).ok, true); assert.equal(validatePlan(ev, ids).ok, true);
  assert.notEqual(planHash(st), planHash(ev), 'the trigger is part of the plan hash');
  const applied = applyPlan(seatState(), ev, NOW);
  assert.deepEqual(applied.contracts![0].trigger, ev.contracts![0].trigger);
  assert.deepEqual(parseState(JSON.parse(JSON.stringify(applied))).contracts, applied.contracts, 'strict reader round-trip');
  assert.match(renderContracts(applied, 'B'), /trigger: event ParcelReturnedToSender \(emitted today at src\/parcel\/parcel\.service\.ts:1787, new src\/parcel\/events\.ts/);
  assert.match(renderPlanBrief(['A', 'B'], { run: 'r1' }), /PREFER a state[^\n]*list every place that emits it TODAY/);
  assert.throws(() => parseState({ ...JSON.parse(JSON.stringify(applied)), contracts: [{ ...applied.contracts![0], trigger: { kind: 'event', name: 'E', emitters: ['nope'] } }] }), /emitters/);
  const old = JSON.parse(JSON.stringify(applied)); delete old.contracts[0].trigger;
  assert.equal(parseState(old).contracts![0].trigger, undefined, 'a state written before Rule 2 loads as it was');
});

// ── #708 R-B — a contract may carry `scope` and `trigger.read` ──────────────────────────────────────────────────
test('R-B must-pass: `scope` and `trigger.read` are accepted, hashed, copied into the state, shown in the contracts brief and the plan brief asks for both; a plan without them is what it was', () => {
  const plain = withContract({ trigger: { kind: 'state', name: 'parcels.state = returned_to_sender' } });
  const full = withContract({ trigger: { kind: 'state', name: 'parcels.state = returned_to_sender', read: 'ParcelState\\.ReturnedToSender' }, scope: 'stock/supplier parcels of a B2B order, not MON/BEA/ENV' });
  assert.equal(validatePlan(full, ids).ok, true);
  assert.notEqual(planHash(full), planHash(plain), 'scope + read are part of the plan hash');
  assert.notEqual(planHash(full), planHash(withContract({ trigger: full.contracts![0].trigger })), 'the scope alone changes the hash');
  assert.notEqual(planHash(full), planHash(withContract({ trigger: { kind: 'state', name: 'parcels.state = returned_to_sender' }, scope: full.contracts![0].scope })), 'the read alone changes the hash');
  const applied = applyPlan(seatState(), full, NOW);
  assert.equal(applied.contracts![0].scope, full.contracts![0].scope);
  assert.equal(applied.contracts![0].trigger!.read, 'ParcelState\\.ReturnedToSender');
  assert.deepEqual(parseState(JSON.parse(JSON.stringify(applied))).contracts, applied.contracts, 'strict reader round-trip');
  assert.match(renderContracts(applied, 'B'), /scope: stock\/supplier parcels of a B2B order, not MON\/BEA\/ENV — trigger: state parcels\.state = returned_to_sender \(a consumer's code must read it: \/ParcelState\\\.ReturnedToSender\/\)/);
  assert.equal(applyPlan(seatState(), plain, NOW).contracts![0].scope, undefined);
  assert.doesNotMatch(renderContracts(applyPlan(seatState(), plain, NOW), 'B'), /scope:|must read it/);
  assert.match(renderPlanBrief(['A', 'B'], { run: 'r1' }), /ALSO give `scope` \(the entities it covers[^\n]*\) and `trigger\.read` \(a regexp the consumer's code must contain/);
});
test('R-B must-fail: a `trigger.read` that is not a valid regexp / is blank / too long, or a `scope` that is blank or not one printable line, is refused naming the contract', () => {
  const bad = (c: Partial<PlanContract>): PlanReason[] => validatePlan(withContract(c), ids).reasons;
  const r1 = bad({ trigger: { kind: 'state', name: 'x.state', read: '(' } });
  assert.deepEqual(r1.map((r) => r.code), ['plan-contract-no-trigger']); assert.match(r1[0].detail, /contract c1: trigger\.read must be a valid regular expression/);
  assert.deepEqual(bad({ trigger: { kind: 'state', name: 'x.state', read: '  ' } }).map((r) => r.code), ['plan-contract-no-trigger']);
  assert.deepEqual(bad({ trigger: { kind: 'state', name: 'x.state', read: 'a'.repeat(201) } }).map((r) => r.code), ['plan-contract-no-trigger']);
  assert.deepEqual(bad({ scope: '   ' }).map((r) => r.code), ['plan-free-text']);
  assert.deepEqual(bad({ scope: 'two\nlines' }).map((r) => r.code), ['plan-free-text']);
  assert.deepEqual(bad({ scope: 'x'.repeat(601) }).map((r) => r.code), ['plan-free-text']);
  const j = JSON.stringify({ ...clone(withContract()), contracts: [{ ...withContract().contracts![0], trigger: { kind: 'state', name: 'x.state', read: 5 } }] });
  assert.deepEqual(validatePlan(j, ids).reasons.map((r) => r.code), ['plan-contract-no-trigger']);
});

// ── #720: a `where` the agent obviously meant is read, not refused on its wording ───────────────────────────────
const RUN2_LINE = 'new resolver src/modules/parcel/returned-to-sender-digest.resolver.ts'; // NMC-3507 run 2 (v0.5.402): the line that ended the run

test('#720 normaliseWhere: the run-2 line becomes `new <path>`; prose holding ONE repo path becomes `<path>` or `new <path>`', () => {
  assert.equal(normaliseWhere(RUN2_LINE), 'new src/modules/parcel/returned-to-sender-digest.resolver.ts');
  assert.equal(normaliseWhere('new method of ParcelService in src/modules/parcel/parcel.service.ts'), 'new src/modules/parcel/parcel.service.ts');
  assert.equal(normaliseWhere('the parcel resolver, src/modules/parcel/parcel.resolver.ts:40-60.'), 'src/modules/parcel/parcel.resolver.ts:40-60');
  assert.equal(normaliseWhere('New resolver `packages/api-v2/src/a.resolver.ts`'), 'new packages/api-v2/src/a.resolver.ts');
  assert.equal(normaliseWhere('extends apps/web/lib/parcel.rb (ParcelState)'), 'apps/web/lib/parcel.rb');
  assert.equal(normaliseWhere('new resolver in src/a.ts and/or its spec, i.e. src/a.ts:12'), 'new src/a.ts', 'the same file twice (one with a :line) is ONE path; `and/or` and `i.e.` are no path');
});

test('#720 normaliseWhere: a value that is already a path / `new <path>` is returned as written (nothing to log)', () => {
  for (const w of ['src/orders/order.ts', 'src/orders/order.ts:42', 'new src/orders/events.ts', 'new: src/orders/events.ts', 'New libs/x/y.ts', 'schema.sql']) assert.equal(normaliseWhere(w), w);
});

test('#720 normaliseWhere: NO path → null (a sentence, a name, `new` alone, a bare word, a url)', () => {
  for (const w of ['', 'new', 'new resolver in the parcel module', 'the order entity', 'TBD', 'orders', 'see https://example.com/a/b', 'and/or both']) assert.equal(normaliseWhere(w), null, w);
});

test('#720 normaliseWhere: TWO or more paths → null (which one is the name\'s home?)', () => {
  assert.equal(normaliseWhere('new Hasura migration in src/db/a.sql, mapped in src/db/b.ts'), null);
  assert.equal(normaliseWhere('src/a.ts or packages/b/c.ts'), null);
});

test('#720 repoPathsIn: a token with a `/` that exists in the tree is a path; a bare word is never one (a dir named `test` is no path)', () => {
  const exists = (p: string): boolean => ['lib/core', 'test'].includes(p);
  assert.deepEqual(repoPathsIn('new test helper in lib/core', exists), ['lib/core']);
  assert.deepEqual(repoPathsIn('new test helper in lib/other', exists), []);
  assert.equal(normaliseWhere('new module lib/core', exists), 'new lib/core');
  assert.equal(normaliseWhere('new module lib/core'), null, 'without the tree, `lib/core` is no repo path');
});

test('#720 validatePlan: the run-2 plan is ok, the recorded interface holds the canonical where, and `normalised` says what was rewritten (field, from, to)', () => {
  const p = good(); p.interfaces.A = `${E('orders.status', 'column', 'string', RUN2_LINE)}\n${E('OrderCreated', 'event', '{ orderId: string }', 'new src/orders/events.ts')}`;
  const r = validatePlan(p, ids);
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.deepEqual(r.normalised, [{ field: 'interfaces.A `orders.status` where', from: RUN2_LINE, to: 'new src/modules/parcel/returned-to-sender-digest.resolver.ts' }]);
  assert.match(r.plan!.interfaces.A, /where: new src\/modules\/parcel\/returned-to-sender-digest\.resolver\.ts\n/);
  assert.doesNotMatch(r.plan!.interfaces.A, /new resolver/);
  assert.notEqual(planHash(r.plan!), planHash(good()));
  assert.deepEqual(validatePlan(good(), ids).normalised, [], 'a plan already in canonical form says nothing');
  assert.equal(applyPlan(seatState(), r.plan!, NOW).loopPlan?.attempts, 1, 'the re-check inside applyPlan accepts the recorded form');
});

test('#720 validatePlan: a where in backticks is read too (the path is not a second name once rewritten)', () => {
  const p = good(); p.interfaces.A = '`orders.status` — kind: column; shape: string; where: new resolver `src/orders/order.resolver.ts`';
  const r = validatePlan(p, ids);
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.match(r.plan!.interfaces.A, /where: new src\/orders\/order\.resolver\.ts$/);
});

test('#720 validatePlan: 0 and 2 paths are refused naming the field and the VALUE RECEIVED; a fixed line is no longer listed', () => {
  const p = good(); p.interfaces.A = [E('a.one', 'column', 'string', 'new resolver in the parcel module'), E('a.two', 'column', 'string', 'new migration in src/db/a.sql, mapped in src/db/b.ts'), E('a.three', 'column', 'string', 'new resolver src/ok.ts')].join('\n');
  const r = validatePlan(p, ids);
  assert.deepEqual(codes(r), ['plan-interface-no-where', 'plan-interface-no-where']);
  assert.match(r.reasons[0].detail, /interfaces\.A[^]*a\.one[^]*where received: "new resolver in the parcel module"; no repo path in it/);
  assert.match(r.reasons[1].detail, /a\.two[^]*where received: "new migration in src\/db\/a\.sql, mapped in src\/db\/b\.ts"; 2 repo paths in it \(src\/db\/a\.sql, src\/db\/b\.ts\)/);
  assert.equal(r.reasons.some((x) => /a\.three/.test(x.detail)), false);
  const absent = good(); absent.interfaces.A = '`a.one` — kind: column; shape: string';
  assert.match(validatePlan(absent, ids).reasons.find((x) => x.code === 'plan-interface-no-where')!.detail, /where received: \(absent\)/);
});

test('#720 validatePlan: kind and shape refusals quote the value received too', () => {
  const p = good(); p.interfaces.A = '`a.one` — kind: widget; shape: TBD; where: src/a.ts';
  const r = validatePlan(p, ids);
  assert.match(r.reasons.find((x) => x.code === 'plan-interface-no-kind')!.detail, /kind received: "widget"/);
  assert.match(r.reasons.find((x) => x.code === 'plan-interface-no-shape')!.detail, /shape received: "TBD"/);
});

test('#720 normaliseEmitter: `new <words> <path>` → `new <path>` (line dropped); a plain emitter, two paths or none are returned as written', () => {
  assert.equal(normaliseEmitter('new emitter src/orders/shipped.emitter.ts:12'), 'new src/orders/shipped.emitter.ts');
  assert.equal(normaliseEmitter('New  src/a.ts'), 'new src/a.ts');
  for (const x of ['src/orders/order.ts:40', 'new src/a.ts', 'new bus src/a.ts and src/b.ts', 'the order service']) assert.equal(normaliseEmitter(x), x);
});

test('#720 validatePlan: an event contract whose emitter reads `new <word> <path>` is accepted and recorded as `new <path>`; none / two paths stay refused', () => {
  const mk = (...emitters: string[]): Plan => { const p = good(); p.noSharedBehaviour = undefined; p.contracts = [{ id: 'c1', owner: 'A', must: 'every path sets the status through the service', consumers: ['B'], trigger: { kind: 'event', name: 'OrderShipped', emitters } }]; return p; };
  const ok = validatePlan(mk('new emitter src/orders/shipped.emitter.ts', 'src/orders/order.ts:40'), ids);
  assert.equal(ok.ok, true, JSON.stringify(ok.reasons));
  assert.deepEqual(ok.plan!.contracts![0].trigger.emitters, ['new src/orders/shipped.emitter.ts', 'src/orders/order.ts:40']);
  assert.deepEqual(ok.normalised.map((x) => [x.from, x.to]), [['new emitter src/orders/shipped.emitter.ts', 'new src/orders/shipped.emitter.ts']]);
  for (const bad of [['the order service'], ['new bus src/a.ts and src/b.ts']]) assert.deepEqual(codes(validatePlan(mk(...bad), ids)), ['plan-contract-no-emitters'], bad.join());
});

// ── #720 (coordinator's second ask): the other refusals whose intent is unambiguous ───────────────────────────────
test('#720 ticket ids in another case are the run\'s ticket (tickets, dependsOn, interface keys, contract owner / consumers) — logged; an unknown id stays refused', () => {
  const p = good(); p.noSharedBehaviour = undefined;
  p.tickets = p.tickets.map((t) => ({ ...t, id: t.id.toLowerCase(), dependsOn: t.dependsOn.map((d) => d.toLowerCase()) }));
  p.interfaces = { a: p.interfaces.A };
  p.contracts = [{ id: 'c1', owner: 'a', must: 'every path sets the status through the service', consumers: ['b'], trigger: { kind: 'state', name: 'orders.status' } }];
  const r = validatePlan(p, ids);
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.deepEqual(r.plan!.tickets.map((t) => t.id), ['A', 'B', 'C']);
  assert.deepEqual(r.plan!.tickets[1].dependsOn, ['A']);
  assert.deepEqual(Object.keys(r.plan!.interfaces), ['A']);
  assert.deepEqual([r.plan!.contracts![0].owner, r.plan!.contracts![0].consumers], ['A', ['B']]);
  assert.ok(['tickets[0].id', 'tickets[1].dependsOn[0]', 'interfaces.a', 'contracts[0].owner', 'contracts[0].consumers[0]'].every((f) => r.normalised.some((n) => n.field === f)));
  const unknown = good(); unknown.tickets[2].id = 'zz';
  assert.deepEqual(codes(validatePlan(unknown, ids)), ['plan-ticket-missing', 'plan-ticket-unknown']);
  assert.deepEqual(validatePlan(JSON.stringify(good()), ids).normalised, []);
});

test('#720 a ticket id that matches TWO of the run\'s ids by case is not guessed; an exact match is never rewritten', () => {
  const two = ['Ab', 'aB'];
  const p = good(); p.tickets = [{ ...good().tickets[0], id: 'AB' }, { ...good().tickets[0], id: 'Ab' }]; p.interfaces = {}; p.noSharedBehaviour = undefined;
  const r = validatePlan(p, two);
  assert.equal(r.normalised.some((n) => n.from === 'AB'), false);
  assert.ok(codes(r).includes('plan-ticket-unknown'));
  assert.equal(r.normalised.some((n) => n.from === 'Ab'), false);
});

test('#720 canonicalKind: a plural or a known alias names a kind; a kind, a case variant and a stranger are left alone', () => {
  for (const [w, k] of [['columns', 'column'], ['Events', 'event'], ['method', 'function'], ['methods', 'function'], ['endpoint', 'route'], ['attribute', 'field'], ['property', 'field']] as const) assert.equal(canonicalKind(w), k, w);
  for (const w of ['column', 'Column', 'widget', 'table', 'class']) assert.equal(canonicalKind(w), null, w);
});

test('#720 validatePlan: `kind: columns` / `kind: method` is read as column / function, recorded, logged; `kind: widget` is still refused', () => {
  const p = good(); p.interfaces.A = [E('orders.status', 'columns'), E('OrderCreated', 'method', '() => void'), E('x.y', 'Endpoint', 'string', 'src/x.ts')].join('\n');
  const r = validatePlan(p, ids);
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.deepEqual(interfaceEntries(r.plan!.interfaces.A).map((e) => e.kind), ['column', 'function', 'route']);
  assert.deepEqual(r.normalised.map((n) => [n.field, n.from, n.to]), [['interfaces.A `orders.status` kind', 'columns', 'column'], ['interfaces.A `OrderCreated` kind', 'method', 'function'], ['interfaces.A `x.y` kind', 'Endpoint', 'route']]);
  const bad = good(); bad.interfaces.A = E('orders.status', 'widget');
  assert.deepEqual(codes(validatePlan(bad, ids)), ['plan-interface-no-kind']);
  assert.deepEqual(validatePlan(good(), ids).normalised, []);
});

test('#720 normaliseEmitter: `path#L42` → `path:42`, `path#L10-L20` → `path:10-20` (an anchor with no line stays refused)', () => {
  assert.equal(normaliseEmitter('src/orders/order.ts#L42'), 'src/orders/order.ts:42');
  assert.equal(normaliseEmitter('src/orders/order.ts#L10-L20'), 'src/orders/order.ts:10-20');
  assert.equal(normaliseEmitter('src/orders/order.ts#section'), 'src/orders/order.ts#section');
  const mk = (...emitters: string[]): Plan => { const p = good(); p.noSharedBehaviour = undefined; p.contracts = [{ id: 'c1', owner: 'A', must: 'every path sets the status through the service', consumers: ['B'], trigger: { kind: 'event', name: 'OrderShipped', emitters } }]; return p; };
  const r = validatePlan(mk('src/orders/order.ts#L40', 'src/a.ts#L1-L3'), ids);
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.deepEqual(r.plan!.contracts![0].trigger.emitters, ['src/orders/order.ts:40', 'src/a.ts:1-3']);
  assert.equal(r.normalised.length, 2);
  assert.deepEqual(codes(validatePlan(mk('src/orders/order.ts#section'), ids)), ['plan-contract-no-emitters']);
});

test('#720 validatePlan: `"version": "1"` is version 1, logged; any other version is refused', () => {
  for (const v of ['1', ' 1 ', '1.0']) {
    const r = validatePlan({ ...good(), version: v }, ids);
    assert.equal(r.ok, true, v);
    assert.deepEqual(r.normalised.map((n) => [n.field, n.to]), [['version', '1']]);
    assert.equal(r.plan!.version, 1);
  }
  for (const v of ['2', 'one', '', '11', 2, null]) assert.deepEqual(codes(validatePlan({ ...good(), version: v }, ids)), ['plan-bad-json'], String(v));
});
