// #604 / #723 — the plan CHECK: a strict OBJECT (one Zod schema) in two passes. SHAPE: every field typed, an unknown key refused, each refusal with its JSON path, the rule and the value received.
// MEANING: pure functions over (plan, ctx) — the run's tickets + a snapshot of the base tree. Every check has a pass and a fail arm, table-driven. Mutants: scripts/e2e-fanout-plan.mjs.
import { renderContracts } from './fanout-contracts.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLAN_REASON_CODES, PlanError, PlanSchema, applyPlan, checkContracts, checkInterfaces, checkPairs, checkPlan, checkTickets, checkWhere, dependsTransitively, isExactName, normaliseTicketCase, parsePlan, parseShape, planHash, planJsonSchemaText, resolveDependencyPair, planTreeOf, validatePlan, type Plan, type PlanContract, type PlanCtx, type PlanNormalisation, type PlanReasonCode } from './fanout-plan.ts';
import { InterfaceEntrySchema, renderInterfaceEntries } from './fanout-plan-schema.ts';
import { planAgentName, renderPlanBrief } from './fanout-plan-brief.ts';
import { roleOfName } from './fleet-roles.ts';
import { SeatRefusal, addDecision, newState, parseState, planMissing, readyTickets, type FanoutState } from './fanout-state.ts';

const NOW = '2026-11-25T10:00:00.000Z';
const ids = ['A', 'B', 'C'];
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const codes = (r: { reasons: Array<{ code: PlanReasonCode }> }): PlanReasonCode[] => r.reasons.map((x) => x.code);
const seatState = (): FanoutState => newState('r1', { now: NOW, switches: { seatRecords: 'on' } });

/** A Kotlin / Android tree: the root directory is `app/`, never `src/` — nothing in the check may guess a layout. */
export const KOTLIN_FILES = ['app/src/main/kotlin/orders/Order.kt', 'app/src/main/kotlin/orders/OrderService.kt', 'app/src/main/kotlin/orders/Orders.sql', 'build.gradle.kts', 'README.md'];
const LINES: Record<string, number> = { 'app/src/main/kotlin/orders/OrderService.kt': 120 };
export const kotlinTree = () => planTreeOf(KOTLIN_FILES, (p) => LINES[p] ?? null);
const ctx = (over: Partial<PlanCtx> = {}): PlanCtx => ({ tickets: ids, tree: kotlinTree(), ...over });
const E = (name: string, kind = 'column', where = { path: 'app/src/main/kotlin/orders/Order.kt', new: false }, shape = 'string') => ({ name, kind, shape, where }) as Plan['interfaces'][string][number];

const good = (): Plan => ({
  version: 1,
  tickets: [
    { id: 'A', title: 'orders table', spec: 'ledger #1 §A', specText: 'The orders table.\n\n## Acceptance criteria\n- [ ] has a status column', dependsOn: [] },
    { id: 'B', title: 'orders API', spec: 'ledger #1 §B', specText: 'The orders API, built on the table.', dependsOn: ['A'] },
    { id: 'C', title: 'unrelated', spec: 'ledger #1 §C', specText: 'Something unrelated to the orders.', dependsOn: [] },
  ],
  interfaces: { A: [E('orders.status', 'column', { path: 'app/src/main/kotlin/orders/Order.kt', new: false }, "enum('open'|'shipped')"), E('OrderCreated', 'event', { path: 'app/src/main/kotlin/orders/OrderEvents.kt', new: true }, '{ orderId: string }')] },
  noSharedBehaviour: ['A-B'],
});
const withContract = (c: Partial<PlanContract> = {}): Plan => {
  const p = good();
  p.contracts = [{ id: 'c1', owner: 'A', must: 'every path that sets the status dispatches OrderCreated through one function', consumers: ['B'], trigger: { kind: 'state', name: 'orders.status', read: ['OrderCreated'] }, ...c }];
  delete p.noSharedBehaviour;
  if (!p.contracts[0].consumers.includes('B') && p.contracts[0].owner !== 'B') p.noSharedBehaviour = ['A-B'];
  return p;
};
const withEvent = (emitters: Array<{ path: string; line: number }>): Plan => withContract({ trigger: { kind: 'event', name: 'OrderCreated', emitters, read: ['OrderCreated'] } });

// ── pass: a plan in the object form ─────────────────────────────────────────────────────────────────────────────────────────────
test('must-pass: a complete plan is ok, in both forms (object and JSON text), against the Kotlin tree', () => {
  assert.deepEqual(checkPlan(good(), ctx()), { ok: true, reasons: [] });
  assert.equal(validatePlan(good(), ctx()).ok, true);
  assert.equal(validatePlan(JSON.stringify(good()), ctx()).ok, true);
  assert.deepEqual(parsePlan(JSON.stringify(good())).tickets.map((t) => t.id), ids);
  assert.equal(validatePlan(good(), { tickets: ids }).ok, true, 'no snapshot: the tree checks are not run, the rest is');
});

// ── the SHAPE: one strict schema; the JSON path, the rule and the value received ────────────────────────────────────────────────────
interface Fail { name: string; plan: () => unknown; code: PlanReasonCode; path?: string; has?: RegExp; tickets?: string[]; tree?: boolean }
const mut = (f: (p: Plan) => void, base: () => Plan = good) => () => { const p = clone(base()); f(p); return p; };
const SHAPE_FAILS: Fail[] = [
  { name: 'not JSON', plan: () => 'nope', code: 'plan-bad-json', has: /not JSON/ },
  { name: 'not an object', plan: () => [1], code: 'plan-bad-json' },
  { name: 'wrong version', plan: mut((p) => { (p as { version: number }).version = 2; }), code: 'plan-bad-shape', path: 'version', has: /received: 2/ },
  { name: 'a key at the top (a decision, a note)', plan: () => ({ ...good(), notes: 'wait for A' }), code: 'plan-free-text', path: 'notes', has: /unknown key "notes"[^]*received: "wait for A"/ },
  { name: 'a key on a ticket', plan: mut((p) => { (p.tickets[0] as Record<string, unknown>).order = 1; }), code: 'plan-free-text', path: 'tickets[0].order' },
  { name: 'a key on an interface entry', plan: mut((p) => { (p.interfaces.A[0] as Record<string, unknown>).note = 'x'; }), code: 'plan-free-text', path: 'interfaces.A[0].note' },
  { name: 'a key on a where', plan: mut((p) => { (p.interfaces.A[0].where as Record<string, unknown>).line = 3; }), code: 'plan-free-text', path: 'interfaces.A[0].where.line' },
  { name: 'a key on a contract', plan: () => { const p = clone(withContract()) as { contracts: Array<Record<string, unknown>> }; p.contracts[0].note = 'x'; return p; }, code: 'plan-free-text', path: 'contracts[0].note' },
  { name: 'a key on a trigger', plan: () => { const p = clone(withContract()) as { contracts: Array<{ trigger: Record<string, unknown> }> }; p.contracts[0].trigger.why = 'x'; return p; }, code: 'plan-free-text', path: 'contracts[0].trigger.why' },
  { name: 'a key on an emitter', plan: () => { const p = clone(withEvent([{ path: 'a.kt', line: 1 }])) as { contracts: Array<{ trigger: { emitters: Array<Record<string, unknown>> } }> }; p.contracts[0].trigger.emitters[0].new = true; return p; }, code: 'plan-free-text', path: 'contracts[0].trigger.emitters[0].new' },
  { name: 'an over-long title', plan: mut((p) => { p.tickets[0].title = 'x'.repeat(121); }), code: 'plan-bad-shape', path: 'tickets[0].title' },
  { name: 'a multi-line spec', plan: mut((p) => { p.tickets[0].spec = 'a\nb'; }), code: 'plan-bad-shape', path: 'tickets[0].spec' },
  { name: 'an empty specText', plan: mut((p) => { p.tickets[0].specText = ''; }), code: 'plan-spec-text-missing', path: 'tickets[0].specText' },
  { name: 'a blank specText', plan: mut((p) => { p.tickets[0].specText = '  \n '; }), code: 'plan-spec-text-missing', path: 'tickets[0].specText' },
  { name: 'an absent specText', plan: mut((p) => { delete (p.tickets[0] as Partial<typeof p.tickets[0]>).specText; }), code: 'plan-spec-text-missing', path: 'tickets[0].specText', has: /received: \(absent\)/ },
  { name: 'an interface written as TEXT (the old form)', plan: () => ({ ...good(), interfaces: { A: '`orders.status` — kind: column; shape: string; where: src/a.ts' } }), code: 'plan-bad-shape', path: 'interfaces.A', has: /LIST of entries/ },
  { name: 'an unknown kind', plan: mut((p) => { (p.interfaces.A[0] as { kind: string }).kind = 'widget'; }), code: 'plan-interface-no-kind', path: 'interfaces.A[0].kind', has: /received: "widget"/ },
  { name: 'an absent kind', plan: mut((p) => { delete (p.interfaces.A[0] as Partial<typeof p.interfaces.A[0]>).kind; }), code: 'plan-interface-no-kind', path: 'interfaces.A[0].kind' },
  { name: 'a filler shape', plan: mut((p) => { p.interfaces.A[0].shape = 'TBD'; }), code: 'plan-interface-no-shape', path: 'interfaces.A[0].shape', has: /received: "TBD"/ },
  { name: 'an absent shape', plan: mut((p) => { delete (p.interfaces.A[0] as Partial<typeof p.interfaces.A[0]>).shape; }), code: 'plan-interface-no-shape', path: 'interfaces.A[0].shape' },
  { name: 'an absent where', plan: mut((p) => { delete (p.interfaces.A[0] as Partial<typeof p.interfaces.A[0]>).where; }), code: 'plan-interface-no-where', path: 'interfaces.A[0].where' },
  { name: 'a where.path that is a sentence-less absolute path', plan: mut((p) => { p.interfaces.A[0].where.path = '/etc/passwd'; }), code: 'plan-interface-no-where', path: 'interfaces.A[0].where.path', has: /received: "\/etc\/passwd"/ },
  { name: 'a where.path with ..', plan: mut((p) => { p.interfaces.A[0].where.path = 'app/../x.kt'; }), code: 'plan-interface-no-where', path: 'interfaces.A[0].where.path' },
  { name: 'a where.new that is not a boolean', plan: mut((p) => { (p.interfaces.A[0].where as { new: unknown }).new = 'yes'; }), code: 'plan-interface-no-where', path: 'interfaces.A[0].where.new' },
  { name: 'a name that is a sentence', plan: mut((p) => { p.interfaces.A[0].name = 'do not start A until B is merged'; }), code: 'plan-interface-bad-name', path: 'interfaces.A[0].name' },
  { name: 'a name that is a placeholder', plan: mut((p) => { p.interfaces.A[0].name = 'tbd'; }), code: 'plan-interface-bad-name', path: 'interfaces.A[0].name' },
  { name: 'an empty list of entries', plan: mut((p) => { p.interfaces.A = []; }), code: 'plan-bad-shape', path: 'interfaces.A' },
  { name: 'an empty must', plan: () => withContract({ must: '  ' }), code: 'plan-contract-empty', path: 'contracts[0].must' },
  { name: 'no consumer', plan: () => withContract({ consumers: [] }), code: 'plan-contract-empty', path: 'contracts[0].consumers' },
  { name: 'a bad contract id', plan: () => withContract({ id: 'a b' }), code: 'plan-bad-shape', path: 'contracts[0].id' },
  { name: 'a contract with no trigger', plan: () => { const p = clone(withContract()) as { contracts: Array<Record<string, unknown>> }; delete p.contracts[0].trigger; return p; }, code: 'plan-contract-no-trigger', path: 'contracts[0].trigger', has: /"kind":"state"/ },
  { name: 'a trigger of another kind', plan: () => withContract({ trigger: { kind: 'cron', name: 'x' } as never }), code: 'plan-contract-no-trigger', path: 'contracts[0].trigger.kind' },
  { name: 'an event trigger with no emitter', plan: () => withEvent([]), code: 'plan-contract-no-emitters', path: 'contracts[0].trigger.emitters' },
  { name: 'an emitter line 0', plan: () => withEvent([{ path: 'app/src/main/kotlin/orders/OrderService.kt', line: 0 }]), code: 'plan-contract-no-emitters', path: 'contracts[0].trigger.emitters[0].line', has: /received: 0/ },
  { name: 'an emitter with no line', plan: () => withEvent([{ path: 'app/src/main/kotlin/orders/OrderService.kt' } as never]), code: 'plan-contract-no-emitters', path: 'contracts[0].trigger.emitters[0].line', has: /received: \(absent\)/ },
  { name: 'an emitter as the old string', plan: () => withEvent(['app/a.kt:12' as never]), code: 'plan-contract-no-emitters', path: 'contracts[0].trigger.emitters[0]' },
  { name: 'a read that is a regexp STRING, not a list of symbols', plan: () => withContract({ trigger: { kind: 'state', name: 'x', read: 'A|B' as never } }), code: 'plan-contract-no-trigger', path: 'contracts[0].trigger.read' },
  { name: 'a read symbol that is a pattern with a space', plan: () => withContract({ trigger: { kind: 'state', name: 'x', read: ['a b'] } }), code: 'plan-contract-no-trigger', path: 'contracts[0].trigger.read[0]' },
  { name: 'contracts that are not a list', plan: () => ({ ...good(), contracts: 'x' }), code: 'plan-bad-shape', path: 'contracts' },
  { name: 'noSharedBehaviour that is not a list', plan: () => ({ ...good(), noSharedBehaviour: 'A-B' }), code: 'plan-bad-shape', path: 'noSharedBehaviour' },
];
for (const f of SHAPE_FAILS) {
  test(`shape must-fail: ${f.name} → ${f.code} at ${f.path ?? '(plan)'}`, () => {
    const r = validatePlan(f.plan(), ctx());
    assert.equal(r.ok, false);
    const hit = r.reasons.find((x) => x.code === f.code && (f.path === undefined || x.path === f.path));
    assert.ok(hit, `no ${f.code} at ${f.path}: ${JSON.stringify(r.reasons.map((x) => [x.code, x.path]))}`);
    if (f.path) assert.ok(hit.detail.startsWith(`${f.path}: `), hit.detail);
    if (f.has) assert.match(hit.detail, f.has);
  });
}

test('shape: every refusal carries the JSON path, the rule and the value received (the issue example)', () => {
  const p = clone(good()); p.interfaces.A[1].where.path = '';
  const r = validatePlan(p, ctx());
  const x = r.reasons.find((y) => y.path === 'interfaces.A[1].where.path')!;
  assert.match(x.detail, /^interfaces\.A\[1\]\.where\.path: .*(>=1|Too small).*\(received: ""\)/);
});

test('shape pass: the plan is ONE strict Zod schema, and the JSON Schema the brief embeds is generated from it', () => {
  const js = JSON.parse(planJsonSchemaText()) as { additionalProperties: unknown; properties: { interfaces: { additionalProperties: { items: { additionalProperties: unknown; properties: { where: { additionalProperties: unknown }; kind: { enum: string[] } } } } } } };
  assert.equal(js.additionalProperties, false);
  assert.equal(js.properties.interfaces.additionalProperties.items.additionalProperties, false);
  assert.equal(js.properties.interfaces.additionalProperties.items.properties.where.additionalProperties, false);
  assert.deepEqual(js.properties.interfaces.additionalProperties.items.properties.kind.enum, ['field', 'column', 'event', 'function', 'route', 'query', 'mutation']);
  assert.equal(planJsonSchemaText(), planJsonSchemaText());
  assert.equal(PlanSchema.safeParse(good()).success, true);
});

// ── the MEANING, check by check: pass + fail, table-driven ──────────────────────────────────────────────────────────────────────
const MEANING_FAILS: Fail[] = [
  // tickets
  { name: 'tickets: a ticket of the run missing from the plan', plan: mut((p) => { p.tickets.pop(); }), code: 'plan-ticket-missing', has: /ticket C is in the run and not in the plan/ },
  { name: 'tickets: an empty plan', plan: () => ({ version: 1, tickets: [], interfaces: {} }), code: 'plan-ticket-missing', has: /holds no ticket/ },
  { name: 'tickets: a ticket that is not in the run', plan: mut((p) => { p.tickets.push({ id: 'Z', title: 't', spec: 's', specText: 'text', dependsOn: [] }); }), code: 'plan-ticket-unknown', path: 'tickets[3].id' },
  { name: 'tickets: a ticket named twice', plan: mut((p) => { p.tickets.push({ ...p.tickets[0] }); }), code: 'plan-duplicate-ticket', has: /ticket A appears 2 times/ },
  { name: 'tickets: a self dependency', plan: mut((p) => { p.tickets[0].dependsOn = ['A']; }), code: 'plan-bad-dependency', path: 'tickets[0].dependsOn[0]', has: /depends on itself/ },
  { name: 'tickets: a dependency on an unknown ticket', plan: mut((p) => { p.tickets[1].dependsOn = ['Q']; }), code: 'plan-bad-dependency', path: 'tickets[1].dependsOn[0]', has: /not a ticket of the plan/ },
  { name: 'tickets: a cycle of 2', plan: mut((p) => { p.tickets[0].dependsOn = ['B']; }), code: 'plan-cycle', has: /A -> B -> A|B -> A -> B/ },
  { name: 'tickets: a cycle of 3', plan: mut((p) => { p.tickets[0].dependsOn = ['C']; p.tickets[2].dependsOn = ['B']; }), code: 'plan-cycle', has: /cycle: .* -> .* -> .* -> /s },
  { name: 'tickets: a specText shorter than the title', plan: mut((p) => { p.tickets[0].specText = 'x'; }), code: 'plan-spec-text-short', path: 'tickets[0].specText' },
  // interfaces
  { name: 'interfaces: an owner that is not a ticket', plan: mut((p) => { p.interfaces.Z = [E('a.b')]; }), code: 'plan-ticket-unknown', path: 'interfaces.Z', has: /owner Z is not a ticket/ },
  { name: 'interfaces: a name twice for one owner', plan: mut((p) => { p.interfaces.A.push(E('orders.status', 'field')); }), code: 'plan-interface-duplicate-name', path: 'interfaces.A[2].name', has: /already the name of interfaces\.A\[0\]/ },
  { name: 'interfaces: a depended-on ticket with no interface', plan: mut((p) => { p.interfaces = {}; }), code: 'plan-interface-missing', path: 'interfaces.A', has: /B/ },
  // where (needs the tree)
  { name: 'where: new:false and the path is not in the tree', plan: mut((p) => { p.interfaces.A[0].where.path = 'app/src/main/kotlin/orders/Nope.kt'; }), code: 'plan-where-missing', path: 'interfaces.A[0].where.path', tree: true, has: /not in the base tree/ },
  { name: 'where: new:false on a DIRECTORY', plan: mut((p) => { p.interfaces.A[0].where.path = 'app/src/main/kotlin/orders'; }), code: 'plan-where-missing', path: 'interfaces.A[0].where.path', tree: true },
  { name: 'where: new:true and the path already exists', plan: mut((p) => { p.interfaces.A[1].where.path = 'app/src/main/kotlin/orders/Order.kt'; }), code: 'plan-where-exists', path: 'interfaces.A[1].where.path', tree: true },
  { name: 'where: new:true with NO directory above it in the tree (an invented path)', plan: mut((p) => { p.interfaces.A[1].where.path = 'backend/billing/invoices/Invoice.kt'; }), code: 'plan-where-no-dir', path: 'interfaces.A[1].where.path', tree: true, has: /no directory above[^]*looks invented/ },
  { name: 'where: two tickets create the same new path', plan: mut((p) => { p.tickets[2].dependsOn = ['A']; p.interfaces.B = [E('OrderShipped', 'event', { path: 'app/src/main/kotlin/orders/OrderEvents.kt', new: true })]; p.tickets[2].dependsOn = ['B']; p.noSharedBehaviour = ['A-B', 'B-C']; }), code: 'plan-where-conflict', path: 'interfaces.B[0].where.path', has: /also created by interfaces\.A\[1\]/ },
  // contracts
  { name: 'contracts: an unknown owner', plan: () => withContract({ owner: 'Z' }), code: 'plan-contract-unknown-ticket', path: 'contracts[0].owner' },
  { name: 'contracts: an unknown consumer', plan: () => withContract({ consumers: ['B', 'Z'] }), code: 'plan-contract-unknown-ticket', path: 'contracts[0].consumers[1]' },
  { name: 'contracts: the owner among its consumers', plan: () => withContract({ consumers: ['A', 'B'] }), code: 'plan-contract-self', path: 'contracts[0].consumers[0]' },
  { name: 'contracts: the same id twice', plan: () => { const p = withContract(); p.contracts!.push({ ...p.contracts![0] }); return p; }, code: 'plan-contract-duplicate' },
  { name: 'contracts: a consumer that does not depend on the owner', plan: () => withContract({ consumers: ['B', 'C'] }), code: 'plan-contract-consumer-upstream', path: 'contracts[0].consumers[1]', has: /consumer C does not depend/ },
  { name: 'contracts: a state trigger that names nothing it reads', plan: () => withContract({ trigger: { kind: 'state', name: 'orders.status' } }), code: 'plan-contract-no-read', path: 'contracts[0].trigger.read' },
  { name: 'contracts: an emitter whose path is not in the tree', plan: () => withEvent([{ path: 'app/src/main/kotlin/orders/Gone.kt', line: 3 }]), code: 'plan-contract-emitter-missing', path: 'contracts[0].trigger.emitters[0].path', tree: true },
  { name: 'contracts: an emitter line past the end of the file', plan: () => withEvent([{ path: 'app/src/main/kotlin/orders/OrderService.kt', line: 121 }]), code: 'plan-contract-emitter-line', path: 'contracts[0].trigger.emitters[0].line', tree: true, has: /past the end[^]*\(120 lines\)/ },
  { name: 'contracts: an emitter file that cannot be read at the base', plan: () => withEvent([{ path: 'app/src/main/kotlin/orders/Order.kt', line: 1 }]), code: 'plan-contract-emitter-line', path: 'contracts[0].trigger.emitters[0].line', tree: true, has: /could not be read/ },
  // pairs
  { name: 'pairs: a dependency with no contract and no declaration', plan: mut((p) => { delete p.noSharedBehaviour; }), code: 'plan-contract-missing', has: /^contracts: A-B: B depends on A[^]*"noSharedBehaviour": \["A-B"\]/ },
  { name: 'pairs: a declaration that is no dependency', plan: mut((p) => { p.noSharedBehaviour = ['A-B', 'A-C']; }), code: 'plan-no-shared-bad', path: 'noSharedBehaviour[1]' },
  { name: 'pairs: a declaration a contract contradicts', plan: () => { const p = withContract(); p.noSharedBehaviour = ['A-B']; return p; }, code: 'plan-no-shared-bad', has: /contradicts a contract/ },
];
for (const f of MEANING_FAILS) {
  test(`meaning must-fail: ${f.name} → ${f.code}`, () => {
    const r = validatePlan(f.plan(), ctx({ ...(f.tickets ? { tickets: f.tickets } : {}) }));
    const hit = r.reasons.find((x) => x.code === f.code && (f.path === undefined || x.path === f.path));
    assert.ok(hit, `no ${f.code}${f.path ? ` at ${f.path}` : ''}: ${JSON.stringify(r.reasons.map((x) => [x.code, x.path]))}`);
    if (f.has) assert.match(hit.detail, f.has);
    if (f.tree) assert.equal(validatePlan(f.plan(), { tickets: ids }).reasons.some((x) => x.code === f.code), false, 'no snapshot: the tree check is not run');
  });
}

test('every reason code of the frozen list is reachable (no dead code), and each table row fails on exactly its own code', () => {
  const seen = new Set<PlanReasonCode>();
  for (const f of [...SHAPE_FAILS, ...MEANING_FAILS]) for (const c of codes(validatePlan(f.plan(), ctx()))) seen.add(c);
  assert.deepEqual([...PLAN_REASON_CODES].filter((c) => !seen.has(c)), []);
  assert.deepEqual([...seen].filter((c) => !(PLAN_REASON_CODES as readonly string[]).includes(c)), []);
});

const PASSES: Array<{ name: string; plan: () => Plan; ctx?: Partial<PlanCtx> }> = [
  { name: 'interfaces: every kind', plan: mut((p) => { p.interfaces.A = ['field', 'column', 'event', 'function', 'route', 'query', 'mutation'].map((k, i) => E(`n${i}.x`, k)); }) },
  { name: 'interfaces: a name is unique per owner, NOT across owners', plan: mut((p) => { p.interfaces.B = [E('orders.status', 'column')]; p.tickets[2].dependsOn = ['B']; p.noSharedBehaviour = ['A-B', 'B-C']; }) },
  { name: 'where: a new file in a directory another new entry of the plan creates', plan: mut((p) => { p.interfaces.A.push(E('Billing', 'function', { path: 'app/src/main/kotlin/billing/Billing.kt', new: true }), E('Invoice', 'function', { path: 'app/src/main/kotlin/billing/Invoice.kt', new: true })); }) },
  { name: 'where: a new folder under an existing one (the nearest existing ancestor is enough)', plan: mut((p) => { p.interfaces.A[1].where.path = 'app/src/main/kotlin/billing/invoices/Invoice.kt'; }) },
  { name: 'where: a wholly new tree (no ancestor in the repo) is fine when ANOTHER new entry of the plan creates it', plan: mut((p) => { p.interfaces.A.push(E('Billing', 'function', { path: 'backend/billing/Billing.kt', new: true }), E('Invoice', 'function', { path: 'backend/billing/Invoice.kt', new: true })); }) },
  { name: 'where: a new file at the repo root', plan: mut((p) => { p.interfaces.A[1].where.path = 'Makefile.new'; }) },
  { name: 'where: one ticket may declare several names in the same new file', plan: mut((p) => { p.interfaces.A.push(E('OrderShipped', 'event', { path: 'app/src/main/kotlin/orders/OrderEvents.kt', new: true })); }) },
  { name: 'where: a path with no extension and a dot-file (any codebase)', plan: mut((p) => { p.interfaces.A[0].where.path = 'build.gradle.kts'; p.interfaces.A[1].where = { path: 'app/.gitkeep.txt', new: true }; }), ctx: { tree: planTreeOf([...KOTLIN_FILES, 'app/placeholder']) } },
  { name: 'contracts: a consumer that depends on the owner THROUGH another ticket', plan: () => { const p = withContract({ owner: 'A', consumers: ['B', 'C'] }); p.tickets[2].dependsOn = ['B']; p.interfaces.B = [E('OrderShipped', 'event', { path: 'app/src/main/kotlin/orders/ShipEvents.kt', new: true })]; delete p.noSharedBehaviour; return p; } },
  { name: 'contracts: an event whose emitters are in the tree, inside the file', plan: () => withEvent([{ path: 'app/src/main/kotlin/orders/OrderService.kt', line: 120 }, { path: 'app/src/main/kotlin/orders/OrderService.kt', line: 1 }]) },
  { name: 'contracts: several spellings of what the consumer reads', plan: () => withContract({ trigger: { kind: 'state', name: 'orders.status', read: ['OrderCreated', 'order_created'] } }) },
];
for (const c of PASSES) test(`meaning must-pass: ${c.name}`, () => { const r = validatePlan(c.plan(), ctx(c.ctx)); assert.deepEqual(r.reasons, []); assert.equal(r.ok, true); });

test('meaning: each check is a pure function over (plan, ctx) and reports only its own codes', () => {
  const p = good();
  assert.deepEqual(checkTickets(p, ctx()), []);
  assert.deepEqual(checkInterfaces(p, ctx()), []);
  assert.deepEqual(checkWhere(p, ctx()), []);
  assert.deepEqual(checkContracts(p, ctx()), []);
  assert.deepEqual(checkPairs(p), []);
  assert.deepEqual(checkWhere(p, ctx({ tree: null })), [], 'no snapshot: nothing to say');
  const q = clone(p); q.interfaces.A[0].where.path = 'nope.kt'; q.interfaces.A.push(E('orders.status'));
  assert.deepEqual(codes({ reasons: checkWhere(q, ctx()) }), ['plan-where-missing']);
  assert.deepEqual(codes({ reasons: checkInterfaces(q, ctx()) }), ['plan-interface-duplicate-name']);
  assert.equal(dependsTransitively(chain(), 'C', 'A'), true);
  assert.equal(dependsTransitively(chain(), 'A', 'C'), false);
});
const chain = (): Plan => ({ ...good(), tickets: [{ id: 'A', title: 'a', spec: 's', specText: 'text a', dependsOn: [] }, { id: 'B', title: 'b', spec: 's', specText: 'text b', dependsOn: ['A'] }, { id: 'C', title: 'c', spec: 's', specText: 'text c', dependsOn: ['B'] }] });

test('refusal order: SHAPE errors first, then the MEANING of every part that still parses; a damaged part is not judged twice', () => {
  const p = clone(good()); (p.interfaces.A[0] as { kind: string }).kind = 'widget'; p.tickets[2].dependsOn = ['Q']; p.interfaces.A[1].where.path = 'app/src/main/kotlin/billing/Nope.kt';
  const r = validatePlan(p, ctx());
  assert.deepEqual(codes(r), ['plan-interface-no-kind', 'plan-bad-dependency'], 'A is damaged: its where is not judged, and "A has no interface" is not said either');
  const q = clone(good()); q.tickets.pop(); (q.tickets[0] as { title: unknown }).title = 7;
  const r2 = validatePlan(q, ctx());
  assert.equal(r2.reasons[0].code, 'plan-bad-shape', 'a shape reason leads');
  assert.ok(!codes(r2).includes('plan-ticket-missing'), 'a damaged ticket list is not judged for what it lacks');
  const w = clone(good()); (w as { notes?: string }).notes = 'x'; w.tickets.pop(); w.interfaces = {};
  assert.deepEqual(codes(validatePlan(w, ctx())), ['plan-free-text', 'plan-ticket-missing', 'plan-interface-missing'], 'a plan that fails the shape is still judged where it can be');
});

// ── applyPlan, the hash, the briefs ───────────────────────────────────────────────────────────────────────────────────────────
test('applyPlan: records the plan, the dependencies, the interfaces v1 (entries), the specs and the marker; the run is ready to start', () => {
  const st = applyPlan(seatState(), good(), NOW);
  assert.deepEqual(st.plan?.tickets, ids);
  assert.deepEqual(st.tickets.B.dependsOn, ['A']);
  assert.equal(st.tickets.B.depsDeclared, true);
  assert.deepEqual(st.tickets.A.iface, { version: 1, entries: good().interfaces.A, history: [] });
  assert.equal(st.tickets.A.spec, 'ledger #1 §A');
  assert.deepEqual(st.loopPlan, { at: NOW, hash: planHash(good()), attempts: 1 });
  assert.deepEqual(planMissing(st), []);
  assert.deepEqual(readyTickets(st), ids);
  assert.deepEqual(parseState(JSON.parse(JSON.stringify(st))).tickets.A.iface, st.tickets.A.iface); // survives the strict reader
  assert.equal(applyPlan(seatState(), good(), NOW, 2).loopPlan?.attempts, 2);
});

test('applyPlan: stores specText verbatim (CRLF → LF); planHash covers it, the entries, where.new, read and emitters', () => {
  const crlf = clone(good()); crlf.tickets[0].specText = 'The orders table.\r\n- [ ] has a status column';
  assert.equal(applyPlan(seatState(), crlf, NOW).tickets.A.specText, 'The orders table.\n- [ ] has a status column');
  const h = planHash(good());
  const variants: Array<[string, (p: Plan) => void]> = [
    ['specText', (p) => { p.tickets[1].specText = 'a different description of B'; }], ['entry name', (p) => { p.interfaces.A[0].name = 'orders.state'; }], ['entry kind', (p) => { p.interfaces.A[0].kind = 'field'; }],
    ['where.path', (p) => { p.interfaces.A[0].where.path = 'README.md'; }], ['where.new', (p) => { p.interfaces.A[1].where.new = false; }], ['shape', (p) => { p.interfaces.A[0].shape = 'text'; }],
  ];
  for (const [name, f] of variants) { const p = clone(good()); f(p); assert.notEqual(planHash(p), h, name); }
  assert.notEqual(planHash(withContract({ trigger: { kind: 'state', name: 'orders.status', read: ['x'] } })), planHash(withContract()), 'read');
  assert.notEqual(planHash(withEvent([{ path: 'a.kt', line: 1 }])), planHash(withEvent([{ path: 'a.kt', line: 2 }])), 'emitter line');
  assert.equal(planHash({ ...good(), contracts: [] }), planHash(good()), 'an empty list is no contract');
  assert.notEqual(planHash({ ...good(), noSharedBehaviour: ['B-A'] }), h, 'noSharedBehaviour');
  assert.notEqual(planHash(withContract({ scope: 'orders' })), planHash(withContract()), 'scope');
});

test('applyPlan: the contracts are recorded (strict reader round-trip) and rendered with their symbols and emitters', () => {
  const st = applyPlan(seatState(), withEvent([{ path: 'app/src/main/kotlin/orders/OrderService.kt', line: 7 }]), NOW);
  assert.deepEqual(parseState(JSON.parse(JSON.stringify(st))).contracts, st.contracts);
  assert.match(renderContracts(st, 'B'), /trigger: event OrderCreated \(a consumer's code must read it: OrderCreated\) \(emitted today at app\/src\/main\/kotlin\/orders\/OrderService\.kt:7/);
  assert.equal(applyPlan(seatState(), good(), NOW).contracts, undefined);
  const scoped = applyPlan(seatState(), withContract({ trigger: { kind: 'state', name: 'orders.status', read: ['x'] }, scope: 'orders' }), NOW).contracts![0]; // #708 R-B: scope + read are copied into the state (mutant in e2e-fanout-run.mjs)
  assert.equal(scoped.scope, 'orders'); assert.deepEqual(scoped.trigger.read, ['x']);
  assert.equal('scope' in applyPlan(seatState(), withContract(), NOW).contracts![0], false, 'no scope given → no key');
  assert.throws(() => parseState({ ...JSON.parse(JSON.stringify(st)), contracts: [{ id: 'c1', owner: 'A', must: 'x y', consumers: ['A'], trigger: { kind: 'state', name: 'x.state' } }] }), /cannot consume its own contract/);
  assert.throws(() => parseState({ ...JSON.parse(JSON.stringify(st)), contracts: [{ id: 'c1', owner: 'A', must: 'x y', consumers: ['B'], trigger: { kind: 'state', name: 'x', read: 'A|B' } }] }), /trigger/);
});

test('applyPlan: a dependency may name a LATER ticket; a plan that fails the check is never recorded; seatRecords=off / the same plan / another plan', () => {
  const p = good(); p.tickets = [p.tickets[1], p.tickets[0], p.tickets[2]];
  assert.deepEqual(applyPlan(seatState(), p, NOW).tickets.B.dependsOn, ['A']);
  const bad = good(); bad.interfaces = {};
  assert.throws(() => applyPlan(seatState(), bad, NOW), (e) => e instanceof SeatRefusal && e.refusal === 'plan-invalid');
  assert.throws(() => applyPlan(newState('r1', { now: NOW }), good(), NOW), (e) => e instanceof SeatRefusal && e.refusal === 'seat-records-off');
  const st = applyPlan(seatState(), good(), NOW);
  assert.equal(applyPlan(st, good(), '2026-11-25T11:00:00.000Z'), st);
  const other = good(); other.interfaces.A = [E('orders.state')];
  assert.throws(() => applyPlan(st, other, NOW), (e) => e instanceof SeatRefusal && e.refusal === 'plan-already-applied');
});

test('applyPlan: refused once the run has spawned; a ticket named like an Object member is a plain ticket; no run decision before or after the plan', () => {
  const st = applyPlan(seatState(), good(), NOW);
  const spawned = { ...st, tickets: { ...st.tickets, A: { ...st.tickets.A, status: 'started' as const } } } as FanoutState;
  delete (spawned as { loopPlan?: unknown }).loopPlan; delete (spawned as { plan?: unknown }).plan;
  assert.throws(() => applyPlan(spawned, good(), NOW), (e) => e instanceof SeatRefusal && e.refusal === 'plan-after-spawn');
  const odd = good(); odd.tickets[0].id = 'constructor'; odd.tickets[1].dependsOn = ['constructor']; odd.interfaces = {}; odd.noSharedBehaviour = ['constructor-B'];
  assert.deepEqual(codes(checkPlan(odd, { tickets: ['constructor', 'B', 'C'] })), ['plan-interface-missing']);
  const before = addDecision(seatState(), 'Write code only after every upstream is merged', 'r1', NOW);
  assert.throws(() => applyPlan(before, good(), NOW), (e) => e instanceof SeatRefusal && e.refusal === 'plan-after-decision');
  assert.throws(() => addDecision(st, 'wait for the upstream candidate', 'r1', NOW), (e) => e instanceof SeatRefusal && e.refusal === 'decision-after-plan');
});

test('the loopPlan marker cannot be forged with an extra key or a bad hash', () => {
  const st = JSON.parse(JSON.stringify(applyPlan(seatState(), good(), NOW)));
  assert.throws(() => parseState({ ...st, loopPlan: { ...st.loopPlan, note: 'x' } }), /unknown/i);
  assert.throws(() => parseState({ ...st, loopPlan: { ...st.loopPlan, hash: 'abc' } }), /sha256/);
});

test('briefs render the entries as text, generated from the objects (deterministic), never parsed back', () => {
  const st = applyPlan(seatState(), good(), NOW);
  assert.equal(renderInterfaceEntries(st.tickets.A.iface!.entries), "`orders.status` — kind: column; shape: enum('open'|'shipped'); where: app/src/main/kotlin/orders/Order.kt\n`OrderCreated` — kind: event; shape: { orderId: string }; where: new app/src/main/kotlin/orders/OrderEvents.kt");
});

test('brief: lists every ticket, EMBEDS the generated JSON Schema verbatim, names the one command, deterministic, no order to wait', () => {
  const t7 = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
  const b = renderPlanBrief(t7, { run: 'c77b2530-198b' });
  assert.ok(b.includes(planJsonSchemaText()), 'the schema in the brief is the schema of the check');
  assert.ok(b.length <= 12_500, `${b.length} chars`);
  for (const id of t7) assert.match(b, new RegExp(`^- ${id}$`, 'm'));
  assert.match(b, /orchestra fanout plan submit <file> --run c77b2530-198b/);
  assert.match(b, /up to 3 correction rounds[^\n]*A refusal after the 3rd ends the run/);
  assert.match(b, /under \$TMPDIR \(scratch only[^\n]*run decision is blocked\)[^\n]*submit -/);
  assert.doesNotMatch(b, /denied/);
  assert.match(b, /ONE token/);
  assert.match(b, /git ls-tree of the base commit; any layout, any language/);
  assert.equal(renderPlanBrief(t7, { run: 'c77b2530-198b' }), b);
  assert.doesNotMatch(b, /wait for|after .* merge|one at a time/i);
  assert.match(b, /tickets themselves declare/);
  assert.match(b, /"specText"/);
  assert.match(b, /refuses an empty one or one shorter than the title/);
  assert.match(b, /write ONE contract for every sentence of a ticket that names ANOTHER ticket's behaviour/);
  assert.match(b, /EVERY dependency needs a contract[^\n]*noSharedBehaviour/);
  assert.match(b, /LITERAL symbols a consumer's code contains[^\n]*never a pattern/);
  assert.match(b, /and give `scope` \(the entities it covers, copied from the criteria\)/);
  assert.match(b, /PREFER a state/);
  assert.doesNotMatch(b, /regexp/);
  assert.match(b, /A filled interface \(a LIST of entries per depended-on ticket/);
  assert.match(b, /A filled contract \(a behaviour one ticket owns and another relies on\)/);
  assert.match(b, /READ THE CODE the tickets name/);
});

test('brief: the filled examples pass the SAME schema (the interface example, the contract example)', () => {
  const b = renderPlanBrief(['A', 'B'], { run: 'r1' });
  const ex = /"interfaces": (\{ "NMC-1": \[[^]*?\] \})\n```/.exec(b)![1];
  const entries = (JSON.parse(ex) as { 'NMC-1': unknown[] })['NMC-1'];
  assert.equal(entries.length, 2);
  for (const e of entries) assert.equal(InterfaceEntrySchema.safeParse(e).success, true, JSON.stringify(e));
  const cx = /"contracts": (\[ \{ "id": "c1"[^\n]*\} \])/.exec(b)![1];
  const full = { version: 1, tickets: [], interfaces: {}, contracts: JSON.parse(cx) };
  assert.equal(parseShape(full).reasons.length, 0, JSON.stringify(parseShape(full).reasons));
  assert.match(b, /write ONE contract/);
});

test('brief: each checked-out repository is rendered with its path (a 2-repo run renders 2 paths); with none it names the working directory', () => {
  const b = renderPlanBrief(['A'], { run: 'r1', checkouts: [{ repo: 'o/one', path: '/x/one' }, { repo: 'o/two', path: '/x/two' }] });
  assert.match(b, /- o\/one → \/x\/one\n- o\/two → \/x\/two/);
  assert.match(renderPlanBrief(['A'], { run: 'r1' }), /the target repository is your working directory/);
});

test('the agent name is explo-plan-<run8> and carries the explorer role', () => {
  assert.equal(planAgentName('c77b2530-198b-4dc9-bc1b-ef387ad5efdf'), 'explo-plan-c77b2530');
  assert.equal(planAgentName('é!'), 'explo-plan-e');
  assert.equal(planAgentName('---'), 'explo-plan-run');
  assert.equal(roleOfName(planAgentName('c77b2530-198b')), 'explorer');
});

test('names: ONE token or `METHOD /path`; a sentence, a placeholder, digits are no name', () => {
  for (const ok of ['orders.status', 'POST /orders', 'OrderCreated', '/orders/:id', 'GET /orders?customer=<id>', 'order_lines.order_id', 'Mutation.createOrder', 'v1']) assert.equal(isExactName(ok), true, ok);
  for (const no of ['do not start A until B is merged to master', 'the thing', '10', 'it', 'TODO', 'tbd', 'FIXME', 'x', '--', 'a b', 'POST orders', 'FETCH /orders', 'x'.repeat(81), 'POST /orders now']) assert.equal(isExactName(no), false, no);
});

test('pairs: a ticket id holding "-" still resolves its pair (NMC-5066-NMC-5067); either order; a contract naming both covers it', () => {
  const p: Plan = { version: 1, tickets: [{ id: 'NMC-1', title: 'one', spec: 's', specText: 'text of one', dependsOn: [] }, { id: 'NMC-2', title: 'two', spec: 's', specText: 'text of two', dependsOn: ['NMC-1'] }], interfaces: { 'NMC-1': [E('x.y')] }, noSharedBehaviour: ['NMC-1-NMC-2'] };
  assert.equal(validatePlan(p, { tickets: ['NMC-1', 'NMC-2'] }).ok, true);
  assert.deepEqual(resolveDependencyPair('NMC-2-NMC-1', p), ['NMC-2', 'NMC-1']);
  assert.equal(resolveDependencyPair('NMC-1-NMC-3', p), null);
  const rev = good(); rev.noSharedBehaviour = ['B-A']; assert.equal(validatePlan(rev, ctx()).ok, true);
  assert.equal(validatePlan(withContract(), ctx()).ok, true);
  const st = applyPlan(seatState(), good(), NOW);
  assert.deepEqual(st.noSharedBehaviour, ['A-B']);
  assert.throws(() => parseState({ ...JSON.parse(JSON.stringify(st)), noSharedBehaviour: [] }), /noSharedBehaviour/);
});

test('validatePlan reports ALL reasons at once (one retry can fix them all)', () => {
  const p = { ...clone(good()), notes: 'x' } as Record<string, unknown> & Plan;
  p.tickets = p.tickets.filter((t) => t.id !== 'C'); p.interfaces = {};
  assert.deepEqual(codes(validatePlan(p, ctx())).sort(), ['plan-free-text', 'plan-interface-missing', 'plan-ticket-missing']);
  assert.throws(() => parsePlan('nope'), PlanError);
});

// ── the run-2 plan (NMC-3507 on v0.5.402): the interface lines that were read as prose, as OBJECTS ────────────────────────────────
const P = 'src/modules/parcel/parcel.service.ts';
const RUN2_TICKETS = [['NMC-6145', ['NMC-6146']], ['NMC-6146', ['NMC-6150', 'NMC-6148']], ['NMC-6147', ['NMC-6150', 'NMC-6148']], ['NMC-6148', ['NMC-6151', 'NMC-6149']], ['NMC-6149', ['NMC-6151']], ['NMC-6150', ['NMC-6151']], ['NMC-6151', []]] as const;
export const run2Plan = (): Plan => ({
  version: 1,
  tickets: RUN2_TICKETS.map(([id, dependsOn]) => ({ id, title: `ticket ${id}`, spec: `linear:${id}`, specText: `The full description of ${id}, verbatim.\n- [ ] it works`, dependsOn: [...dependsOn] })),
  interfaces: {
    'NMC-6151': [
      { name: 'parcels.state', kind: 'column', shape: "nullable varchar enum('returned_to_sender') added by a new Hasura migration, NULL for a parcel with no state", where: { path: 'src/entities/parcel.entity.ts', new: false } },
      { name: 'parcels.returned_to_sender_at', kind: 'column', shape: 'nullable timestamptz added by the same Hasura migration, the date of the return to sender', where: { path: 'src/entities/parcel.entity.ts', new: false } },
      { name: 'parcels.returned_to_sender_reason', kind: 'column', shape: 'nullable varchar added by the same Hasura migration, the carrier state on a carrier trigger or one of invalid_address|refused|not_collected|other on a manual trigger', where: { path: 'src/entities/parcel.entity.ts', new: false } },
      { name: 'markReturnedToSender', kind: 'function', shape: '(parcelId: number, reason: string) => Promise<Parcel>, the one place that writes parcels.state and dispatches ParcelReturnedToSender once', where: { path: P, new: false } },
      { name: 'ParcelReturnedToSender', kind: 'event', shape: '{ parcelId: number, orderId: number, carrierState: string, occurredOn: Date }, dispatched today at parcel.service.ts:1774', where: { path: 'src/modules/shipping/shipping.event.ts', new: false } },
      { name: 'isReturnedToSenderCarrierState', kind: 'function', shape: '(carrierState: string | null | undefined) => boolean', where: { path: 'src/modules/parcel/returned-to-sender.ts', new: true } },
    ],
    'NMC-6150': [
      { name: 'markParcelReturnedToSender', kind: 'mutation', shape: '(parcelId: Int!, reason: enum invalid_address|refused|not_collected|other) => SuccessObjectDto, admin role only', where: { path: 'src/modules/parcel/parcel.resolver.ts', new: false } },
      { name: 'parcels.returned_to_sender_reason', kind: 'column', shape: 'written with the manual reason by the mutation', where: { path: 'src/entities/parcel.entity.ts', new: false } },
    ],
    'NMC-6149': [
      { name: 'moveReturnedDeviceToSupplierRma', kind: 'function', shape: '(parcelId: number) => Promise<void>, moves the device to the rma state', where: { path: 'src/modules/logistic/application/events/MoveDeviceToRmaOnParcelReturnedToSender.ts', new: true } },
      { name: 'order_items.stock_item_id', kind: 'column', shape: 'int4 nullable, NULL on the line after the return to sender', where: { path: 'src/entities/order_item.entity.ts', new: false } },
    ],
    'NMC-6148': [
      { name: 'createReshipmentDraft', kind: 'function', shape: '(parcelId: number) => Promise<Parcel | null>, a new method of ParcelService that creates one draft parcel', where: { path: P, new: false } },
      { name: 'ParcelMetadata.reshipmentOfParcelId', kind: 'field', shape: 'number optional, the id of the returned parcel that the draft replaces', where: { path: 'src/entities/parcel.entity.ts', new: false } },
      { name: 'ParcelMetadata.addressToCorrect', kind: 'field', shape: 'boolean optional, true when the reason is an invalid address', where: { path: 'src/entities/parcel.entity.ts', new: false } },
    ],
    'NMC-6146': [
      { name: 'returnedToSenderDigest', kind: 'query', shape: '(since: DateTime!) => [{ orderNumber, supplier, sku, returnedToSenderAt, reason }], admin role only', where: { path: 'src/modules/parcel/returned-to-sender-digest.resolver.ts', new: true } }, // the line that ended run 2: `new resolver src/…`
      { name: 'findReturnedToSenderDigestRows', kind: 'function', shape: '(since: Date) => Promise<DigestRow[]>, the one builder that the query and the job share', where: { path: 'src/modules/parcel/returned-to-sender-digest.service.ts', new: true } },
    ],
  },
  contracts: [
    { id: 'c1', owner: 'NMC-6151', must: 'every path that sets parcels.state to returned_to_sender goes through markReturnedToSender', consumers: ['NMC-6150', 'NMC-6149', 'NMC-6148'], trigger: { kind: 'state', name: 'parcels.state = returned_to_sender', read: ['ReturnedToSender', 'returned_to_sender'] }, scope: 'parcels from a supplier stock to a B2B order' },
    { id: 'c2', owner: 'NMC-6150', must: 'a manual mark writes the state, the date and the reason', consumers: ['NMC-6146'], trigger: { kind: 'state', name: 'parcels.returned_to_sender_reason', read: ['returned_to_sender_reason', 'returnedToSenderReason'] } },
    { id: 'c3', owner: 'NMC-6150', must: 'the admin parcel page shows the return-to-sender state', consumers: ['NMC-6147'], trigger: { kind: 'state', name: 'parcels.state = returned_to_sender', read: ['returned_to_sender', 'returnedToSender', 'ReturnedToSender'] } },
    { id: 'c4', owner: 'NMC-6149', must: 'the device is in the rma state', consumers: ['NMC-6148'], trigger: { kind: 'state', name: 'parcels.state = returned_to_sender', read: ['ReturnedToSender', 'returned_to_sender'] } },
    { id: 'c5', owner: 'NMC-6148', must: 'one draft re-shipment per returned parcel exists', consumers: ['NMC-6147', 'NMC-6146'], trigger: { kind: 'state', name: 'parcels.metadata.addressToCorrect', read: ['addressToCorrect', 'reshipmentOfParcelId'] } },
    { id: 'c6', owner: 'NMC-6146', must: 'the digest query and its shared builder return every returned parcel', consumers: ['NMC-6145'], trigger: { kind: 'state', name: 'parcels.returned_to_sender_at', read: ['returned_to_sender_at', 'returnedToSenderAt', 'returnedToSenderDigest'] } },
  ],
});
const RUN2_FILES = ['src/entities/parcel.entity.ts', 'src/entities/order_item.entity.ts', P, 'src/modules/parcel/parcel.resolver.ts', 'src/modules/shipping/shipping.event.ts', 'src/modules/logistic/application/events/Other.ts'];
const run2Ids = RUN2_TICKETS.map(([id]) => id as string);

test('#723 run 2 (NMC-3507): the 15 interface lines of the submitted plan, as objects, pass the shape and the meaning against the tree; the `new resolver` line is a plain new path', () => {
  const p = run2Plan();
  assert.equal(Object.values(p.interfaces).flat().length, 15, 'every interface line of the submitted plan');
  const r = validatePlan(JSON.stringify(p), { tickets: run2Ids, tree: planTreeOf(RUN2_FILES, () => 1800) });
  assert.deepEqual(r.reasons, []);
  assert.equal(r.plan!.interfaces['NMC-6146'][0].where.new, true);
  const st = applyPlan(seatState(), p, NOW);
  assert.equal(st.tickets['NMC-6146'].iface!.entries[0].where.path, 'src/modules/parcel/returned-to-sender-digest.resolver.ts');
});

test('#723 run 2: the refusal that ended the run (no where) is now a precise, fixable one — and a wrong path is named with its JSON path', () => {
  const p = run2Plan();
  (p.interfaces['NMC-6146'][0] as { where: unknown }).where = 'new resolver src/modules/parcel/returned-to-sender-digest.resolver.ts';
  const r = validatePlan(p, { tickets: run2Ids, tree: planTreeOf(RUN2_FILES) });
  assert.equal(r.reasons.length, 1);
  assert.equal(r.reasons[0].code, 'plan-interface-no-where');
  assert.match(r.reasons[0].detail, /^interfaces\.NMC-6146\[0\]\.where: .*received: "new resolver src\/modules/);
  const q = run2Plan(); q.interfaces['NMC-6151'][0].where.path = 'src/entities/parcels.entity.ts'; // a guess
  const r2 = validatePlan(q, { tickets: run2Ids, tree: planTreeOf(RUN2_FILES) });
  assert.deepEqual(r2.reasons.map((x) => [x.code, x.path]), [['plan-where-missing', 'interfaces.NMC-6151[0].where.path']]);
});

// ── a ticket id in another case is still read (#720); nothing else is ──────────────────────────────────────────────────────────
test('#720 ticket ids in another case are the run\'s ticket (tickets, dependsOn, interface keys, contract owner / consumers) — logged; an unknown id stays refused', () => {
  const p = withContract();
  const lower = JSON.parse(JSON.stringify(p).replace(/"A"/g, '"a"').replace(/"B"/g, '"b"')) as unknown;
  const r = validatePlan(lower, ctx());
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  const fields = r.normalised.map((n: PlanNormalisation) => n.field);
  assert.ok(fields.includes('tickets[0].id') && fields.includes('tickets[1].dependsOn[0]') && fields.includes('interfaces.a') && fields.includes('contracts[0].owner') && fields.includes('contracts[0].consumers[0]'), fields.join());
  assert.deepEqual(r.normalised.find((n) => n.field === 'tickets[0].id'), { field: 'tickets[0].id', from: 'a', to: 'A' });
  assert.equal(r.plan!.tickets[0].id, 'A');
  const stranger = clone(good()); stranger.tickets[1].dependsOn = ['zzz'];
  assert.ok(codes(validatePlan(stranger, ctx())).includes('plan-bad-dependency'));
});

test('#720 a ticket id that matches TWO of the run\'s ids by case is not guessed; an exact match is never rewritten', () => {
  const norm: PlanNormalisation[] = [];
  const out = normaliseTicketCase({ tickets: [{ id: 'a', dependsOn: [] }, { id: 'A', dependsOn: ['a'] }, { id: 'Ab', dependsOn: [] }] }, ['A', 'a', 'AB', 'aB'], norm) as { tickets: Array<{ id: string }> };
  assert.deepEqual(out.tickets.map((t) => t.id), ['a', 'A', 'Ab'], 'exact matches stay; `Ab` matches AB and aB by case: not guessed');
  assert.deepEqual(norm, []);
});

test('#723 what was read tolerantly for prose is gone: `where: "new resolver …"`, `kind: columns`, `path#L42`, `"version": "1"` are refused, not rewritten', () => {
  const p = clone(good()) as unknown as { version: unknown; interfaces: { A: Array<Record<string, unknown>> } };
  p.version = '1'; p.interfaces.A[0].kind = 'columns';
  const r = validatePlan(p, ctx());
  assert.deepEqual(r.normalised, []);
  assert.deepEqual(codes(r).sort(), ['plan-bad-shape', 'plan-interface-no-kind']);
  const q = clone(good()); q.interfaces.A[0].where.path = 'app/src/main/kotlin/orders/Order.kt#L42';
  assert.deepEqual(codes(validatePlan(q, ctx())), ['plan-where-missing']);
});

test('#723 codebase-agnostic: no src/ packages/ extension guess — a Kotlin tree, a Rust tree and a flat repo all pass on their own paths', () => {
  const rust = planTreeOf(['crates/core/src/lib.rs', 'Cargo.toml']);
  const p = clone(good()); p.interfaces.A = [E('Order', 'field', { path: 'crates/core/src/lib.rs', new: false }), E('OrderCreated', 'event', { path: 'crates/core/src/events.rs', new: true })];
  assert.deepEqual(validatePlan(p, ctx({ tree: rust })).reasons, []);
  const flat = planTreeOf(['main.go', 'order.go']);
  const q = clone(good()); q.interfaces.A = [E('Order', 'field', { path: 'order.go', new: false }), E('Events', 'function', { path: 'events.go', new: true })];
  assert.deepEqual(validatePlan(q, ctx({ tree: flat })).reasons, []);
  assert.deepEqual(codes(validatePlan(p, ctx({ tree: flat }))).sort(), ['plan-where-missing', 'plan-where-no-dir']);
});
