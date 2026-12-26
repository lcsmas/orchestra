// #350 Congé, end to end: the BUILT `orchestra` CLI against a real host process (scripts/testkit/conge-host.ts: the product's store, bus, hooks socket,
// `/call` route, events spool, Réveil and Congé sweep), real git worktrees, a real bus file. Turns are the hook's own spool lines.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const CLI = path.join(repoRoot, 'dist-electron', 'cli.js');
const skip = existsSync(CLI) ? false : 'dist-electron/cli.js absent — run `pnpm run build:cli`';

const tmpRoot = realpathSync(mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'conge-')));
const bundle = path.join(repoRoot, 'node_modules', '.cache', `conge-host-${process.pid}.cjs`);
const hosts = new Set<ChildProcess>();
after(() => {
  for (const h of hosts) h.kill('SIGKILL');
  rmSync(bundle, { force: true });
  rmSync(tmpRoot, { recursive: true, force: true });
});

let built: Promise<void> | null = null;
function buildHost(): Promise<void> {
  return (built ??= (async () => {
    const rq = createRequire(path.join(repoRoot, 'package.json'));
    let esbuild: { build: (o: unknown) => Promise<unknown> };
    try {
      esbuild = rq('esbuild');
    } catch {
      const hit = globSync(path.join(repoRoot, 'node_modules/.pnpm/esbuild@*/node_modules/esbuild'));
      if (!hit.length) throw new Error('esbuild not resolvable — run `pnpm install` (a skip would be a false green)');
      esbuild = rq(hit[0]!);
    }
    const stub = path.join(tmpRoot, 'electron-stub.cjs');
    // OWN keys only survive esbuild's ESM interop: name what the host imports
    writeFileSync(stub, 'module.exports = { ipcMain: { handle() {}, on() {}, removeHandler() {} }, app: { getPath: () => process.env.CONGE_RIG_DIR, on() {}, getVersion: () => "0.0.0" } };\n');
    mkdirSync(path.dirname(bundle), { recursive: true });
    await esbuild.build({ entryPoints: [path.join(repoRoot, 'scripts/testkit/conge-host.ts')], outfile: bundle, bundle: true, format: 'cjs', platform: 'node', alias: { electron: stub }, external: ['better-sqlite3', 'node-pty'], logLevel: 'silent' });
  })());
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(what: string, probe: () => Promise<boolean> | boolean, ms = Number(process.env.CONGE_UNTIL_MS) || 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await probe())) {
    if (Date.now() > end) assert.fail(`timed out waiting for: ${what}`);
    await sleep(50);
  }
}
/** Long enough for several passes of the sweep (100 ms here): what did not happen by now is held, not late. */
const settle = (): Promise<void> => sleep(700);

interface Made { id: string; key: string; worktreePath: string }
interface Ws { id: string; archived?: boolean; archivedAt?: number; status: string; conge?: { by: string; at: number; outcome: string } }
type Spec = { name: string; parent?: string; agent?: boolean; noAgent?: boolean; sandbox?: boolean };

const TEAM: Spec[] = [{ name: 'lead' }, { name: 'impl-a', parent: 'lead', agent: true }];

async function rig(specs: Spec[] = TEAM, sweepMs = 100) {
  await buildHost();
  const dir = mkdtempSync(path.join(tmpRoot, 'r-'));
  const home = path.join(dir, 'home');
  const env = {
    PATH: process.env.PATH!,
    HOME: dir,
    ORCHESTRA_HOME: home,
    CONGE_RIG_DIR: dir,
    ORCHESTRA_CONGE_SWEEP_MS: String(sweepMs),
    NODE_PATH: path.join(repoRoot, 'node_modules'),
  };
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  mkdirSync(home, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');

  let host: ChildProcess;
  let sock = '';
  let n = 0;
  const waiting = new Map<number, { ok: (v: unknown) => void; no: (e: Error) => void }>();
  let log = '';
  async function start(): Promise<void> {
    host = spawn(process.execPath, [bundle], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    hosts.add(host);
    host.stdout!.on('data', (d) => (log += d));
    host.stderr!.on('data', (d) => (log += d));
    await new Promise<void>((ok, no) => {
      host.once('exit', (c) => no(new Error(`host exited ${c}: ${log.slice(-3000)}`)));
      host.on('message', (m: { n: number; result?: unknown; error?: string }) => {
        if (m.n === 0) return (sock = (m.result as { sock: string }).sock), ok();
        const w = waiting.get(m.n)!;
        waiting.delete(m.n);
        if (m.error) w.no(new Error(m.error));
        else w.ok(m.result);
      });
    });
  }
  const call = <T = unknown>(op: string, args: unknown = {}): Promise<T> =>
    new Promise<T>((ok, no) => {
      waiting.set(++n, { ok: ok as (v: unknown) => void, no });
      host.send({ n, op, args });
    });
  async function stop(): Promise<void> {
    const gone = new Promise((r) => host.once('exit', r));
    host.kill('SIGKILL');
    await gone;
    hosts.delete(host);
  }

  await start();
  const made = await call<Record<string, Made>>('setup', { repo, specs });
  const ws = (name: string): Promise<Ws> => call<Ws>('ws', { id: made[name]!.id });
  /** `orchestra …` as typed in a shell; `as` = from that workspace's agent session. */
  const cli = (argv: string[], as?: string): Promise<{ exit: number; out: string; err: string }> =>
    new Promise((resolve) => {
      const identity = as ? { ORCHESTRA_WS_ID: made[as]!.id, ORCHESTRA_SESSION_KEY: made[as]!.key } : {};
      execFile(process.execPath, [CLI, ...argv], { env: { ...env, ...identity, ORCHESTRA_SOCK: sock }, cwd: dir, timeout: 30_000 }, (e, out, err) =>
        resolve({ exit: e ? Number((e as { code?: number }).code ?? 1) : 0, out, err }),
      );
    });
  const ran = async (argv: string[], as?: string): Promise<string> => {
    const o = await cli(argv, as);
    assert.equal(o.exit, 0, `orchestra ${argv.join(' ')} → ${o.exit}: ${o.err}\n${log.slice(-2000)}`);
    return o.out;
  };
  const release = (name: string, as = 'lead') => cli(['workspace', 'release', made[name]!.id], as);
  const released = async (name: string, as = 'lead') => JSON.parse(await ran(['workspace', 'release', made[name]!.id, '--json'], as)) as { by: string; at: number; outcome: string };
  const dispatch = (name: string, body: string, as = 'lead') => cli(['bus', 'send', '--type', 'dispatch', '--to', made[name]!.id, body], as);
  let seq = 0;
  /** A hook line in the workspace's event spool, as the agent's own hooks append it. */
  const hook = async (name: string, event: 'submit' | 'stop'): Promise<void> => {
    const events = path.join(home, 'events');
    mkdirSync(events, { recursive: true });
    appendFileSync(path.join(events, `${made[name]!.id}.jsonl`), `${JSON.stringify({ seq: ++seq, event })}\n`);
    // after a `stop` a Congé may archive at once: the turn is over as soon as the status left `running`
    await until(`${name} ${event}`, async () => ((await ws(name)).status === 'running') === (event === 'submit'));
  };
  const archived = (name: string) => until(`${name} archived`, async () => (await ws(name)).archived === true);
  const live = async (name: string): Promise<void> => assert.notEqual((await ws(name)).archived, true, `${name} must still be live`);
  return { dir, home, made, call, cli, ran, ws, release, released, dispatch, hook, archived, live, stop, start };
}

test('an idle worker is archived; a worker in a turn is archived only after that turn ends', { skip }, async () => {
  const r = await rig([...TEAM, { name: 'impl-busy', parent: 'lead', agent: true }]);
  const idle = await r.released('impl-a');
  assert.equal(idle.outcome, 'archived', 'idle: applied at once');
  assert.equal(idle.by, r.made.lead!.id);
  const a = await r.ws('impl-a');
  assert.equal(a.archived, true);
  assert.ok(a.archivedAt, 'archived like any other archive');
  assert.ok(existsSync(r.made['impl-a']!.worktreePath), 'the worktree stays on disk');

  await r.hook('impl-busy', 'submit');
  assert.equal((await r.released('impl-busy')).outcome, 'pending');
  await settle();
  await r.live('impl-busy');
  await r.hook('impl-busy', 'stop');
  await r.archived('impl-busy');
  assert.equal((await r.ws('impl-busy')).conge?.outcome, 'archived');
});

test('a pending Congé is carried out after a restart of the daemon host', { skip }, async () => {
  const r = await rig();
  await r.hook('impl-a', 'submit');
  const given = await r.released('impl-a');
  assert.equal(given.outcome, 'pending');
  const storeFile = path.join(r.home, 'userData', 'orchestra', 'store.json');
  await until('the Congé on disk', () => readFileSync(storeFile, 'utf8').includes('"outcome": "pending"') || readFileSync(storeFile, 'utf8').includes('"outcome":"pending"'));
  await r.stop(); // the host dies with the turn still in flight
  await r.start();
  await r.archived('impl-a');
  assert.deepEqual((await r.ws('impl-a')).conge, { ...given, outcome: 'archived' }, 'who, when and the outcome survived');
});

test('a dispatch after the Congé cancels it; a dispatch before it has no effect', { skip }, async () => {
  const r = await rig([...TEAM, { name: 'impl-b', parent: 'lead', agent: true }]);
  await r.hook('impl-a', 'submit');
  assert.equal((await r.released('impl-a')).outcome, 'pending');
  assert.equal((await r.dispatch('impl-a', 'one more thing')).exit, 0);
  await until('cancelled', async () => (await r.ws('impl-a')).conge?.outcome === 'cancelled');
  await r.hook('impl-a', 'stop');
  await settle();
  await r.live('impl-a');

  await r.hook('impl-b', 'submit');
  assert.equal((await r.dispatch('impl-b', 'before the Congé')).exit, 0);
  await sleep(20);
  assert.equal((await r.released('impl-b')).outcome, 'pending');
  await r.hook('impl-b', 'stop');
  await r.archived('impl-b');
});

test('a dispatch a released descendant had before the archive brings nothing back', { skip }, async () => {
  const r = await rig([...TEAM, { name: 'impl-child', parent: 'impl-a', agent: true }]);
  await r.hook('impl-a', 'submit');
  assert.equal((await r.released('impl-a')).outcome, 'pending');
  assert.equal((await r.dispatch('impl-child', 'a last errand', 'impl-a')).exit, 0);
  assert.match(await r.ran(['bus', 'check', '--run', r.made['impl-a']!.id], 'impl-child'), /a last errand/);
  await r.hook('impl-a', 'stop');
  await r.archived('impl-child');
  await settle();
  for (const name of ['impl-a', 'impl-child']) {
    const w = await r.ws(name);
    assert.equal(w.archived, true, `${name} stays archived`);
    assert.equal(w.conge?.outcome, 'archived');
  }
});

test('a dispatch from above reaches a released descendant whose parent stays archived', { skip }, async () => {
  const r = await rig([...TEAM, { name: 'impl-child', parent: 'impl-a', agent: true }]);
  assert.equal((await r.released('impl-a')).outcome, 'archived');
  await r.archived('impl-child');
  const sent = await r.dispatch('impl-child', 'only you: one more fix');
  assert.equal(sent.exit, 0, sent.err);
  await until('impl-child back', async () => (await r.ws('impl-child')).archived !== true);
  await until('its Réveil', async () => (await r.call<Array<{ id: string }>>('wakes')).some((w) => w.id === r.made['impl-child']!.id));
  assert.equal((await r.ws('impl-a')).archived, true, 'its parent stays released');
  assert.match(await r.ran(['bus', 'check', '--run', r.made.lead!.id], 'impl-child'), /only you: one more fix/);
});

test('a released descendant brought back under a released parent reports to its dispatcher', { skip }, async () => {
  const r = await rig([...TEAM, { name: 'impl-b', parent: 'lead', agent: true }, { name: 'impl-child', parent: 'impl-a', agent: true }]);
  assert.equal((await r.released('impl-a')).outcome, 'archived');
  await r.archived('impl-child');
  const sent = await r.dispatch('impl-child', 'one more fix');
  assert.equal(sent.exit, 0, sent.err);
  const token = sent.out.trim().split('\n')[1]!;
  await until('impl-child back', async () => (await r.ws('impl-child')).archived !== true);
  const report = (kind: string, to: string, body: string, ...extra: string[]) =>
    r.cli(['bus', 'send', '--type', kind, '--to', r.made[to]!.id, ...extra, body], 'impl-child');
  for (const o of [await report('status', 'lead', 'halfway'), await report('worker_done', 'lead', 'fixed', '--cap', token)]) assert.equal(o.exit, 0, o.err);
  const read = await r.ran(['bus', 'check'], 'lead');
  assert.match(read, /halfway/);
  assert.match(read, /"kind":"worker_done"[^}]*fixed/);
  const other = await report('status', 'impl-b', 'not my dispatcher');
  assert.notEqual(other.exit, 0, 'only the dispatcher is reachable without --run');
  assert.match(other.err, /is CLOSED/);
});

test('a sandbox descendant does not keep the Congé pending', { skip }, async () => {
  const r = await rig([...TEAM, { name: 'impl-remote', parent: 'impl-a', agent: true, sandbox: true }]);
  assert.equal((await r.released('impl-a')).outcome, 'archived');
  await r.archived('impl-remote');
});

test('a second release right after a cancelling dispatch is a new Congé, not the dead one', { skip }, async () => {
  const r = await rig();
  await r.hook('impl-a', 'submit');
  const first = await r.released('impl-a');
  assert.deepEqual(await r.released('impl-a'), first, 'a repeat reports the pending Congé');
  assert.equal((await r.dispatch('impl-a', 'again')).exit, 0);
  const second = await r.released('impl-a'); // the sweep may or may not have read the dispatch yet
  assert.notEqual(second.at, first.at);
  await r.hook('impl-a', 'stop');
  await r.archived('impl-a');
});

test('a dispatch to a released, archived worker brings back that worker alone, and it receives the message', { skip }, async () => {
  const r = await rig([...TEAM, { name: 'impl-child', parent: 'impl-a', agent: true }]);
  assert.equal((await r.released('impl-a')).outcome, 'archived');
  await r.archived('impl-child');

  const refused = await r.cli(['bus', 'send', '--type', 'status', '--to', r.made['impl-a']!.id, 'hello'], 'lead');
  assert.notEqual(refused.exit, 0, 'only a dispatch reaches a released worker');

  const sent = await r.dispatch('impl-a', 'come back: fix the second bug');
  assert.equal(sent.exit, 0, sent.err);
  await until('impl-a back', async () => (await r.ws('impl-a')).archived !== true);
  assert.equal((await r.ws('impl-a')).conge?.outcome, 'cancelled');
  await until('its Réveil', async () => (await r.call<Array<{ id: string }>>('wakes')).some((w) => w.id === r.made['impl-a']!.id));
  await settle();
  assert.equal((await r.ws('impl-child')).archived, true, 'only the released worker comes back');
  const got = await r.ran(['bus', 'check', '--run', r.made.lead!.id], 'impl-a');
  assert.match(got, /come back: fix the second bug/);

  // archived along with its parent = released by the same Congé: its launcher's dispatch brings it back too
  assert.equal((await r.ws('impl-child')).conge?.outcome, 'archived');
  const again = await r.dispatch('impl-child', 'you too', 'impl-a');
  assert.equal(again.exit, 0, again.err);
  await until('impl-child back', async () => (await r.ws('impl-child')).archived !== true);
});

test('a dispatch given before the Congé and forwarded by a re-parent after it cancels nothing', { skip }, async () => {
  const r = await rig([...TEAM, { name: 'lead2' }]);
  await r.hook('impl-a', 'submit');
  assert.equal((await r.dispatch('impl-a', 'unread when the worker moves')).exit, 0);
  await sleep(20);
  assert.equal((await r.released('impl-a')).outcome, 'pending');
  await r.ran(['workspace', 'reparent', r.made['impl-a']!.id, '--parent', r.made.lead2!.id]);
  await settle();
  assert.equal((await r.ws('impl-a')).conge?.outcome, 'pending', 'the forwarded copy is the old dispatch');
  await r.hook('impl-a', 'stop');
  await r.archived('impl-a');
});

test('a Boucle workspace whose command runs holds its Congé', { skip }, async () => {
  const r = await rig([...TEAM, { name: 'boucle-x', parent: 'lead', agent: true, noAgent: true }]);
  const id = r.made['boucle-x']!.id;
  const started = await r.call<{ ok: boolean; error?: string }>('noagentStart', { id });
  assert.equal(started.ok, true, started.error);
  try {
    assert.equal((await r.released('boucle-x')).outcome, 'pending');
    await settle();
    await r.live('boucle-x');
  } finally {
    await r.call('noagentStop', { id });
  }
  await r.archived('boucle-x');
});

test('a paused run archives nothing until its Reprise', { skip }, async () => {
  const r = await rig();
  await r.ran(['run', 'pause', r.made.lead!.id, 'soft']);
  assert.equal((await r.released('impl-a', 'lead')).outcome, 'pending');
  await settle();
  await r.live('impl-a');
  await r.ran(['run', 'resume', r.made.lead!.id]);
  await r.archived('impl-a');

  await r.ran(['run', 'pause', r.made.lead!.id, 'soft']);
  assert.equal((await r.dispatch('impl-a', 'sent during the pause')).exit, 0);
  await settle();
  assert.equal((await r.ws('impl-a')).archived, true, 'a Pause freezes the return too');
  await r.ran(['run', 'resume', r.made.lead!.id]);
  await until('impl-a back after the Reprise', async () => (await r.ws('impl-a')).archived !== true);
});

test('each refusal exits non-zero with its reason', { skip }, async () => {
  const r = await rig([
    ...TEAM,
    { name: 'mine', parent: 'lead' }, // created by the human, attached under an agent
    { name: 'impl-remote', parent: 'lead', agent: true, sandbox: true },
    { name: 'boucle-x', parent: 'lead', agent: true, noAgent: true },
    { name: 'impl-member', parent: 'boucle-x', agent: true },
    { name: 'impl-detached', agent: true },
    { name: 'impl-gone', parent: 'lead', agent: true },
  ]);
  const refused = async (argv: string[], reason: RegExp): Promise<void> => {
    const o = await r.cli(argv, 'lead');
    assert.notEqual(o.exit, 0, `${argv.join(' ')} must be refused`);
    assert.match(o.err, reason);
  };
  const release = (name: string) => ['workspace', 'release', r.made[name]!.id];
  await refused(['workspace', 'release', 'no-such-workspace'], /no-such-workspace/);
  await refused(release('mine'), /not spawned by an agent/);
  await refused(release('impl-remote'), /sandbox/);
  await refused(release('impl-member'), /member of a Boucle/);
  await refused(release('impl-detached'), /no live launcher/);
  await r.ran(['workspace', 'archive', r.made['impl-gone']!.id]);
  await refused(release('impl-gone'), /already archived/);
  for (const name of ['mine', 'impl-remote', 'impl-member', 'impl-detached']) {
    const w = await r.ws(name);
    assert.equal(w.conge, undefined, `${name}: a refusal records nothing`);
    assert.notEqual(w.archived, true);
  }
});

test('the Congé waits for a descendant in a turn', { skip }, async () => {
  const r = await rig([...TEAM, { name: 'impl-child', parent: 'impl-a', agent: true }]);
  await r.hook('impl-child', 'submit');
  assert.equal((await r.released('impl-a')).outcome, 'pending');
  await settle();
  await r.live('impl-a');
  await r.hook('impl-child', 'stop');
  await r.archived('impl-a');
  await r.archived('impl-child');
});

test('a queued prompt, a background task and a keeper mid-turn each hold the Congé', { skip }, async () => {
  const r = await rig();
  const id = r.made['impl-a']!.id;
  const sockPath = await r.call<string>('keeperSocket', { id });
  mkdirSync(path.dirname(sockPath), { recursive: true });
  let probed = 0;
  const keeper = net.createServer((c) => c.on('data', () => (probed++, c.write(`${JSON.stringify({ t: 'helloAck', running: true, everStarted: true, turnInFlight: true, pid: 1 })}\n`))));
  const holds: Array<[on: () => Promise<unknown>, off: () => Promise<unknown>]> = [
    [() => r.call('patch', { id, patch: { sdkPendingPrompts: ['next'] } }), () => r.call('patch', { id, patch: { sdkPendingPrompts: [] } })],
    [() => r.call('background', { id, on: true }), () => r.call('background', { id, on: false })],
    [() => new Promise<void>((ok) => keeper.listen(sockPath, ok)), () => new Promise((ok) => keeper.close(ok))],
  ];
  try {
    await holds[0]![0]();
    assert.equal((await r.released('impl-a')).outcome, 'pending');
    // the next hold is raised before this one falls: each is, for a while, the ONLY one
    for (let i = 0; i < holds.length; i++) {
      await settle();
      await r.live('impl-a');
      await holds[i + 1]?.[0]();
      await holds[i]![1]();
    }
    assert.ok(probed > 0, 'the keeper was asked');
  } finally {
    keeper.close(); // a failed assertion must not leave the runner waiting on an open server
    rmSync(sockPath, { force: true });
  }
  await r.archived('impl-a');
});

test('a descendant’s background task and Reliquat hold the Congé too', { skip }, async () => {
  const r = await rig([...TEAM, { name: 'impl-child', parent: 'impl-a', agent: true }]);
  const child = r.made['impl-child']!.id;
  await r.call('reliquatWait', { min: 60 });
  await r.call('background', { id: child, on: true });
  assert.equal((await r.released('impl-a')).outcome, 'pending');
  await settle();
  await r.live('impl-a');
  await r.call('reliquats', { id: child });
  await r.call('background', { id: child, on: false });
  await settle();
  await r.live('impl-a');
  await r.call('reliquatWait', { min: 0.01 });
  await r.archived('impl-a');
  assert.deepEqual(await r.call('reliquatStops'), [child]);
});

test('a turn that starts while the sessions are being stopped keeps the worker live', { skip }, async () => {
  const r = await rig();
  await r.call('slowStop', { ms: 2000 });
  const releasing = r.released('impl-a');
  await until('the Congé given', async () => (await r.ws('impl-a')).conge?.outcome === 'pending');
  await sleep(300); // the checks are done, the stop is running
  await r.hook('impl-a', 'submit');
  assert.equal((await releasing).outcome, 'pending');
  await r.live('impl-a');
  await r.call('slowStop', { ms: 0 });
  await r.hook('impl-a', 'stop');
  await r.archived('impl-a');
});

test('a live Reliquat is waited for under the Veille delay, then stopped', { skip }, async () => {
  const r = await rig();
  await r.call('reliquats', { id: r.made['impl-a']!.id });
  await r.call('reliquatWait', { min: 60 });
  await r.hook('impl-a', 'submit');
  await r.hook('impl-a', 'stop');
  assert.equal((await r.released('impl-a')).outcome, 'pending');
  await settle();
  await r.live('impl-a');
  assert.deepEqual(await r.call('reliquatStops'), [], 'nothing stopped before the delay');
  await r.call('reliquatWait', { min: 0.01 }); // the delay is over
  await r.archived('impl-a');
  assert.deepEqual(await r.call('reliquatStops'), [r.made['impl-a']!.id]);
});

test('a manual archive cancels a pending Congé; a manual unarchive ends an applied one', { skip }, async () => {
  // no sweep pass here: the archive and unarchive themselves must settle the record
  const r = await rig([...TEAM, { name: 'impl-b', parent: 'lead', agent: true }], 3_600_000);
  await r.hook('impl-a', 'submit');
  await r.released('impl-a');
  await r.ran(['workspace', 'archive', r.made['impl-a']!.id]);
  assert.equal((await r.ws('impl-a')).conge?.outcome, 'cancelled');
  assert.notEqual((await r.dispatch('impl-a', 'x')).exit, 0, 'not a released worker: a dispatch does not reach it');

  assert.equal((await r.released('impl-b')).outcome, 'archived');
  await r.ran(['workspace', 'unarchive', r.made['impl-b']!.id]);
  assert.equal((await r.ws('impl-b')).conge?.outcome, 'cancelled');
});

test('a human shell records the worker’s launcher as the releaser; another agent records itself', { skip }, async () => {
  const r = await rig([...TEAM, { name: 'impl-b', parent: 'lead', agent: true }, { name: 'ops-x', parent: 'lead', agent: true }]);
  const human = JSON.parse(await r.ran(['workspace', 'release', r.made['impl-a']!.id, '--json'])) as { by: string };
  assert.equal(human.by, r.made.lead!.id);
  assert.equal((await r.released('impl-b', 'ops-x')).by, r.made['ops-x']!.id);
});

test('startHostServices starts the Congé sweep (the daemon’s start list)', () => {
  const host = readFileSync(path.join(repoRoot, 'src/main/host-services.ts'), 'utf8');
  assert.match(host, /^ {2}startWorkerReleaseSweeper\(\);/m);
});

const HOUR = 3_600_000;
const workerDone = (r: Awaited<ReturnType<typeof rig>>, name: string) => r.ran(['bus', 'send', '--type', 'worker_done', '--to', r.made.lead!.id, 'the work is done'], name);
const autoSweep = (r: Awaited<ReturnType<typeof rig>>, now: number) => r.call<string[]>('autoSweep', { now });

test('#351-2 on the real host: the reminder, then at 24 h the host’s Congé goes through giveWorkerRelease and the worker is archived', { skip }, async () => {
  const r = await rig();
  const worker = r.made['impl-a']!.id;
  const before = Date.now();
  await workerDone(r, 'impl-a');
  const after = Date.now();
  assert.match(await r.ran(['bus', 'check', '--run', r.made.lead!.id], 'lead'), new RegExp(`orchestra workspace release ${worker}`));
  assert.match(await r.ran(['bus', 'status'], 'lead'), /conge: 1 finished worker\(s\) waiting/);
  assert.deepEqual(await autoSweep(r, before + 24 * HOUR - 1), []);
  await r.live('impl-a');
  assert.deepEqual(await autoSweep(r, after + 24 * HOUR), [worker]);
  await r.archived('impl-a');
  const conge = (await r.ws('impl-a')).conge!;
  assert.deepEqual([conge.by, conge.outcome], ['host', 'archived']);
  assert.doesNotMatch(await r.ran(['bus', 'status'], 'lead'), /conge: 1 finished/);
  await r.ran(['workspace', 'unarchive', worker]);
  assert.deepEqual(await autoSweep(r, after + 1000 * HOUR), [], 'the same report is not released twice');
  await r.live('impl-a');
});

test('#351-3 on the real host: never done, delay 0, a later turn and a later dispatch each prevent it', { skip }, async () => {
  const r = await rig();
  const later = () => Date.now() + 1000 * HOUR;
  assert.deepEqual(await autoSweep(r, later()), [], 'never sent worker_done');
  await workerDone(r, 'impl-a');
  await r.ran(['settings', 'set', 'conge.delay-hours', '0']);
  assert.deepEqual(await autoSweep(r, later()), [], 'delay 0 = off');
  await r.ran(['settings', 'set', 'conge.delay-hours', '24']);
  const done = Date.now();
  await sleep(1100);
  await r.hook('impl-a', 'submit');
  await r.hook('impl-a', 'stop');
  assert.deepEqual(await autoSweep(r, done + 24 * HOUR), [], 'the later turn restarts the delay');
  assert.equal((await r.dispatch('impl-a', 'one more thing')).exit, 0);
  assert.deepEqual(await autoSweep(r, later()), [], 'a later dispatch');
  await r.live('impl-a');
});

test('#351-3 on the real host: a pending host Congé is taken back by a later turn and its question, and the 24 h restart', { skip }, async () => {
  const r = await rig();
  const worker = r.made['impl-a']!.id;
  await workerDone(r, 'impl-a');
  await r.call('background', { id: worker, on: true });
  assert.deepEqual(await autoSweep(r, Date.now() + 25 * HOUR), [worker]);
  assert.equal((await r.ws('impl-a')).conge?.outcome, 'pending', 'held by the background task');
  await sleep(20);
  const before = Date.now();
  await r.hook('impl-a', 'submit');
  const after = Date.now();
  const seq = (await r.ran(['bus', 'ask', '--to', r.made.lead!.id, 'may I drop the table?'], 'impl-a')).trim();
  await r.hook('impl-a', 'stop');
  await r.call('background', { id: worker, on: false });
  await settle();
  await r.live('impl-a');
  assert.equal((await r.ws('impl-a')).conge?.outcome, 'cancelled');
  assert.deepEqual(await autoSweep(r, after + 1000 * HOUR), [], 'the question is open');
  await r.ran(['bus', 'send', '--type', 'status', '--to', worker, '--thread', seq, 'yes'], 'lead');
  assert.deepEqual(await autoSweep(r, before + 24 * HOUR - 1), [], 'the turn restarted the delay');
  assert.deepEqual(await autoSweep(r, after + 24 * HOUR), [worker]);
  await r.archived('impl-a');
});

test('#351 on the real host: a launcher’s release over a pending host Congé is the launcher’s, and a turn does not take it back', { skip }, async () => {
  const r = await rig();
  const worker = r.made['impl-a']!.id;
  await workerDone(r, 'impl-a');
  await r.call('background', { id: worker, on: true });
  assert.deepEqual(await autoSweep(r, Date.now() + 25 * HOUR), [worker]);
  assert.equal((await r.released('impl-a')).by, r.made.lead!.id);
  await sleep(20);
  await r.hook('impl-a', 'submit');
  await r.hook('impl-a', 'stop');
  await r.call('background', { id: worker, on: false });
  await r.archived('impl-a');
  assert.equal((await r.ws('impl-a')).conge?.by, r.made.lead!.id);
});
