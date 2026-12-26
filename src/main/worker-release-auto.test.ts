// #351 — the host covers a forgotten Congé, driven end to end: the BUILT `orchestra` writes worker_done / dispatch / ask to a real bus, the real sweep reads it with an injected clock, the real
// reminder is read by the launcher's `bus check`, a Pause is the real pause row + gate. `giveWorkerRelease` is only recorded here: the real one and the real archive run in worker-release.test.ts (`#351` tests).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as bus from './bus.ts';
import { startRun } from './bus-runs.ts';
import { pauseRefusalWith, setRunPause } from './bus-pause.ts';
import { finishedAwaitingWorkerRelease, hostWorkerReleaseLapsed, sweepAutoWorkerRelease, type WorkerReleaseAutoDeps } from './worker-release-auto.ts';
import { DEFAULT_BUS_SWITCHES } from '../shared/bus-switches.ts';
import { normalizeWorkerReleaseDelayHours } from '../shared/worker-release-auto.ts';
import { runIdOf } from '../shared/run-position.ts';
import type { Workspace } from '../shared/types.ts';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist-electron', 'cli.js');
const needsBuild = { skip: existsSync(CLI) ? false : 'dist-electron/cli.js not built — run `pnpm run build:cli`' };

const HOUR = 3_600_000;
const L = '11111111-0000-4000-8000-000000000001', W = '22222222-0000-4000-8000-000000000001', G = '33333333-0000-4000-8000-000000000001';

interface World {
  home: string;
  db: bus.BusDb;
  store: Map<string, Workspace>;
  given: Array<{ id: string; by: string; at: number }>;
  clock: { now: number };
  delay: { hours: unknown };
  /** No-agent workspaces whose command runs. */
  alive: Set<string>;
  cli(who: string, args: string[], run?: string): string;
  deps(): WorkerReleaseAutoDeps;
  sweep(): Promise<string[]>;
  /** A new bus connection, as after a restart of the daemon host. */
  restart(): void;
  doneAt(): number;
  done(worker?: string): void;
}

function world(t: { after: (fn: () => void) => void }): World {
  const home = mkdtempSync(path.join(os.tmpdir(), 'conge-auto-'));
  mkdirSync(path.join(home, 'userData', 'orchestra'), { recursive: true });
  const ws = (id: string, name: string, extra: Partial<Workspace> = {}): Workspace => ({ id, name, branch: name, status: 'idle', ...extra }) as Workspace;
  const store = new Map<string, Workspace>([
    [L, ws(L, 'launcher', { kind: 'scratch', delegates: true, ownsRun: true })],
    [W, ws(W, 'worker', { parentId: L, namedByParent: L })],
  ]);
  const persist = () => writeFileSync(path.join(home, 'userData', 'orchestra', 'store.json'), JSON.stringify({ workspaces: [...store.values()] }));
  persist();
  const prev = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = home;
  const file = bus.busPath();
  if (prev === undefined) delete process.env.ORCHESTRA_HOME;
  else process.env.ORCHESTRA_HOME = prev;
  let db = bus.openBus(file, {});
  startRun(db, { id: L, kind: 'mission', coordinator: L }, { ...DEFAULT_BUS_SWITCHES, pause: true });
  t.after(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  const w: World = {
    home,
    get db() { return db; },
    store,
    given: [],
    alive: new Set(),
    clock: { now: Date.now() },
    delay: { hours: undefined },
    restart() {
      db.close();
      db = bus.openBus(file, {});
    },
    cli(who, args, run = L) {
      persist();
      const env: Record<string, string> = { ...(process.env as Record<string, string>), ORCHESTRA_HOME: home, HOME: home, ORCHESTRA_WS_ID: who, ORCHESTRA_RUN_ID: run, ORCHESTRA_SOCK: path.join(home, 'no-app.sock') };
      for (const k of ['ORCHESTRA_SESSION_KEY', 'ORCHESTRA_WS_ID_IDENTITY', 'ORCHESTRA_COORDINATOR_GENERATION']) delete env[k];
      return execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
    },
    sweep: () => sweepAutoWorkerRelease(w.deps()),
    deps() {
      const getWorkspace = (id: string) => store.get(id);
      const deps: WorkerReleaseAutoDeps = {
        now: () => w.clock.now,
        delayHours: () => normalizeWorkerReleaseDelayHours(w.delay.hours),
        db: () => db,
        workspaces: () => [...store.values()],
        getWorkspace,
        runIdOf: (x) => runIdOf(x, getWorkspace),
        turnStartAt: (x) => x.lastTurnStartAt ?? null,
        paused: (x) => pauseRefusalWith({ getBus: () => db, getWorkspace }, x, 'auto') !== null,
        commandAlive: (x) => w.alive.has(x.id),
        giveWorkerRelease: async (id, by) => { // records what #350's giveWorkerRelease does to an idle worker
          const x = store.get(id)!;
          const conge = { by, at: w.clock.now, outcome: 'archived' as const };
          store.set(id, { ...x, conge, archived: true });
          w.given.push({ id, by, at: conge.at });
          return { ok: true, conge };
        },
        log: () => undefined,
      };
      return deps;
    },
    doneAt() {
      return (db.prepare("SELECT MAX(created_at) AS at FROM messages WHERE kind='worker_done' AND sender=?").get(W) as { at: number }).at;
    },
    done(worker = W) {
      w.cli(worker, ['bus', 'send', '--type', 'worker_done', '--to', L, 'the work is done']);
    },
  };
  return w;
}

const reminders = (checkJson: string): string[] => (JSON.parse(checkJson) as { messages: Array<{ reminder?: string }> }).messages.flatMap((m) => (m.reminder ? [m.reminder] : []));
const lotOf = (checkJson: string): number => (JSON.parse(checkJson) as { lot: number }).lot;

test('#351-1 one worker_done gives exactly one reminder, across repeated sweeps and a restart', needsBuild, async (t) => {
  const w = world(t);
  w.done();
  const first = w.cli(L, ['bus', 'check']);
  assert.equal(reminders(first).length, 1);
  assert.match(reminders(first)[0], new RegExp(`orchestra workspace release ${W}`));
  assert.match(reminders(first)[0], new RegExp(`orchestra bus send --type dispatch --to ${W}`));
  let extra = 0;
  for (let i = 0; i < 3; i++) await w.sweep();
  w.restart();
  await w.sweep();
  extra += reminders(w.cli(L, ['bus', 'check'])).length; // the lot replayed, unacked
  w.cli(L, ['bus', 'ack', String(lotOf(first))]);
  extra += reminders(w.cli(L, ['bus', 'check'])).length;
  assert.equal(extra, 0, 'never a second reminder for the same report');
  assert.equal((w.db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n, 1, 'no message was added for the launcher: the reminder starts no turn');
  w.done();
  assert.equal(reminders(w.cli(L, ['bus', 'check'])).length, 1, 'a second worker_done gives its own one');
});

test('#351-1 no reminder under the report of a worker the Congé does not cover', needsBuild, (t) => {
  const w = world(t);
  w.store.set(W, { ...w.store.get(W)!, namedByParent: undefined }); // attached by a human: not agent-spawned
  w.done();
  assert.equal(reminders(w.cli(L, ['bus', 'check'])).length, 0);
});

test('#351-2 with an injected clock, a finished worker is archived at 24 h, not before', needsBuild, async (t) => {
  const w = world(t);
  w.done();
  const at = w.doneAt();
  w.clock.now = at + 24 * HOUR - 1;
  assert.deepEqual(await w.sweep(), []);
  assert.equal(w.store.get(W)!.archived, undefined);
  w.restart();
  w.clock.now = at + 24 * HOUR;
  assert.deepEqual(await w.sweep(), [W]);
  assert.equal(w.store.get(W)!.archived, true);
  assert.equal(w.store.get(W)!.conge!.by, 'host', 'the record names the host as the giver');
  assert.deepEqual(await w.sweep(), []);
  assert.equal(w.given.length, 1);
  // a human's unarchive is not undone by the same report
  w.store.set(W, { ...w.store.get(W)!, archived: false });
  w.clock.now += 100 * HOUR;
  assert.deepEqual(await w.sweep(), []);
});

test('#351-3 a dispatch prevents it (and a new worker_done re-arms it)', needsBuild, async (t) => {
  const w = world(t);
  w.done();
  const at = w.doneAt();
  w.cli(L, ['bus', 'send', '--type', 'dispatch', '--to', W, 'more work']);
  w.clock.now = at + 100 * HOUR;
  assert.deepEqual(await w.sweep(), []);
  w.done();
  w.clock.now = w.doneAt() + 24 * HOUR;
  assert.deepEqual(await w.sweep(), [W]);
});

test('#351-3 a dispatch from a grandparent, filed in another run, prevents it too', needsBuild, async (t) => {
  const w = world(t);
  const LEAD = '55555555-0000-4000-8000-000000000001';
  startRun(w.db, { id: LEAD, kind: 'mission', coordinator: LEAD }, DEFAULT_BUS_SWITCHES);
  w.done();
  bus.send(w.db, { runId: LEAD, sender: LEAD, recipient: W, kind: 'dispatch', body: 'more work' });
  w.clock.now = w.doneAt() + 100 * HOUR;
  assert.deepEqual(await w.sweep(), []);
});

test('#351-3 a turn prevents it: a later turn restarts the 24 h, a running one holds it', needsBuild, async (t) => {
  const w = world(t);
  w.done();
  const at = w.doneAt();
  w.store.set(W, { ...w.store.get(W)!, lastTurnStartAt: at + 23 * HOUR }); // the human typed to it
  w.clock.now = at + 24 * HOUR;
  assert.deepEqual(await w.sweep(), []);
  w.clock.now = at + 47 * HOUR - 1;
  assert.deepEqual(await w.sweep(), []);
  w.store.set(W, { ...w.store.get(W)!, status: 'running' });
  w.clock.now = at + 47 * HOUR;
  assert.deepEqual(await w.sweep(), []);
  w.store.set(W, { ...w.store.get(W)!, status: 'idle' });
  assert.deepEqual(await w.sweep(), [W]);
});

test('#351-3 an open question prevents it until it is answered', needsBuild, async (t) => {
  const w = world(t);
  w.done();
  const seq = w.cli(W, ['bus', 'ask', '--to', L, 'may I delete the old table?']).trim();
  w.clock.now = w.doneAt() + 25 * HOUR;
  assert.deepEqual(await w.sweep(), []);
  w.cli(L, ['bus', 'send', '--type', 'status', '--to', W, '--thread', seq, 'no']);
  assert.deepEqual(await w.sweep(), [W]);
});

test('#351-3 an open gate prevents it until it is resolved', needsBuild, async (t) => {
  const w = world(t);
  w.done();
  const gate = bus.openGate(w.db, L, W, 'ship or wait?', L);
  w.clock.now = w.doneAt() + 25 * HOUR;
  assert.deepEqual(await w.sweep(), []);
  bus.resolveGate(w.db, gate, 'ship', L);
  assert.deepEqual(await w.sweep(), [W]);
});

test('#351-3 an unfinished descendant prevents it until that descendant is finished', needsBuild, async (t) => {
  const w = world(t);
  w.done();
  w.store.set(G, { id: G, name: 'grandchild', branch: 'grandchild', status: 'idle', parentId: W, namedByParent: W } as Workspace);
  w.clock.now = w.doneAt() + 25 * HOUR;
  assert.deepEqual(await w.sweep(), []);
  assert.equal(w.store.get(W)!.archived, undefined);
  // the child finishes but ITS child has not: still held
  const GG = '44444444-0000-4000-8000-000000000001';
  w.store.set(GG, { id: GG, name: 'great', branch: 'great', status: 'idle', parentId: G, namedByParent: G } as Workspace);
  bus.send(w.db, { runId: W, sender: G, recipient: W, kind: 'worker_done', body: 'done too' });
  w.clock.now = Date.now() + 25 * HOUR;
  assert.ok(!(await w.sweep()).includes(W));
  w.store.set(G, { ...w.store.get(G)!, archived: true }); // an archived intermediate hides nothing
  assert.ok(!(await w.sweep()).includes(W));
  w.store.set(GG, { ...w.store.get(GG)!, archived: true }); // gone: nothing left to wait for
  assert.ok((await w.sweep()).includes(W));
});

test('#351-4 a finished worker the Congé does not cover is never archived either', needsBuild, async (t) => {
  const w = world(t);
  w.store.set(W, { ...w.store.get(W)!, namedByParent: undefined });
  w.done();
  w.clock.now = w.doneAt() + 1000 * HOUR;
  assert.deepEqual(await w.sweep(), []);
});

test('#351-3 a Pause prevents it until the Reprise', needsBuild, async (t) => {
  const w = world(t);
  w.done();
  assert.equal(setRunPause(w.db, L, true, L), 'paused');
  w.clock.now = w.doneAt() + 25 * HOUR;
  assert.deepEqual(await w.sweep(), []);
  assert.equal(setRunPause(w.db, L, false, L), 'lifted');
  assert.deepEqual(await w.sweep(), [W]);
});

test('#351-4 a worker that never sent worker_done is never archived', needsBuild, async (t) => {
  const w = world(t);
  w.cli(W, ['bus', 'send', '--type', 'status', '--to', L, 'still looking']);
  for (const h of [24, 1000, 100_000]) {
    w.clock.now = Date.now() + h * HOUR;
    assert.deepEqual(await w.sweep(), []);
  }
  assert.equal(w.store.get(W)!.archived, undefined);
  assert.deepEqual(finishedAwaitingWorkerRelease({ workspaces: () => [...w.store.values()], getWorkspace: (id) => w.store.get(id), runIdOf: (x) => runIdOf(x, (id) => w.store.get(id)) }, w.db, L), { total: 0, inRun: 0 });
});

test('#351-5 delay 0 archives nothing', needsBuild, async (t) => {
  const w = world(t);
  w.done();
  w.delay.hours = 0;
  w.clock.now = w.doneAt() + 100_000 * HOUR;
  assert.deepEqual(await w.sweep(), []);
  assert.equal(w.store.get(W)!.archived, undefined);
  w.delay.hours = 48;
  w.clock.now = w.doneAt() + 48 * HOUR - 1;
  assert.deepEqual(await w.sweep(), []);
  w.clock.now += 1;
  assert.deepEqual(await w.sweep(), [W]);
});

test('#351 bus status counts the finished workers still waiting for a Congé', needsBuild, async (t) => {
  const w = world(t);
  const count = (run: string) => finishedAwaitingWorkerRelease({ workspaces: () => [...w.store.values()], getWorkspace: (id) => w.store.get(id), runIdOf: (x) => runIdOf(x, (id) => w.store.get(id)) }, w.db, run);
  w.done();
  assert.deepEqual(count(L), { total: 1, inRun: 1 });
  assert.deepEqual(count('other'), { total: 1, inRun: 0 });
  w.store.set(W, { ...w.store.get(W)!, ownsRun: true }); // a sub-coordinator still counts in its launcher's run
  startRun(w.db, { id: W, kind: 'vague', coordinator: W, parentRunId: L }, DEFAULT_BUS_SWITCHES);
  assert.deepEqual(count(L), { total: 1, inRun: 1 });
  w.store.set(W, { ...w.store.get(W)!, conge: { by: L, at: Date.now(), outcome: 'pending' } }); // released, not archived yet: no longer waiting for one
  assert.deepEqual(count(L), { total: 0, inRun: 0 });
  w.store.set(W, { ...w.store.get(W)!, conge: undefined });
  w.clock.now = w.doneAt() + 24 * HOUR;
  await w.sweep();
  assert.deepEqual(count(L), { total: 0, inRun: 0 });
});

/** A grandchild that finished and cannot be released itself (not agent-spawned): it only holds its parent. */
function finishedChild(w: World): void {
  w.store.set(G, { id: G, name: 'grandchild', branch: 'grandchild', status: 'idle', parentId: W } as Workspace);
  bus.send(w.db, { runId: W, sender: G, recipient: W, kind: 'worker_done', body: 'done' });
}
const subCoordinator = (w: World): void => {
  w.store.set(W, { ...w.store.get(W)!, ownsRun: true });
  startRun(w.db, { id: W, kind: 'vague', coordinator: W, parentRunId: L }, DEFAULT_BUS_SWITCHES);
};
const patch = (w: World, id: string, p: Partial<Workspace>) => w.store.set(id, { ...w.store.get(id)!, ...p });

test('#351-3 a question asked before the worker owned a run still holds it', needsBuild, async (t) => {
  const w = world(t);
  const seq = w.cli(W, ['bus', 'ask', '--to', L, 'may I?']).trim();
  subCoordinator(w);
  w.done();
  w.clock.now = w.doneAt() + 25 * HOUR;
  assert.deepEqual(await w.sweep(), []);
  w.cli(L, ['bus', 'send', '--type', 'status', '--to', W, '--thread', seq, 'yes']);
  assert.deepEqual(await w.sweep(), [W]);
});

test('#351-3 a gate the worker opened before it owned a run still holds it', needsBuild, async (t) => {
  const w = world(t);
  const gate = bus.openGate(w.db, L, W, 'ship or wait?');
  subCoordinator(w);
  w.done();
  w.clock.now = w.doneAt() + 25 * HOUR;
  assert.deepEqual(await w.sweep(), []);
  bus.resolveGate(w.db, gate, 'ship', L);
  assert.deepEqual(await w.sweep(), [W]);
});

test('#351-3 a sub-coordinator whose question was answered from another run is released', needsBuild, async (t) => {
  const w = world(t);
  subCoordinator(w);
  const seq = w.cli(W, ['bus', 'ask', '--to', L, 'may I?'], W).trim();
  w.cli(L, ['bus', 'send', '--type', 'status', '--to', W, '--thread', seq, 'yes']);
  const runOf = (where: string) => (w.db.prepare(`SELECT run_id FROM messages WHERE ${where}`).get() as { run_id: string }).run_id;
  assert.notEqual(runOf(`sequence = ${Number(seq)}`), runOf(`thread_id = '${Number(seq)}'`), 'the case: question and reply sit in two runs');
  w.done();
  w.clock.now = w.doneAt() + 24 * HOUR;
  assert.deepEqual(await w.sweep(), [W]);
});

test('#351-3 an open gate addressed to the worker prevents it', needsBuild, async (t) => {
  const w = world(t);
  w.done();
  const gate = bus.openGate(w.db, L, L, 'which table?', W);
  w.clock.now = w.doneAt() + 25 * HOUR;
  assert.deepEqual(await w.sweep(), []);
  bus.resolveGate(w.db, gate, 'the old one', W);
  assert.deepEqual(await w.sweep(), [W]);
});

test('#351-3 a worker waiting on the human, or with a queued prompt, is not released', needsBuild, async (t) => {
  const w = world(t);
  w.done();
  w.clock.now = w.doneAt() + 25 * HOUR;
  patch(w, W, { status: 'waiting' });
  assert.deepEqual(await w.sweep(), []);
  patch(w, W, { status: 'idle', sdkPendingPrompts: [{}] as Workspace['sdkPendingPrompts'] });
  assert.deepEqual(await w.sweep(), []);
  patch(w, W, { sdkPendingPrompts: [] });
  assert.deepEqual(await w.sweep(), [W]);
});

test('#351-3 a finished descendant in a turn, with an open question, or with a live command still holds', needsBuild, async (t) => {
  const w = world(t);
  w.done();
  finishedChild(w);
  w.clock.now = Date.now() + 25 * HOUR;
  patch(w, G, { status: 'running' });
  assert.deepEqual(await w.sweep(), []);
  patch(w, G, { status: 'idle' });
  const gate = bus.openGate(w.db, W, G, 'which table?');
  assert.deepEqual(await w.sweep(), []);
  bus.resolveGate(w.db, gate, 'the old one', W);
  patch(w, G, { noAgent: true });
  w.alive.add(G);
  assert.deepEqual(await w.sweep(), []);
  w.alive.delete(G);
  assert.deepEqual(await w.sweep(), [W]);
});

test('#351-3 a pending host Congé lapses on « off », a later turn, a queued prompt, a question or an unfinished descendant', needsBuild, (t) => {
  const w = world(t);
  w.done();
  const at = Date.now();
  patch(w, W, { conge: { by: 'host', at, outcome: 'pending' }, lastTurnStartAt: at - 1 });
  const lapsed = () => hostWorkerReleaseLapsed(w.deps(), w.db, w.store.get(W)!);
  const base = w.store.get(W)!;
  assert.equal(lapsed(), false);
  for (const p of [{ lastTurnStartAt: at + 1 }, { sdkPendingPrompts: [{}] as Workspace['sdkPendingPrompts'] }, { status: 'waiting' as const }]) {
    patch(w, W, p);
    assert.equal(lapsed(), true, JSON.stringify(p));
    w.store.set(W, base);
  }
  w.delay.hours = 0;
  assert.equal(lapsed(), true, 'off');
  w.delay.hours = 24;
  w.store.set(G, { id: G, name: 'grandchild', branch: 'grandchild', status: 'idle', parentId: W } as Workspace);
  assert.equal(lapsed(), true, 'a descendant never tasked');
});

test('#351-3 a host Congé taken back is given again; one a human’s unarchive ended is not', needsBuild, async (t) => {
  const w = world(t);
  w.done();
  const at = Date.now();
  w.clock.now = w.doneAt() + 25 * HOUR;
  patch(w, W, { conge: { by: 'host', at, outcome: 'cancelled' } });
  assert.deepEqual(await w.sweep(), []);
  patch(w, W, { congeWithdrawnAt: at });
  assert.deepEqual(await w.sweep(), [W]);
});
