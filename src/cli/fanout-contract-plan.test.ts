// #733 — `orchestra fanout contract-plan` (in process): the coordinator's verb asks the host for the single-use agent and returns when the agent's `submit` has left its checked answer on the contract point; the agent's `submit`
// is vouched by the host (only the agent recorded on the point), answers at once with the reasons, and an answer is final. The host op is the production `dispatchContractPlan`; the agent is simulated.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runFanout } from './fanout-state.ts';
import { runContractPlan } from './fanout-contract-plan.ts';
import { buildDummy, parseScenario } from '../shared/fanout-loop-dummy.ts';
import { applyPlan } from '../shared/fanout-plan.ts';
import { newState, readState, stateFile, writeStateAtomic } from '../shared/fanout-state.ts';
import { openContractPoint } from '../shared/fanout-contract-point.ts';
import { dispatchContractPlan } from '../shared/fanout-contract-plan-host.ts';

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const NOW = '2026-11-30T10:00:00.000Z';
const RUN = 'r';
const AGENT = 'agent-1';
const HEAD = 'a'.repeat(40);
const scenario = parseScenario(JSON.parse(fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'shared', 'fanout-loop-scenarios', 'contract-amended.json'), 'utf8')));

function home(): string {
  const h = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'cplan-cli-'));
  made.push(h);
  const d = buildDummy({ home: h, run: RUN, scenario });
  let s = applyPlan(newState(RUN, { target: 'main', switches: { seatRecords: 'on', minorPolicy: 'demonstrated', verifier: 'off' }, now: NOW }), d.plan, NOW);
  s = openContractPoint(s, { ticket: 'T2', contract: s.contracts![0], findings: ['contract-c-rma'], head: HEAD, tree: null, now: NOW }).state;
  s = { ...s, tickets: { ...s.tickets, T2: { ...s.tickets.T2, branch: 'impl-T2' } } };
  writeStateAtomic(stateFile(h, RUN), s);
  return h;
}
const depsOf = (h: string, vouched: string | null, stdin = '') => ({ env: { ORCHESTRA_HOME: h, ORCHESTRA_WS_ID: vouched ?? '' }, cwd: h, runner: () => ({ code: 1, stdout: '', stderr: '' }), now: () => NOW, readStdin: () => stdin, vouchedCaller: vouched } as never);
const AMEND = { decision: 'amend', reason: 'the consumer hides the line on the state, whatever the handler order', contract: { must: 'whatever the handler order, a returned parcel ends in rma with no order line holding it', trigger: { kind: 'state', name: 'parcels.state', read: ['returned_to_sender'] } } };

test('the coordinator asks, the agent submits, the verb returns the decision — and the agent is released', async () => {
  const h = home();
  const live = new Set<string>();
  const calls: string[] = [];
  const hostDeps = { home: h, now: () => NOW, isWorkspace: (id: string) => id === RUN || live.has(id), isLive: (id: string) => id === RUN || live.has(id), repoPath: () => undefined, vouches: (id: string) => id === RUN, archive: async (id: string) => { live.delete(id); },
    spawn: async () => { live.add(AGENT); return { ok: true as const, id: AGENT }; } } as never;
  let polls = 0;
  const host = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    calls.push(String(body.op));
    return (body.op === 'contract-plan-release' ? (await import('../shared/fanout-contract-plan-host.ts')).dispatchContractPlanRelease(body, hostDeps) : dispatchContractPlan(body, hostDeps)) as never;
  };
  const sleep = async (): Promise<void> => { // the agent answers during the 2nd poll, through the verb it was told to run
    if (++polls === 2) { const r = await runContractPlan(['submit', '-', '--run', RUN, '--point', '1'], depsOf(h, AGENT, JSON.stringify(AMEND)), host); assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /answer accepted \(amend\)/); }
  };
  const r = await runContractPlan(['--point', '1', '--run', RUN], depsOf(h, RUN), host, { sleep, pollMs: 1, recheckMs: 10_000_000, nowMs: () => 0 });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { contractPlan: 'answered', point: 1, decision: 'amend' });
  assert.deepEqual(calls.filter((c, i) => calls.indexOf(c) === i), ['contract-plan', 'contract-plan-release']);
  assert.equal(readState(stateFile(h, RUN))!.openPoints![0].contract!.answer!.decision, 'amend');
  assert.equal(live.has(AGENT), false, 'the single-use agent is archived once it answered');
});
test('must-FAIL: a caller the host cannot vouch asks nothing; only the recorded agent submits; a wrong answer is refused with its path and writes nothing; no answer in time is exit 1', async () => {
  const h = home();
  const host = async (): Promise<Record<string, unknown>> => ({ ok: true, op: 'contract-plan', action: 'adopt', id: AGENT, name: 'explo-cplan-r1' });
  const noVouch = await runContractPlan(['--point', '1', '--run', RUN], depsOf(h, null), host);
  assert.equal(noVouch.code, 2); assert.match(noVouch.stderr, /^\[contract-plan-caller\]/);
  const unknown = await runContractPlan(['--point', '9', '--run', RUN], depsOf(h, RUN), host);
  assert.equal(unknown.code, 2); assert.match(unknown.stderr, /^\[contract-plan-point\] run r has no contract point 9/);
  const before = fs.readFileSync(stateFile(h, RUN), 'utf8');
  const stranger = await runContractPlan(['submit', '-', '--run', RUN, '--point', '1'], depsOf(h, 'someone', JSON.stringify(AMEND)), host);
  assert.equal(stranger.code, 2); assert.match(stranger.stderr, /^\[contract-plan-caller\]/);
  assert.equal(fs.readFileSync(stateFile(h, RUN), 'utf8'), before, 'nothing written');
  // the agent is recorded on the point by the host op
  const hostDeps = { home: h, now: () => NOW, isWorkspace: () => true, isLive: () => true, repoPath: () => undefined, vouches: (id: string) => id === RUN, spawn: async () => ({ ok: true as const, id: AGENT }) } as never;
  await dispatchContractPlan({ run: RUN, point: 1, from: RUN, key: 'k' }, hostDeps);
  const wrong = await runContractPlan(['submit', '-', '--run', RUN, '--point', '1'], depsOf(h, AGENT, JSON.stringify({ ...AMEND, extra: 1 })), host);
  assert.equal(wrong.code, 2); assert.match(wrong.stderr, /answer refused \(1 reason\)[\s\S]*unknown key "extra"/);
  assert.equal(readState(stateFile(h, RUN))!.openPoints![0].contract!.answer, undefined, 'a refused answer records nothing');
  let t = 0;
  const late = await runContractPlan(['--point', '1', '--run', RUN, '--timeout', '1'], depsOf(h, RUN), host, { sleep: async () => { t += 61_000; }, pollMs: 1, recheckMs: 10_000_000, nowMs: () => t });
  assert.equal(late.code, 1); assert.match(late.stderr, /no answer for contract point 1 after 1 min/);
});
test('--print renders the agent\'s brief and spawns nothing; --help is the usage', async () => {
  const h = home();
  let asked = 0;
  const host = async (): Promise<Record<string, unknown>> => { asked++; return { ok: true }; };
  const p = await runContractPlan(['--point', '1', '--run', RUN, '--print'], depsOf(h, null), host);
  assert.equal(p.code, 0); assert.match(p.stdout, /^You answer ONE question of run r: contract c-rma \(version 1\)/); assert.equal(asked, 0);
  assert.match((await runContractPlan(['--help'], depsOf(h, null), host)).stdout, /usage: orchestra fanout contract-plan --point <n>/);
  assert.equal(runFanout(['contract-plan'], depsOf(h, null)).code === 0, false, 'the in-process state verbs do not know it: it goes through the host-vouched dispatcher in index.ts');
});
