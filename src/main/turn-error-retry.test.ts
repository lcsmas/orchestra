import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeBus, getBus, initBus } from './bus.ts';
import { sweepBusLiveness, setLivenessRoster, setLivenessSwitchReader, __setNowForTests, __resetBusLivenessForTests, __armForTests, STALE_AFTER_MS } from './bus-liveness.ts';
import { buildLivenessRoster } from './bus-liveness-roster.ts';
import { configureTurnErrorRetry, erroredSinceOf, noteTurnError, noteTurnOk, noteExternalSend } from './turn-error-retry.ts';
import type { Workspace } from '../shared/types.ts';

// #789 — the REAL main wiring on a real SQLite bus: the singleton host + the shipped roster builder + the real liveness sweep. ORCHESTRA_HOME is a temp dir (the journal and the boot bus live there).
const here = path.dirname(fileURLToPath(import.meta.url));
const src = (f: string) => fs.readFileSync(path.join(here, f), 'utf8');
const RUN = 'run-789';
const MALFORMED = 'API Error: API returned an empty or malformed response (HTTP 200) — check for a proxy or gateway intercepting the request.';
const T0 = 1_700_000_000_000;

function ws(over: Partial<Workspace>): Workspace {
  return { id: 'x', name: 'n', repoPath: '/repo', worktreePath: '/wt', branch: 'b', baseBranch: 'main', createdAt: T0, status: 'idle', agent: 'claude', lastTask: 'do it', parentId: 'ops-789', ...over } as Workspace;
}

function home(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-789-'));
  const prev = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = dir;
  initBus();
  t.after(() => { closeBus(); __resetBusLivenessForTests(); if (prev === undefined) delete process.env.ORCHESTRA_HOME; else process.env.ORCHESTRA_HOME = prev; fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

test('#789 the real host: four transient failures → ERRORED → one escalation ROW to the coordinator in its run, a typed journal on disk, and the errored clock the roster reads', (t) => {
  const dir = home(t);
  configureTurnErrorRetry({ coordinatorOf: (id) => (id === 'child' ? { id: 'ops-789', runId: RUN } : null), resend: async () => {} });
  for (let i = 0; i < 4; i++) noteTurnError('child', { message: MALFORMED, apiErrorStatus: null, input: 'the brief' });
  const rows = getBus()!.prepare("SELECT sender, recipient, body FROM messages WHERE run_id=? AND kind='escalation'").all(RUN) as { sender: string; recipient: string; body: string }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sender, 'child');
  assert.equal(rows[0].recipient, 'ops-789');
  assert.match(rows[0].body, /ERRORED since .*malformed response/);
  assert.ok(erroredSinceOf('child'));
  const journal = fs.readFileSync(path.join(dir, 'turn-errors.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).type);
  assert.deepEqual(journal, ['turn-retry', 'turn-retry', 'turn-retry', 'turn-errored', 'errored-escalation']);
  noteExternalSend('child'); // cleanup: clears the module singleton for the next test
  assert.equal(erroredSinceOf('child'), undefined);
});

test('#789 the shipped roster + the real sweep: an errored child whose dot is stuck `running` escalates after STALE_AFTER_MS; the same child NOT errored never does (the 29 h case)', (t) => {
  home(t);
  configureTurnErrorRetry({ coordinatorOf: () => null, resend: async () => {} });
  const child = ws({ id: 'stuck', status: 'running' }); // the dot the missing Stop hook left behind
  const all = [ws({ id: 'ops-789', parentId: undefined, lastTask: undefined }), child];
  const store = { workspaces: all, getWorkspace: (id: string) => all.find((w) => w.id === id) };
  let clock = T0 + 60_000;
  const arm = () => {
    __resetBusLivenessForTests();
    __setNowForTests(() => clock);
    setLivenessSwitchReader(() => true);
    setLivenessRoster(buildLivenessRoster(store, () => RUN));
    __armForTests();
  };
  const escalations = () => (getBus()!.prepare("SELECT COUNT(*) AS n FROM messages WHERE run_id=? AND kind='escalation' AND sender='stuck'").get(RUN) as { n: number }).n;
  t.mock.method(Date, 'now', () => clock);
  // control: running, nothing errored — a day later still no escalation (what happened on 2026-12-03)
  arm(); clock = T0 + 24 * 3_600_000; sweepBusLiveness();
  assert.equal(escalations(), 0, 'control: running + not errored = trusted alive');
  // errored: the member's clock starts at the error
  clock = T0 + 60_000;
  for (let i = 0; i < 4; i++) noteTurnError('stuck', { message: MALFORMED, apiErrorStatus: null, input: 'x' });
  assert.equal(erroredSinceOf('stuck'), clock);
  arm(); clock += STALE_AFTER_MS; sweepBusLiveness();
  assert.equal(escalations(), 0, 'not before the stale window');
  clock += 1; sweepBusLiveness();
  assert.equal(escalations(), 1);
  clock += 1000; sweepBusLiveness();
  assert.equal(escalations(), 1, 'one per silence');
  noteTurnOk('stuck');
  assert.equal(erroredSinceOf('stuck'), undefined);
});

// Source pins of the wiring the dummy cannot reach (agent-sdk.ts needs a live CLI): each line is the one place its rule enters the app.
test('#789 wiring: the result branch settles the dot + feeds the host, sdkSend tells it of outside sends, the roster/peers read the errored state', () => {
  const sdk = src('agent-sdk.ts');
  assert.match(sdk, /if \(errEv\.apiErrorStatus !== 429\) \{\n\s*settleErroredTurn\(session\.wsId\);\n\s*noteTurnError\(session\.wsId, \{ message: errEv\.message, apiErrorStatus: errEv\.apiErrorStatus, input: session\.lastTurnInput \?\? null \}\);/, 'an error result settles running→idle and starts the ladder (never for a 429)');
  assert.match(sdk, /else if \(\(msg as \{ is_error\?: boolean \}\)\.is_error !== true\) \{\n\s*noteTurnOk\(session\.wsId\);/, 'a clean result ends the failure run');
  assert.match(sdk, /Promise<string> \{\n\s*noteExternalSend\(wsId\);/, 'the FIRST statement of sdkSend');
  assert.match(sdk, /session\.lastTurnInput = queueEntryText\(msg\);/, 'the input kept for the retry is the turn handed to the SDK');
  assert.match(sdk, /configureTurnErrorRetry\(\{ resend: \(wsId, text\) => sdkSend\(wsId, text\) \}\);/, 'the retry is the ordinary automatic send (a Pause refuses it)');
  assert.match(src('activity.ts'), /export function settleErroredTurn\(id: string\): void \{\n\s*const ws = store\.getWorkspace\(id\);\n\s*if \(!ws \|\| ws\.archived \|\| ws\.status !== 'running'\) return;\n\s*void setStatus\(id, 'idle', finishedStopReason\(id, 'error'\)\);/);
  assert.match(src('bus-liveness-roster.ts'), /erroredSince: erroredSinceOf\(ws\.id\),/);
  assert.match(src('bus-liveness.ts'), /erroredSince: m\.erroredSince,/, 'the sweep hands the roster field to the policy');
  assert.match(src('workspaces.ts'), /\.\.\.\(erroredInfoOf\(w\.id\) \? \{ errored: erroredInfoOf\(w\.id\) as/, '`orchestra peers` carries the errored state');
  assert.match(fs.readFileSync(path.join(here, '..', 'cli', 'index.ts'), 'utf8'), /status: p\.errored \? `errored since /, 'and prints it instead of idle');
  assert.match((src('index.ts') + '\n' + src('host-services.ts')), /startTurnErrorRetry\(\);/, 'the 30-min re-escalation sweep runs');
});
