// #724 — the star topology on the REAL bus (src/main/bus.ts on a SQLite file) and the REAL `verbSend` / `verbCheck` / `verbAsk`, wired the way index.ts wires them (the pure rule: src/shared/fanout-member.ts):
// a raw send of a fanout member to anyone but its loop is refused with a NAMED refusal and journaled; a member's inbox only ever holds the loop's orders; a run that is not a fanout run is untouched;
// `fanout nominate` / `fanout status` ping the loop through the same `verbSend`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as bus from '../main/bus.ts';
import * as busRuns from '../main/bus-runs.ts';
import { withReceipt } from '../main/bus-receipts.ts';
import { verbAsk, verbCheck, verbSend, retrieveToken, type BusVerbCtx } from './bus-verbs.ts';
import { inboxAdmits, journalMemberRefusal, memberSendRefusal, fanoutCoordinatorOf, MEMBER_SEND_REFUSAL, type FanoutNode } from '../shared/fanout-member.ts';
import { readEvents, eventsFile } from '../shared/fanout-loop-events.ts';
import { runMemberVerb, type MemberPing } from './fanout-member.ts';
import { newState, applyTicketPatch, stateFile, updateState, switchesOf } from '../shared/fanout-state.ts';
import { readLoopState } from '../shared/fanout-loop-side.ts';
import { ifaceEntries } from '../shared/fanout-iface-fixture.ts';

const RUN = 'loop';
const NODES: Record<string, FanoutNode> = {
  lead: { id: 'lead' },
  loop: { id: 'loop', parentId: 'lead', ownsRun: true, noAgent: true },
  'impl-a': { id: 'impl-a', parentId: 'loop' }, 'impl-b': { id: 'impl-b', parentId: 'loop' },
  ops: { id: 'ops', parentId: 'lead', ownsRun: true },
  w1: { id: 'w1', parentId: 'ops' }, w2: { id: 'w2', parentId: 'ops' },
};
const lookup = (id: string): FanoutNode | undefined => NODES[id];

class Refused extends Error {}
function rig(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-star-bus-'));
  const db = bus.openBus(path.join(dir, 'bus.sqlite'));
  t.after(() => { try { db.close(); } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }); });
  const ctxOf = (handle: string, runId: string, out: string[] = [], opts: { hooks?: boolean } = {}): BusVerbCtx => ({
    db,
    bus: { send: bus.send, check: bus.check, ack: bus.ack, openGate: bus.openGate, resolveGate: bus.resolveGate, getGate: bus.getGate, sendGateResolutionRewake: bus.sendGateResolutionRewake, openGatesForRecipient: bus.openGatesForRecipient, openGatesForRecipientInRuns: bus.openGatesForRecipientInRuns, getRelatedRunIds: busRuns.getRelatedRunIds, getRun: busRuns.getRun, fencedWrite: bus.fencedWrite, mintCapability: bus.mintCapability, verifyCapability: bus.verifyCapability, rotateCapabilityForRecipient: bus.rotateCapabilityForRecipient, withReceipt, busSwitch: () => false },
    id: { runId, handle },
    out: (s) => out.push(s),
    fail: ((m: string) => { throw new Error(m); }) as BusVerbCtx['fail'],
    generation: null, fencingOn: false,
    ...(opts.hooks === false ? {} : {
      memberSendRefusal: (a) => { const why = memberSendRefusal({ sender: handle, kind: a.kind, recipient: a.to, lookup }); if (why) journalMemberRefusal(dir, fanoutCoordinatorOf(handle, lookup) ?? runId, { sender: handle, kind: a.kind, recipient: a.to }, '2026-01-01T00:00:00Z'); return why; },
      refuse: ((m: string) => { throw new Refused(m); }) as BusVerbCtx['fail'],
      inboxAdmits: (m) => inboxAdmits({ reader: handle, sender: m.sender, lookup }),
    }),
  });
  const check = (handle: string, runId = RUN) => { const out: string[] = []; verbCheck(ctxOf(handle, runId, out), { ackPrevious: false, markdown: false, limit: 100 }); return JSON.parse(out.join('')) as { count: number; messages: Array<{ sender: string; kind: string; body: string }> }; };
  return { dir, db, ctxOf, check };
}
const send = (r: ReturnType<typeof rig>, who: string, runId: string, a: Parameters<typeof verbSend>[1]) => verbSend(r.ctxOf(who, runId), a);

test('#724 a raw send of a fanout member to a peer, to the run (broadcast) or of any kind is REFUSED by name; the bus holds nothing', (t) => {
  const r = rig(t);
  for (const a of [{ kind: 'status', to: 'impl-b', body: 'T1 merged' }, { kind: 'status', to: null, body: 'T1 merged (broadcast)' }, { kind: 'worker_done', to: null, body: 'done' }, { kind: 'question', to: 'impl-b', body: 'which name?' }, { kind: 'dispatch', to: 'lead', body: 'x' }]) {
    assert.throws(() => send(r, 'impl-a', RUN, a), (e: Error) => e instanceof Refused && e.message.includes(`[${MEMBER_SEND_REFUSAL}]`) && /fanout nominate/.test(e.message), JSON.stringify(a));
  }
  assert.throws(() => verbAsk(r.ctxOf('impl-a', RUN), 'impl-b', 'a question?'), (e: Error) => e instanceof Refused && e.message.includes(`[${MEMBER_SEND_REFUSAL}]`));
  assert.equal(r.check('impl-b').count, 0, 'the peer\'s inbox is empty');
  assert.equal(r.check('loop').count, 0, 'and so is the loop\'s');
});

test('#724 the refusal is journaled as a typed event (kind refusal) in the run\'s events.jsonl', (t) => {
  const r = rig(t);
  assert.throws(() => send(r, 'impl-a', RUN, { kind: 'status', to: null, body: 'hello all' }), Refused);
  const ev = readEvents(eventsFile(r.dir, RUN)).events.filter((e) => e.kind === 'refusal');
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0].reason, ev[0].actor, ev[0].type, ev[0].to], [MEMBER_SEND_REFUSAL, 'impl-a', 'status', 'run']);
});

test('#724 a send to the loop coordinator is allowed (any kind); the loop\'s orders reach the member; a member\'s inbox holds the loop only', (t) => {
  const r = rig(t);
  send(r, 'impl-a', RUN, { kind: 'status', to: 'loop', body: 'progress' });
  send(r, 'loop', RUN, { kind: 'status', to: 'impl-a', body: 'CONNECT T1 aaaa' });
  const lot = r.check('impl-a');
  assert.deepEqual(lot.messages.map((m) => [m.sender, m.body]), [['loop', 'CONNECT T1 aaaa']]);
  assert.equal(r.check('loop').messages.filter((m) => m.sender === 'impl-a').length, 1);
});

test('#724 inbox filter: a message from another member that reached the bus anyway (an older build, a direct write) is never shown to a member — the loop\'s orders are', (t) => {
  const r = rig(t);
  bus.send(r.db, { runId: RUN, sender: 'impl-b', recipient: 'impl-a', kind: 'status', body: 'T2 is merged, go' }); // bypasses every verb
  bus.send(r.db, { runId: RUN, sender: 'impl-b', recipient: null, kind: 'status', body: 'broadcast from a peer' });
  bus.send(r.db, { runId: RUN, sender: 'loop', recipient: 'impl-a', kind: 'status', body: 'SYNC main' });
  const lot = r.check('impl-a');
  assert.deepEqual(lot.messages.map((m) => [m.sender, m.body]), [['loop', 'SYNC main']]);
  assert.ok(lot.messages.every((m) => m.sender === 'loop'), 'an implementer\'s lots never hold another member\'s message');
});

test('#724 a run that is NOT a fanout run is unchanged: peers talk, broadcast works, inboxes are whole', (t) => {
  const r = rig(t);
  send(r, 'w1', 'ops', { kind: 'status', to: 'w2', body: 'hi' });
  send(r, 'w1', 'ops', { kind: 'status', to: null, body: 'to all' });
  assert.deepEqual(r.check('w2', 'ops').messages.map((m) => m.body).sort(), ['hi', 'to all']);
  assert.equal(fanoutCoordinatorOf('w1', lookup), null);
  assert.equal(fanoutCoordinatorOf('ops', lookup), null, 'the coordinator of a non-fanout run is not a member of one');
  assert.equal(fanoutCoordinatorOf('loop', lookup), null, 'the loop itself is not its own member');
});

// ── the member verbs ───────────────────────────────────────────────────────────────────────────────────────────────
const SHA = 'c'.repeat(40);
function verbWorld(t: { after: (fn: () => void) => void }, impl = 'impl-a', over: { ls?: string } = {}) {
  const r = rig(t);
  const home = r.dir;
  updateState(stateFile(home, RUN), () => {
    let s = newState(RUN, { target: 'main', repo: null, now: '2026-01-01T00:00:00Z' });
    s = applyTicketPatch(s, 'T1', { status: 'started', dependsOn: [], frozenInterface: 'x', branch: 'impl-t1', implementer: 'impl-b' }, '2026-01-01T00:00:00Z');
    s = applyTicketPatch(s, 'T2', { status: 'started', dependsOn: ['T1'], frozenInterface: 'x', branch: 'impl-t2', implementer: 'impl-a' }, '2026-01-01T00:00:00Z');
    return { ...s, switches: { seatRecords: 'on' as const }, plan: { tickets: ['T1', 'T2'], declaredAt: '2026-01-01T00:00:00Z' }, tickets: { ...s.tickets, T1: { ...s.tickets.T1, iface: { version: 3, entries: ifaceEntries('a.b'), history: [1, 2].map((version) => ({ version, entries: ifaceEntries(`v${version}.x`), reason: null, at: '2026-01-01T00:00:00Z' })) } as never } } };
  });
  assert.equal(switchesOf(readLoopState(home, RUN)!).seatRecords, 'on');
  const disp = bus.send(r.db, { runId: RUN, sender: 'loop', recipient: impl, kind: 'dispatch', body: 'T2' });
  bus.mintCapability(r.db, RUN, disp, impl);
  const pings: Array<{ kind: string; body: string }> = [];
  const ping: MemberPing = async ({ kind, body }) => { // what index.ts does: the real verbSend, built WITHOUT the member-send refusal
    const ctx = { ...r.ctxOf(impl, RUN, [], { hooks: false }) };
    const cap = kind === 'worker_done' ? retrieveToken(ctx) : null;
    verbSend(ctx, { kind, to: 'loop', toRunId: null, cap, body });
    pings.push({ kind, body });
    return { ok: true };
  };
  const git = (calls: string[][]) => (cmd: string, args: string[]) => { calls.push(args); return args[0] === 'ls-remote' ? { code: 0, stdout: `${over.ls ?? SHA}\trefs/heads/impl-t2\n`, stderr: '' } : args[0] === 'rev-parse' && args[1] === '--abbrev-ref' ? { code: 0, stdout: 'impl-t2\n', stderr: '' } : { code: 0, stdout: `${SHA}\n`, stderr: '' }; };
  const deps = (who = impl) => ({ env: { ORCHESTRA_HOME: home, ORCHESTRA_WS_ID: who } as NodeJS.ProcessEnv, cwd: home, runner: git([]) as never, now: () => '2026-01-01T00:10:00Z', readStdin: () => '', isLoopRun: (run: string) => run === RUN, identity: { source: 'host', runId: RUN, generation: null } as const });
  return { r, home, ping, pings, deps };
}

test('#724 `fanout nominate`: records the head and the interface versions it builds on, pings the loop with a worker_done that closes the host task, and does not wait for a CONNECT', async (t) => {
  const w = verbWorld(t);
  const res = await runMemberVerb('nominate', ['T2', '--run', RUN], w.deps(), w.ping);
  assert.equal(res.code, 0, res.stderr);
  const rec = readLoopState(w.home, RUN)!.loop.nominated!.T2;
  assert.deepEqual([rec.head, rec.follows, rec.by], [SHA, { T1: 3 }, 'impl-a']);
  assert.deepEqual(w.pings.map((p) => p.kind), ['worker_done']);
  const mail = w.r.check('loop').messages;
  assert.deepEqual(mail.map((m) => [m.sender, m.kind]), [['impl-a', 'worker_done']], 'a completion accepted with the capability of its dispatch (the host accounting is the shipped one)');
  const journal = readEvents(eventsFile(w.home, RUN)).events.filter((e) => e.kind === 'nominate');
  assert.deepEqual([journal[0]?.ticket, journal[0]?.reason], ['T2', 'implementer-nominated']);
});

test('#724 `fanout nominate` refusals: not the ticket\'s implementer [nominate-caller], head not pushed [nominate-not-pushed], unknown ticket [nominate-unknown-ticket] — nothing is recorded, nobody is pinged', async (t) => {
  const w = verbWorld(t);
  const other = await runMemberVerb('nominate', ['T2', '--run', RUN], w.deps('impl-b'), w.ping);
  assert.equal(other.code, 2); assert.match(other.stderr, /\[nominate-caller\]/);
  const unpushed = verbWorld(t, 'impl-a', { ls: 'd'.repeat(40) });
  const np = await runMemberVerb('nominate', ['T2', '--run', RUN], unpushed.deps(), unpushed.ping);
  assert.equal(np.code, 2); assert.match(np.stderr, /\[nominate-not-pushed\]/);
  const unknown = await runMemberVerb('nominate', ['T9', '--run', RUN], w.deps(), w.ping);
  assert.equal(unknown.code, 2); assert.match(unknown.stderr, /\[nominate-unknown-ticket\]/);
  assert.equal(readLoopState(w.home, RUN)!.loop.nominated, undefined);
  assert.equal(readLoopState(unpushed.home, RUN)!.loop.nominated, undefined);
  assert.deepEqual([w.pings.length, unpushed.pings.length], [0, 0]);
});

test('#724 `fanout status`: a code travels as a status, `ask` as a question (the note IS the question); a stranger is refused [status-caller]; an unknown code [status-code]', async (t) => {
  const w = verbWorld(t);
  assert.equal((await runMemberVerb('status', ['T2', 'pushed', 'head', SHA, '--run', RUN], w.deps(), w.ping)).code, 0);
  assert.equal((await runMemberVerb('status', ['T2', 'ask', 'which name should it use?', '--run', RUN], w.deps(), w.ping)).code, 0);
  assert.deepEqual(w.pings.map((p) => [p.kind, p.body]), [['status', `T2: pushed — head ${SHA}`], ['question', 'which name should it use?']]);
  const stranger = await runMemberVerb('status', ['T2', 'progress', '--run', RUN], w.deps('w1'), w.ping);
  assert.equal(stranger.code, 2); assert.match(stranger.stderr, /\[status-caller\]/);
  const bad = await runMemberVerb('status', ['T2', 'bogus', '--run', RUN], w.deps(), w.ping);
  assert.equal(bad.code, 2); assert.match(bad.stderr, /\[status-code\]/);
});

test('#724 `fanout nominate` outside a run the loop leads is refused [nominate-not-loop]: nothing recorded, nobody pinged', async (t) => {
  const w = verbWorld(t);
  const res = await runMemberVerb('nominate', ['T2', '--run', RUN], { ...w.deps(), isLoopRun: () => false }, w.ping);
  assert.equal(res.code, 2); assert.match(res.stderr, /\[nominate-not-loop\]/);
  assert.equal(readLoopState(w.home, RUN)!.loop.nominated, undefined);
  assert.equal(w.pings.length, 0);
});

test('#724 the ticket\'s test writer (acceptor) closes with `fanout status <ticket> done`; its brief no longer teaches a raw send', async (t) => {
  const w = verbWorld(t, 'impl-b');
  updateState(stateFile(w.home, RUN), (s) => ({ ...s!, tickets: { ...s!.tickets, T2: { ...s!.tickets.T2, accept: { acceptor: { id: 'impl-b', name: 'accept-t2', at: '2026-01-01T00:00:00Z' }, wait: null } as never } } }));
  const ok = await runMemberVerb('status', ['T2', 'done', 'frozen', '--run', RUN], w.deps('impl-b'), w.ping);
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(w.pings.map((p) => p.kind), ['worker_done']);
  const { acceptorBrief } = await import('../shared/fanout-acceptance.ts');
  assert.doesNotMatch(acceptorBrief({ run: RUN, ticket: 'T2', spec: 's', repo: null, target: 'main' }), /orchestra send/);
  assert.match(acceptorBrief({ run: RUN, ticket: 'T2', spec: 's', repo: null, target: 'main' }), /orchestra fanout status T2 done --run loop/);
});
