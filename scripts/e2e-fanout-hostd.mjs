// #845 (B9, spec #448) — THE FANOUT LOOP KEEPS GOING WITH NO APP: the loop's host (its no-agent workspace's command, its host ops on the hooks socket, the Reprise's resume turn, the dead-loop reaper) served by a WINDOWLESS host
// (scripts/fanout-hostd-host.mjs: the real hooks-server + store + bus + the fanout host services, `hasAttachedUi` false, its own process the rig can SIGKILL and start COLD — what `ORCHESTRA_ROLE=hostd` runs, #456).
// Real: the BUILT CLI, the host, the store, the bus, git worktrees, the detached command of a no-agent workspace, the Pause trap + Reprise sweep, the reaper. The ONLY fake: the agents (the SDK delivery seam records each turn;
// the Pause finds the members mid-turn — HOSTD_FORGE_MIDTURN). Each arm is the executable test of ONE acceptance criterion of #845, with its must-FAIL arm (the same step with NO host fails / does nothing).
//   c1_pass_with_host      criterion 1  the REAL `orchestra fanout run` (live ports, `gh` stubbed to fail) is vouched and takes pass 1; an order reaches the member as its PROMPT; its `fanout choice` is accepted (vouched); the journal advances — and with no host the same pass fails (`refusing to run`, `unreachable`, record refused)
//   c2_start_restart       criterion 2  `/noagent/start` + `orchestra agent restart` start / restart the loop's command, no app anywhere — and with no host nothing starts
//   c3_pause_reprise       criterion 3  a host Pause then its Reprise: each interrupted member gets ONE resume turn — and with no host the Reprise gives none (until a host runs)
//   c4_reaper              criterion 4  a killed loop (its beat 11 min old) is ended by the host's reaper at its start: run ended, members archived — a live loop is not; with no host nothing ends
//   c5_cold_restart        criterion 5  the host killed and started COLD mid-run: the same command is vouched again, the loop's next call and a member's vouched verb succeed — with the keys lost they do not
//   c6_existing_rigs       criterion 6  PARTIAL: `test:fanout-run` (in-memory dummy fleet: it never opens the host socket, so it is a regression guard, not host-dependent) + the no-agent / resume-turn node suites stay green with the host's changes; the real loop on a host is c1. The packaged-app no-agent rig with the daemon binary: NOT covered (#456 + #847)
// Run: pnpm run test:fanout-hostd   (builds dist-electron/cli.js first)  or  node --experimental-strip-types --import ./scripts/.r2-register.mjs scripts/e2e-fanout-hostd.mjs [--only c3_pause_reprise]
// Last lines: per-arm `PASS|FAIL <arm> — why`, then `FANOUT HOSTD: ALL PASS|RED …`; exit 0 only when every arm passed.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(process.env.RIG_REPO ?? path.join(HERE, '..'));
const ARM_NAMES = ['c1_pass_with_host', 'c2_start_restart', 'c3_pause_reprise', 'c4_reaper', 'c5_cold_restart', 'c6_existing_rigs'];
const onlyIdx = process.argv.indexOf('--only');
const ONLY = onlyIdx >= 0 ? process.argv[onlyIdx + 1] : null;

// ── SAFETY: scratch under ~/.cache of the REAL home, never near a live Orchestra / Claude dir ──
const REAL_HOME = os.homedir();
const base = path.resolve(process.env.HOSTD_RIG_HOME ?? path.join(REAL_HOME, '.cache', 'e2e-fanout-hostd'));
const tmpHome = path.join(base, `${process.pid}-${Date.now().toString(36)}`);
const live = [path.join(REAL_HOME, '.orchestra'), path.join(REAL_HOME, '.claude'), path.join(REAL_HOME, '.claude-mc'), path.join(REAL_HOME, '.config')];
if (!(tmpHome + path.sep).startsWith(path.join(REAL_HOME, '.cache') + path.sep) || live.some((l) => (tmpHome + path.sep).startsWith(l + path.sep) || l.startsWith(tmpHome + path.sep))) { console.error(`SAFETY: refusing scratch path ${tmpHome}`); process.exit(2); }
const OHOME = path.join(tmpHome, '.orchestra');
const RUNDIR = path.join(tmpHome, 'run');
for (const d of [OHOME, RUNDIR, path.join(OHOME, 'noagent')]) fs.mkdirSync(d, { recursive: true });
fs.chmodSync(RUNDIR, 0o700);
for (const k of Object.keys(process.env)) if (/^(ORCHESTRA_|CLAUDE_CONFIG_DIR|CLAUDECODE|CLAUDE_CODE_)/.test(k)) delete process.env[k];
process.env.ORCHESTRA_HOME = OHOME;
process.env.HOME = tmpHome;
process.env.XDG_RUNTIME_DIR = RUNDIR; // the host's socket lives under it: never the human's
process.env.ORCHESTRA_AGENT_TMP_BASE = 'off';
const CLI = path.join(REPO, 'dist-electron', 'cli.js');
if (!fs.existsSync(CLI)) { console.error(`NO CLI BUNDLE at ${CLI} (pnpm run build:cli)`); process.exit(3); }
const newestInput = (() => { let n = 0; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (!/\.test\.ts$/.test(e.name)) n = Math.max(n, fs.statSync(f).mtimeMs); } }; walk(path.join(REPO, 'src')); return n; })();
const bundleStale = fs.statSync(CLI).mtimeMs < newestInput;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const results = [];
let cur = null;
function check(name, got, want) {
  const ok = typeof want === 'function' ? !!want(got) : eq(got, want);
  cur.checks.push({ name, ok, got: ok ? undefined : got, want: ok ? undefined : (typeof want === 'function' ? '(predicate)' : want) });
  return ok;
}
async function arm(name, fn) {
  if (ONLY && ONLY !== name) return;
  cur = { name, checks: [], error: null };
  results.push(cur);
  const t0 = Date.now();
  try { await fn(); } catch (e) { cur.error = String(e?.stack ?? e).split('\n').slice(0, 3).join(' ⏎ '); }
  cur.ms = Date.now() - t0;
}
function report() {
  let red = 0;
  for (const r of results) {
    const bad = r.checks.filter((c) => !c.ok);
    const ok = bad.length === 0 && !r.error;
    if (!ok) red++;
    const why = [...bad.map((c) => `${c.name}: got ${JSON.stringify(c.got)} want ${JSON.stringify(c.want)}`), ...(r.error ? [`ERROR ${r.error}`] : [])].join(' | ').slice(0, 1600);
    console.log(`${ok ? 'PASS' : 'FAIL'} ${r.name} (${r.checks.length} checks, ${r.ms} ms)${why ? ` — ${why}` : ''}`);
  }
  const missing = ONLY ? [] : ARM_NAMES.filter((n) => !results.some((r) => r.name === n));
  console.log(`FANOUT HOSTD: ${red === 0 && missing.length === 0 ? 'ALL PASS' : `RED ${[...results.filter((r) => r.error || r.checks.some((c) => !c.ok)).map((r) => r.name), ...missing.map((m) => `${m}(missing)`)].join(',')}`} (${results.reduce((n, r) => n + r.checks.length, 0)} checks)`);
  return red === 0 && missing.length === 0;
}
const hang = setTimeout(() => { console.log('FAIL deadline — the rig hung (600 s)'); report(); cleanup(); process.exit(1); }, 600_000);
hang.unref?.();

async function waitFor(fn, ms, what, step = 150) {
  const t0 = Date.now(); let last;
  while (Date.now() - t0 < ms) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(step); }
  throw new Error(`timeout ${ms}ms waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}
const ticksOf = (pid) => { try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); const r = s.slice(s.lastIndexOf(')') + 2).split(' '); return r[0] === 'Z' ? null : Number(r[19]); } catch { return null; } };
const environOf = (pid) => fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean);
const jsonl = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const sh = (cmd, args, opt = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opt });
const git = (cwd, args) => sh('git', ['-c', 'user.name=rig', '-c', 'user.email=rig@example.invalid', ...args], { cwd, env: { PATH: process.env.PATH, HOME: tmpHome, GIT_CONFIG_NOSYSTEM: '1' } });

// ── modules of the tree under test the DRIVER needs (state / keys / beat); the host runs in its own process ──
const { newState, setPlan, applyTicketPatch, updateState, stateFile } = await import(`${REPO}/src/shared/fanout-state.ts`);
const { claimReviewer, settleReviewer, reviewerName } = await import(`${REPO}/src/shared/fanout-review.ts`);
const { writeBeat, readLoopState } = await import(`${REPO}/src/shared/fanout-loop-side.ts`);
const { eventsFile, readEvents } = await import(`${REPO}/src/shared/fanout-loop-events.ts`);
const { createSessionKeyRegistry, mintSessionKey } = await import(`${REPO}/src/main/session-identity.ts`);

// ── the world: a repo, the loop's no-agent workspace (run `ws-loop`), its implementer and reviewer (children), real git worktrees (the Pause snapshots them) ──
const RUN = 'ws-loop', M1 = 'ws-m1', R1 = 'ws-r1';
const repo = path.join(tmpHome, 'repo');
fs.mkdirSync(repo, { recursive: true });
git(repo, ['init', '-q', '-b', 'main']); fs.writeFileSync(path.join(repo, 'README.md'), '#\n'); git(repo, ['add', '.']); git(repo, ['commit', '-q', '-m', 'seed']);
const NA_OUT = path.join(tmpHome, 'na-loop');
const LOOP = path.join(HERE, 'fanout-hostd-loop.mjs');
const runCommand = `NA_OUT=${NA_OUT} NA_CLI=${CLI} NA_POLL_MS=200 exec ${process.execPath} ${LOOP}`;
const wsRow = (id, extra = {}) => { const wt = path.join(tmpHome, 'wt', id); fs.mkdirSync(path.dirname(wt), { recursive: true }); git(repo, ['worktree', 'add', '-q', '-b', id, wt]); return { id, name: id, branch: id, baseBranch: 'main', repoPath: repo, worktreePath: wt, createdAt: Date.now() - 3_600_000, agent: 'claude', status: 'idle', kind: 'scratch', hasInput: true, branchManuallySet: true, sdkSessionId: `sess-${id}`, ...extra }; };
const workspaces = [wsRow(RUN, { noAgent: true, runCommand, ownsRun: true, kind: 'orchestrator' }), wsRow(M1, { parentId: RUN }), wsRow(R1, { parentId: RUN })];
const storeDir = path.join(tmpHome, 'orchestra');
fs.mkdirSync(storeDir, { recursive: true });
fs.writeFileSync(path.join(storeDir, 'store.json'), JSON.stringify({ repos: [{ path: repo, name: 'rig-repo', defaultBranch: 'main' }], workspaces, accounts: [], selfTuneRuns: [], busSwitches: { wake: true, askGate: true, liveness: true, fencing: true, capability: true, receipts: true, pause: true, dockerRelay: false, memoryCap: false } }, null, 2));
// the members' session keys — written the way the host registers them (hash only); the clear keys stay in the rig
const KEYS = { [M1]: mintSessionKey(), [R1]: mintSessionKey() };
{ const reg = createSessionKeyRegistry(path.join(OHOME, 'session-keys.json'), { warn: () => {} }); for (const [id, k] of Object.entries(KEYS)) reg.register(id, k); }
// the loop's state: ticket T1 with its implementer + reviewer (seatRecords on), as `fanout start` / `fanout review` leave it
const NOW = new Date().toISOString();
updateState(stateFile(OHOME, RUN), () => {
  let s = newState(RUN, { target: 'main', repo: null, switches: { seatRecords: 'on', minorPolicy: 'demonstrated', verifier: 'off' }, now: NOW });
  s = setPlan(s, ['T1'], 'declare', NOW);
  s = applyTicketPatch(s, 'T1', { dependsOn: [], spec: 'spec/T1.md', branch: 'T1', implementer: M1, status: 'started' }, NOW, {});
  return settleReviewer(claimReviewer(s, 'T1', { kind: 'spawn', name: reviewerName('T1', 1), head: 'a'.repeat(40), base: null, text: 'brief', now: NOW }), 'T1', { id: R1 }, NOW);
});

// ── the windowless host (its own process) ──
const READY = path.join(tmpHome, 'host-ready.json');
const TURNS = path.join(tmpHome, 'turns.jsonl');
let host = null;
let hostN = 0;
async function startHost({ midturn = false } = {}) {
  fs.rmSync(READY, { force: true });
  const log = fs.openSync(path.join(tmpHome, `host-${++hostN}.log`), 'w');
  host = spawn(process.execPath, ['--experimental-strip-types', '--import', path.join(HERE, '.r2-register.mjs'), path.join(HERE, 'fanout-hostd-host.mjs')], {
    env: { PATH: process.env.PATH, HOME: tmpHome, ORCHESTRA_HOME: OHOME, XDG_RUNTIME_DIR: RUNDIR, ORCHESTRA_AGENT_TMP_BASE: 'off', HOSTD_REPO: REPO, HOSTD_READY: READY, HOSTD_TURNS: TURNS, ...(midturn ? { HOSTD_FORGE_MIDTURN: '1' } : {}) },
    stdio: ['ignore', log, log],
  });
  const exited = new Promise((r) => host.once('exit', r));
  host.exitedP = exited;
  const info = await waitFor(() => { if (host.exitCode !== null) throw new Error(`host exited ${host.exitCode}: ${fs.readFileSync(path.join(tmpHome, `host-${hostN}.log`), 'utf8').slice(-600)}`); try { return JSON.parse(fs.readFileSync(READY, 'utf8')); } catch { return null; } }, 60_000, 'the host to listen', 100);
  return info;
}
async function stopHost(sig = 'SIGKILL') { if (!host) return; const h = host; host = null; try { h.kill(sig); } catch { /* gone */ } await h.exitedP; }
const hostSock = () => JSON.parse(fs.readFileSync(READY, 'utf8')).sock;
/** the BUILT cli as `ws` (its identity: the env id + its session key, vouched by the host) */
function orch(args, { ws = null, key = null, env = {} } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 120_000, env: { PATH: process.env.PATH, HOME: tmpHome, ORCHESTRA_HOME: OHOME, XDG_RUNTIME_DIR: RUNDIR, ORCHESTRA_SOCK: hostSockCached, ...(ws ? { ORCHESTRA_WS_ID: ws, ORCHESTRA_RUN_ID: RUN } : {}), ...(key ? { ORCHESTRA_SESSION_KEY: key } : {}), ...env } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, out: `${r.stdout}${r.stderr}` };
}
let hostSockCached = '';
function post(route, body, sock = hostSockCached) {
  return new Promise((resolve) => {
    const payload = JSON.stringify(body);
    const r = http.request({ socketPath: sock, path: route, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, timeout: 20_000 }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve({ ok: false, code: 'bad-json' }); } }); });
    r.on('error', (e) => resolve({ ok: false, code: 'unreachable', error: String(e.message).slice(0, 80) })); r.on('timeout', () => r.destroy(new Error('timeout'))); r.end(payload);
  });
}
const boot = async (o) => { const i = await startHost(o); hostSockCached = i.sock; return i; };
// the loop's command (a no-agent workspace's detached process): jobs run INSIDE it, with ITS identity
const rec = () => { try { return JSON.parse(fs.readFileSync(path.join(OHOME, 'noagent', `${RUN}.json`), 'utf8')); } catch { return null; } };
const cmdAlive = () => { const r = rec(); return !!r && ticksOf(r.pid) === r.startTicks; };
let jobN = 0;
async function job(j, ms = 60_000) {
  const n = String(++jobN).padStart(4, '0');
  fs.mkdirSync(path.join(NA_OUT, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(NA_OUT, 'jobs', `${n}.job.json`), JSON.stringify(j));
  return JSON.parse(await waitFor(() => { try { return fs.readFileSync(path.join(NA_OUT, 'jobs', `${n}.out.json`), 'utf8'); } catch { return null; } }, ms, `job ${n}`, 100));
}
const hostOp = (op, extra = {}) => job({ route: '/fanoutAcceptance', body: { op, run: RUN, ...extra } });
const killCommand = async () => { const r = rec(); if (r) { try { process.kill(-r.pid, 'SIGKILL'); } catch { /* gone */ } await waitFor(() => !cmdAlive(), 8000, 'the command to die'); } };
/** every arm but c2 starts from "a host up, the loop's command alive and vouched" — so `--only <arm>` works */
async function ensureUp(o) {
  if (!host) await boot(o);
  if (!cmdAlive()) await post('/noagent/start', { id: RUN });
  await waitFor(async () => (await job({ route: '/identity', body: {} })).ok, 30_000, 'the loop vouched');
}
const turns = () => jsonl(TURNS);
const events = () => readEvents(eventsFile(OHOME, RUN)).events;
const busRows = async (sql, ...p) => { const { DatabaseSync } = await import('node:sqlite'); const db = new DatabaseSync(path.join(OHOME, 'bus.sqlite'), { readOnly: true }); try { return db.prepare(sql).all(...p); } finally { db.close(); } };
const rigProcs = () => { const out = []; for (const p of fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n))) { try { if (+p !== process.pid && environOf(p).includes(`ORCHESTRA_HOME=${OHOME}`)) out.push({ pid: +p, cmd: fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').replace(/\0/g, ' ').slice(0, 160) }); } catch { /* */ } } return out; };
function cleanup() { try { if (host) host.kill('SIGKILL'); } catch { /* */ } const r = rec(); if (r) { try { process.kill(-r.pid, 'SIGKILL'); } catch { /* */ } } if (!process.env.HOSTD_RIG_KEEP) fs.rmSync(tmpHome, { recursive: true, force: true }); }
process.on('exit', cleanup);

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
await arm('c2_start_restart', async () => {
  check('bundle_not_stale', bundleStale, false);
  await boot();
  check('no_app_process_only_the_windowless_host_exists', rigProcs().filter((p) => /electron|Orchestra\.AppImage/i.test(p.cmd)), []);
  check('before_the_start_the_loop_has_no_command', rec(), null);
  const s1 = await post('/noagent/start', { id: RUN });
  check('noagent_start_answers_ok_not_reused', [s1.ok, s1.reused], [true, false]);
  check('the_command_is_alive_and_a_session_leader', [cmdAlive(), s1.pid > 1 && ticksOf(s1.pid) !== null], [true, true]);
  const started = await waitFor(() => jsonl(path.join(NA_OUT, 'started.jsonl')).at(-1), 15_000, 'the command to report itself');
  check('the_command_carries_the_hosts_vouched_identity_(ws_key_sock)', [started.ws, started.hasKey, started.sock, started.run], [RUN, true, hostSock(), RUN]);
  const id1 = await job({ route: '/identity', body: {} });
  check('the_host_vouches_the_command_as_its_runs_coordinator', [id1.ok, id1.runId], [true, RUN]);
  // restart of a command that died: `orchestra agent restart` is the daemon's /noagent/start (#640)
  const pid0 = rec().pid;
  await killCommand();
  check('killed_the_command_is_gone', cmdAlive(), false);
  const r1 = orch(['agent', 'restart', RUN]);
  check('restart_rc0', r1.code, 0);
  await waitFor(() => cmdAlive(), 15_000, 'the restarted command');
  check('restart_started_a_NEW_process', rec().pid !== pid0, true);
  const pid1 = rec().pid;
  const again = orch(['agent', 'restart', RUN]);
  check('a_second_restart_while_alive_reuses_it_(same_pid)', [again.code, rec().pid], [0, pid1]);
  const id2 = await waitFor(async () => { const r = await job({ route: '/identity', body: {} }); return r.ok ? r : null; }, 20_000, 'the restarted command to be vouched');
  check('the_restarted_command_is_vouched_too', [id2.ok, id2.runId], [true, RUN]);
  // MUST-FAIL: no host → the same restart starts nothing
  await killCommand();
  await stopHost();
  const none = orch(['agent', 'restart', RUN]);
  check('no_host_restart_fails_loudly_rc', none.code !== 0, true);
  check('no_host_restart_started_nothing', cmdAlive(), false);
  await boot();
  const back = await post('/noagent/start', { id: RUN });
  check('the_host_back_the_same_start_works', [back.ok, back.reused], [true, false]);
  await waitFor(() => cmdAlive(), 15_000, 'the command after the host is back');
});

await arm('c1_pass_with_host', async () => {
  await ensureUp();
  const ident = await waitFor(async () => { const r = await job({ route: '/identity', body: {} }); return r.ok ? r : null; }, 20_000, 'the loop vouched');
  check('the_loop_is_vouched_by_the_windowless_host', [ident.ok, ident.runId], [true, RUN]);
  const ev0 = events().length, turns0 = turns().length;
  const live1 = await hostOp('live', { ids: [M1] });
  check('op_live_served_the_member_is_live', [live1.ok, live1.live], [true, [M1]]);
  const ORDER = 'CONNECT T0 deadbeef — merge that exact head, then report connected';
  const ord = await hostOp('order', { ids: [M1], text: ORDER });
  check('op_order_served_sent', [ord.ok, ord.delivered?.[M1]], [true, 'sent']);
  const t = turns().slice(turns0).filter((x) => x.wsId === M1);
  check('the_order_reached_the_member_as_ITS_PROMPT_(one_turn_starting_its_session)', [t.length, t[0]?.how, t[0]?.text?.includes(ORDER)], [1, 'start', true]);
  const ch = orch(['fanout', 'choice', 'T1', '--question', 'which option?', '--taken', 'the reversible one', '--run', RUN], { ws: M1, key: KEYS[M1] });
  check('the_members_vouched_record_is_accepted_rc0', [ch.code, /choice 1/.test(ch.out)], [0, true]);
  const ev1 = events();
  check('the_journal_advanced_with_the_record', [ev1.length > ev0, ev1.some((e) => e.kind === 'choice' && e.ticket === 'T1')], [true, true]);
  const st = readLoopState(OHOME, RUN);
  check('the_record_is_in_the_runs_state', JSON.stringify(st).includes('the reversible one'), true);
  // the REAL `orchestra fanout run` (the loop itself, live ports, a `gh` that always fails) started as the no-agent command's own child: the host vouches it, it takes its passes and journals them
  const stub = path.join(tmpHome, 'stubbin'); fs.mkdirSync(stub, { recursive: true }); fs.writeFileSync(path.join(stub, 'gh'), '#!/bin/sh\necho "stub gh: $*" >&2\nexit 1\n', { mode: 0o755 });
  const runArgv = ['fanout', 'run', '--run', RUN, '--repo', 'rig/rig', '--watch-min', '0'];
  const evBeforeLoop = events().length;
  const realLoop = await job({ argv: runArgv, timeoutMs: 30_000, env: { PATH: `${stub}:${process.env.PATH}` } }, 120_000);
  check('the_real_fanout_run_was_vouched_by_the_host_(no_refusal)', /refusing to run/.test(`${realLoop.stdout}${realLoop.stderr}`), false);
  check('the_real_loop_took_a_pass_and_journaled_it', events().slice(evBeforeLoop).some((e) => e.kind === 'pass' && e.pass === 1), true);
  check('the_real_loops_own_log_names_the_pass_on_the_hosts_ports', /pass 1 start/.test(realLoop.stderr) && /pass 1 state — T1 started@none waits implementing ws-m1/.test(realLoop.stderr), true);
  // MUST-FAIL: no host → the SAME pass fails: the loop's op is unreachable, the member's record is refused, nothing is delivered, the journal does not move
  await stopHost();
  const evN = events().length, turnsN = turns().length;
  const dead = await hostOp('live', { ids: [M1] });
  check('no_host_the_loops_op_is_unreachable', [dead.ok, dead.code], [false, 'unreachable']);
  const deadOrder = await hostOp('order', { ids: [M1], text: ORDER });
  check('no_host_the_order_reaches_nobody', [deadOrder.ok, deadOrder.code, turns().length === turnsN], [false, 'unreachable', true]);
  const deadCh = orch(['fanout', 'choice', 'T1', '--question', 'which?', '--taken', 'again', '--run', RUN], { ws: M1, key: KEYS[M1] });
  check('no_host_the_members_record_is_refused_and_says_so', [deadCh.code !== 0, /host could not vouch|could not reach|not running/i.test(deadCh.out)], [true, true]);
  check('no_host_the_journal_did_not_move', events().length, evN);
  const deadLoop = await job({ argv: runArgv, timeoutMs: 30_000, env: { PATH: `${stub}:${process.env.PATH}` } }, 120_000);
  check('no_host_the_real_fanout_run_refuses_to_run', [deadLoop.code !== 0, /refusing to run|could not reach|not running/i.test(`${deadLoop.stdout}${deadLoop.stderr}`)], [true, true]);
  check('no_host_the_real_loop_journaled_nothing', events().length, evN);
  await boot();
});

await arm('c3_pause_reprise', async () => {
  await stopHost();
  await boot({ midturn: true }); // the members are mid-turn when the Pause lands (the only forged fact)
  await ensureUp();
  const turns0 = turns().length;
  const p = orch(['run', 'pause', '--hard', '--run', RUN], { ws: RUN });
  check('the_pause_is_taken_rc0', p.code, 0);
  const interrupted = async (since) => { const r = await busRows('SELECT ws_id, activity, snapshot_ref FROM pause_records WHERE run_id = ? AND paused_at >= ?', RUN, since); return [M1, R1].every((w) => r.some((x) => x.ws_id === w && x.snapshot_ref && JSON.parse(x.activity).interrupt === 'interrupted')) ? r : null; }; // the row is written BEFORE the interrupt: wait for the interrupt too
  const t0p = Date.now() - 1000;
  const bilans = await waitFor(() => interrupted(t0p), 60_000, 'the host trap to write each member\'s Bilan with its interrupt', 300);
  check('the_host_trap_snapshotted_and_interrupted_each_member_with_no_window', [M1, R1].map((w) => JSON.parse(bilans.find((x) => x.ws_id === w).activity).interrupt), ['interrupted', 'interrupted']);
  check('the_pause_started_no_turn', turns().length, turns0);
  const rs = orch(['run', 'resume', '--run', RUN], { ws: RUN });
  check('the_reprise_begins_rc0', rs.code, 0);
  const got = await waitFor(() => { const t = turns().slice(turns0).filter((x) => /REPRISE — the Pause that interrupted your turn is over/.test(x.text ?? '')); return t.length >= 2 ? t : null; }, 60_000, 'the resume turns', 300);
  await sleep(3500); // a second sweep must start no second turn
  const after = turns().slice(turns0).filter((x) => /REPRISE — the Pause that interrupted your turn is over/.test(x.text ?? ''));
  check('each_interrupted_member_got_exactly_ONE_resume_turn', [after.map((x) => x.wsId).sort(), got.length], [[M1, R1].sort(), 2]);
  check('the_turn_carries_the_members_consigne', after.every((x) => /CONSIGNE DE REPRISE/.test(x.text)), true);
  check('the_no_agent_loop_got_no_turn', after.some((x) => x.wsId === RUN), false);
  const j = events().filter((e) => e.kind === 'resume-turn' || e.kind === 'pause-record');
  check('the_journal_records_the_pause_and_the_two_turns', [j.filter((e) => e.kind === 'pause-record').length, j.filter((e) => e.kind === 'resume-turn' && e.outcome === 'sent').length], [1, 2]);
  const run = (await busRows('SELECT paused_at FROM runs WHERE id = ?', RUN))[0];
  check('the_run_is_active_again', run?.paused_at ?? null, null);
  // MUST-FAIL: no host → the Reprise releases nobody and starts no turn, until a host runs (a cold one picks it up)
  const turns1 = turns().length;
  const t1p = Date.now() - 1000;
  check('second_pause_rc0', orch(['run', 'pause', '--hard', '--run', RUN], { ws: RUN }).code, 0);
  await waitFor(() => interrupted(t1p), 60_000, 'the second Bilan with its interrupt', 300);
  await stopHost();
  check('second_resume_rc0_with_no_host', orch(['run', 'resume', '--run', RUN], { ws: RUN }).code, 0);
  await sleep(4000);
  check('no_host_no_resume_turn', turns().length, turns1);
  await boot({ midturn: true });
  await waitFor(() => turns().length >= turns1 + 2, 60_000, 'the cold host to carry the Reprise through', 300);
  check('a_host_started_later_gives_each_member_its_turn', turns().slice(turns1).filter((x) => /REPRISE/.test(x.text ?? '')).map((x) => x.wsId).sort(), [M1, R1].sort());
  await stopHost(); await boot();
});

await arm('c5_cold_restart', async () => {
  await ensureUp();
  const pid = rec().pid;
  await stopHost('SIGKILL');
  check('the_command_survives_the_host_kill', cmdAlive(), true);
  const mid = await hostOp('live', { ids: [M1] });
  check('while_the_host_is_down_the_loops_call_fails', [mid.ok, mid.code], [false, 'unreachable']);
  await boot();
  const re = await post('/noagent/start', { id: RUN });
  check('the_cold_host_confirms_the_SAME_command_(reused_same_pid)', [re.ok, re.reused, re.pid], [true, true, pid]);
  const next = await hostOp('live', { ids: [M1] });
  check('the_loops_next_call_succeeds_on_the_cold_host', [next.ok, next.live], [true, [M1]]);
  const id = await job({ route: '/identity', body: {} });
  check('the_cold_host_vouches_the_command_again_(session_keys_persist)', [id.ok, id.runId], [true, RUN]);
  const ch = orch(['fanout', 'choice', 'T1', '--question', 'after the restart?', '--taken', 'cold-host option', '--run', RUN], { ws: M1, key: KEYS[M1] });
  check('a_vouched_verb_works_from_the_cold_host', ch.code, 0);
  // MUST-FAIL: a cold host that lost the keys vouches nobody — the loop's op and the member's verb are refused
  await stopHost();
  fs.renameSync(path.join(OHOME, 'session-keys.json'), path.join(OHOME, 'session-keys.lost'));
  await boot();
  const lost = await hostOp('live', { ids: [M1] });
  check('keys_lost_the_loops_op_is_refused', [lost.ok, /live-caller/.test(String(lost.error ?? ''))], [false, true]);
  const lostCh = orch(['fanout', 'choice', 'T1', '--question', 'q?', '--taken', 'refused', '--run', RUN], { ws: M1, key: KEYS[M1] });
  check('keys_lost_the_members_verb_is_refused', [lostCh.code !== 0, /could not vouch/.test(lostCh.out)], [true, true]);
  await stopHost();
  fs.renameSync(path.join(OHOME, 'session-keys.lost'), path.join(OHOME, 'session-keys.json'));
  await boot();
  check('keys_back_the_loop_is_served_again', (await hostOp('live', { ids: [M1] })).ok, true);
});

await arm('c4_reaper', async () => {
  await ensureUp();
  // control: a LIVE loop (fresh beat) is not reaped when the host starts
  writeBeat(OHOME, RUN, new Date().toISOString());
  await stopHost(); await boot(); await sleep(2500);
  check('a_beating_loop_is_not_reaped_(control)', [readLoopState(OHOME, RUN)?.loop.ended ?? null, events().some((e) => e.kind === 'end' && /loop-dead/.test(String(e.reason)))], [null, false]);
  // the loop is KILLED (no release of its own) and its last beat is 11 min old
  await killCommand();
  writeBeat(OHOME, RUN, new Date(Date.now() - 11 * 60_000).toISOString());
  await stopHost();
  await sleep(2500);
  check('with_no_host_the_dead_loop_stays_unended', [readLoopState(OHOME, RUN)?.loop.ended ?? null, events().some((e) => e.kind === 'end' && /loop-dead/.test(String(e.reason)))], [null, false]);
  await boot();
  const ended = await waitFor(() => readLoopState(OHOME, RUN)?.loop.ended ?? null, 60_000, 'the daemon reaper to end the run', 300);
  check('the_hosts_reaper_ended_the_killed_loops_run', [typeof ended.at, ended.exit], ['string', -1]);
  const end = events().find((e) => e.kind === 'end' && /loop-dead/.test(String(e.reason)));
  check('the_journal_names_it_loop_dead_and_the_released_members', [!!end, end?.step, [...(end?.released ?? [])].sort()], [true, 'reaper', [M1, R1].sort()]);
  const arch = JSON.parse(fs.readFileSync(path.join(storeDir, 'store.json'), 'utf8')).workspaces.filter((w) => w.archived).map((w) => w.id).sort();
  check('its_members_are_archived_by_the_host', arch, [M1, R1].sort());
  check('the_run_is_closed_on_the_bus', (await busRows('SELECT closed_at FROM runs WHERE id = ?', RUN))[0]?.closed_at != null, true);
});

await arm('c6_existing_rigs', async () => {
  if (!host) await boot();
  const fr = spawnSync(process.execPath, [path.join(HERE, 'e2e-fanout-run.mjs')], { encoding: 'utf8', timeout: 480_000, cwd: REPO, env: { PATH: process.env.PATH, HOME: tmpHome, TMPDIR: tmpHome } });
  check('test_fanout_run_exit_0_(dummy_in_memory:_host_independent,_a_regression_guard)', [fr.status, /FAIL/.test(fr.stdout.split('\n').filter((l) => /^(PASS|FAIL)/.test(l)).join('\n'))], [0, false]);
  const nt = spawnSync(process.execPath, ['--test', '--experimental-strip-types', 'src/main/noagent-runner.test.ts', 'src/main/noagent-restart.test.ts', 'src/main/noagent-liveness.test.ts', 'src/main/pause-resume-turn.test.ts'], { encoding: 'utf8', timeout: 240_000, cwd: REPO, env: { PATH: process.env.PATH, HOME: tmpHome } });
  const tail = nt.stdout.split('\n').filter((l) => /^# (pass|fail|skipped)/.test(l));
  check('the_no_agent_suites_are_green_0_fail_0_skipped', [nt.status, tail.includes('# fail 0'), tail.includes('# skipped 0')], [0, true, true]);
});

const ok = report();
await stopHost();
process.exit(ok ? 0 : 1);
