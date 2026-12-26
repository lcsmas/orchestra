// #724 — the BUILT `orchestra` (dist-electron/cli.js) end to end against a real bus and a store with a no-agent coordinator: a raw `send` of a fanout member to anyone but its loop exits 2 with
// `[fanout-member-send]` and writes no row; to the loop it lands; a member's `check` holds the loop's orders only; `fanout status` is the allowed ping; a non-fanout run is unchanged. The unit halves: fanout-star-bus.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as bus from '../main/bus.ts';
import { startRun } from '../main/bus-runs.ts';
import { DEFAULT_BUS_SWITCHES } from '../shared/bus-switches.ts';
import { newState, applyTicketPatch, stateFile, updateState } from '../shared/fanout-state.ts';
import { readEvents, eventsFile } from '../shared/fanout-loop-events.ts';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist-electron', 'cli.js');
const needsBuild = { skip: existsSync(CLI) ? false : 'dist-electron/cli.js not built — run `pnpm run build:cli`' };

const LOOP = '11111111-0000-4000-8000-000000000001', A = '22222222-0000-4000-8000-00000000000a', B = '22222222-0000-4000-8000-00000000000b';
const OPS = '33333333-0000-4000-8000-000000000001', W1 = '44444444-0000-4000-8000-000000000001', W2 = '44444444-0000-4000-8000-000000000002', LEAD = '55555555-0000-4000-8000-000000000001';

function world(t: { after: (fn: () => void) => void }): string {
  const home = mkdtempSync(path.join(os.tmpdir(), 'fanout-star-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(path.join(home, 'userData', 'orchestra'), { recursive: true });
  const ws = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, ...extra });
  writeFileSync(path.join(home, 'userData', 'orchestra', 'store.json'), JSON.stringify({ workspaces: [
    ws(LEAD, 'lead', { kind: 'scratch', delegates: true }),
    ws(LOOP, 'loop', { parentId: LEAD, ownsRun: true, noAgent: true }), ws(A, 'impl-a', { parentId: LOOP }), ws(B, 'impl-b', { parentId: LOOP }),
    ws(OPS, 'ops', { parentId: LEAD, ownsRun: true }), ws(W1, 'w1', { parentId: OPS }), ws(W2, 'w2', { parentId: OPS }),
  ] }));
  const prev = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = home;
  try {
    const db = bus.openBus(bus.busPath(), {});
    try { startRun(db, { id: LOOP, kind: 'mission', coordinator: LOOP }, DEFAULT_BUS_SWITCHES); startRun(db, { id: OPS, kind: 'mission', coordinator: OPS }, DEFAULT_BUS_SWITCHES); } finally { db.close(); }
  } finally { if (prev === undefined) delete process.env.ORCHESTRA_HOME; else process.env.ORCHESTRA_HOME = prev; }
  updateState(stateFile(home, LOOP), () => {
    let s = newState(LOOP, { target: 'main', repo: null, now: '2026-01-01T00:00:00Z' });
    s = applyTicketPatch(s, 'T2', { status: 'started', dependsOn: [], branch: 'impl-t2', implementer: A }, '2026-01-01T00:00:00Z');
    return s;
  });
  return home;
}
function cli(home: string, who: string, run: string, args: string[]): { code: number; stdout: string; stderr: string } {
  const env: Record<string, string> = { ...process.env, ORCHESTRA_HOME: home, HOME: home, ORCHESTRA_WS_ID: who, ORCHESTRA_RUN_ID: run };
  for (const k of ['ORCHESTRA_SESSION_KEY', 'ORCHESTRA_WS_ID_IDENTITY', 'ORCHESTRA_COORDINATOR_GENERATION']) delete env[k];
  env.ORCHESTRA_SOCK = path.join(home, 'no-app.sock'); // this session's own host must not answer: the store file is the world of the test
  try { return { code: 0, stdout: execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }), stderr: '' }; } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? -1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}
const msgs = (r: { stdout: string }) => (JSON.parse(r.stdout) as { messages: Array<{ sender: string; body: string; kind: string }> }).messages;

test('#724 built CLI: a fanout member\'s raw send to a peer or a broadcast exits 2 [fanout-member-send], is journaled, and writes nothing', needsBuild, (t) => {
  const home = world(t);
  const peer = cli(home, A, LOOP, ['bus', 'send', '--type', 'status', '--to', B, 'T1 merged']);
  assert.equal(peer.code, 2, peer.stderr);
  assert.match(peer.stderr, /\[fanout-member-send\]/);
  const all = cli(home, A, LOOP, ['bus', 'send', '--type', 'worker_done', 'to everyone']);
  assert.equal(all.code, 2, all.stderr);
  assert.match(all.stderr, /\[fanout-member-send\]/);
  assert.equal(msgs(cli(home, B, LOOP, ['bus', 'check'])).length, 0, 'the peer holds nothing');
  const ev = readEvents(eventsFile(home, LOOP)).events.filter((e) => e.kind === 'refusal');
  assert.equal(ev.length, 2, 'both refusals are in the typed journal');
  assert.ok(ev.every((e) => e.reason === 'fanout-member-send' && e.actor === A));
});

test('#724 built CLI: the loop gets a member\'s message (any kind); the member reads the loop\'s order and nothing else; `fanout status` is the allowed ping', needsBuild, (t) => {
  const home = world(t);
  assert.equal(cli(home, A, LOOP, ['bus', 'send', '--type', 'status', '--to', LOOP, 'progress']).code, 0);
  assert.equal(cli(home, A, LOOP, ['fanout', 'status', 'T2', 'pushed', 'head abc', '--run', LOOP]).code, 0);
  assert.deepEqual(msgs(cli(home, LOOP, LOOP, ['bus', 'check'])).map((m) => [m.sender, m.kind]), [[A, 'status'], [A, 'status']]);
  assert.equal(cli(home, LOOP, LOOP, ['bus', 'send', '--type', 'status', '--to', A, 'CONNECT T1 aaaa']).code, 0);
  assert.deepEqual(msgs(cli(home, A, LOOP, ['bus', 'check'])).map((m) => [m.sender, m.body]), [[LOOP, 'CONNECT T1 aaaa']]);
});

test('#724 built CLI: a run that is not a fanout run keeps its peer sends and broadcasts', needsBuild, (t) => {
  const home = world(t);
  assert.equal(cli(home, W1, OPS, ['bus', 'send', '--type', 'status', '--to', W2, 'hi']).code, 0);
  assert.equal(cli(home, W1, OPS, ['bus', 'send', '--type', 'status', 'to all']).code, 0);
  assert.deepEqual(msgs(cli(home, W2, OPS, ['bus', 'check'])).map((m) => m.body).sort(), ['hi', 'to all']);
});

test('#724 built CLI: `fanout nominate` is judged by the run\'s coordinator mark — refused [nominate-not-loop] in a run whose coordinator is an agent, past that gate in a loop run', needsBuild, (t) => {
  const home = world(t);
  updateState(stateFile(home, OPS), () => {
    let s = newState(OPS, { target: 'main', repo: null, now: '2026-01-01T00:00:00Z' });
    s = applyTicketPatch(s, 'T2', { status: 'started', dependsOn: [], branch: 'impl-t2', implementer: W1 }, '2026-01-01T00:00:00Z');
    return s;
  });
  const plain = cli(home, W1, OPS, ['fanout', 'nominate', 'T2', '--run', OPS]);
  assert.equal(plain.code, 2, plain.stderr); assert.match(plain.stderr, /\[nominate-not-loop\]/);
  const inLoop = cli(home, A, LOOP, ['fanout', 'nominate', 'T2', '--run', LOOP]); // cwd is not a git repo here: it stops at [nominate-no-head], i.e. AFTER the loop gate
  assert.equal(inLoop.code, 2, inLoop.stderr); assert.match(inLoop.stderr, /\[nominate-no-head\]/);
});
