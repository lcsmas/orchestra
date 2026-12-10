#!/usr/bin/env node
// Pause canary 1 — dummy-fleet drills (#258, wave F ledger #281 D3):   pnpm run canary:pause [-- options]
//   node scripts/pause-canary/run.mjs [--exercise douce,dure,reprise,auto] [--cycles 3] [--members 10] [--app <dir>/orchestra] [--base <scratch>] [--out <dir>] [--dwell-s 40]
//   node scripts/pause-canary/run.mjs --exercise memhog[,chain] …   the MEMORY-HOG exercise (#324): see memhog-run.mjs — heavy-rig token required
//   node scripts/pause-canary/run.mjs --proof [--only <arm,…>]      the HARNESS proof (G3 F2): clean controls must PASS, every must-FAIL arm (build-level mutants of the PACKAGED app, the
//                                                                    pre-wave-E master, the switch OFF) must turn its named instrument RED — see mutants.mjs / --list
// REAL path, zero tokens: the PACKAGED app (a session's `orchestra` shim needs it) in a headless sway (scripts/e2e-contained-rig.sh), scratch ORCHESTRA_HOME / HOME / CLAUDE_CONFIG_DIR,
// the REAL keepers + `claude` CLI against a scripted local fake Anthropic API, the `pause` switch ON for the scratch fleet's runs only. NEVER pauses a real run (D6).
// Exit: 0 every drill PASS (full shape) / every proof arm as expected · 4 green but PARTIAL (not 4 exercises × ≥ 3 cycles / --only) · 1 a drill FAILED (a bug report with raw evidence — never a lowered bar) · 3 VOID (host below the 6 GB / load-20 bar, tooling missing: nothing measured).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { makeMutantApp, MUTANTS } from './mutants.mjs';
import { renderTable, BARS, mustFailVerdict } from './bars.mjs';
import { renderMemhogTable } from './memhog-bars.mjs';
import { memhogAppEnvelope, heavyTokensWhy, CAP_ON_START_GB } from './memhog-app-facts.mjs';
import { ownPlacementWhy } from './memhog-os.mjs';
import { initBase } from './lib.mjs';
import { roleFromEnv, emitRoleLine, voidExit } from '../lib/host-role.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const REAL_HOME = os.userInfo().homedir;
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const flag = (k) => args.includes(`--${k}`);
// #847: HOST_ROLE=app|hostd (+ HOST_CLIENT=none|attached): the daemon is the host, the window a client of it (or absent); the role line is printed at the end (and appended to $HOST_ROLE_RECORD)
const { role: HOST_ROLE, client: HOST_CLIENT } = roleFromEnv();
// the canary sends its human prompts (`SCN:work …`) through a window: the daemon run needs the app attached; and it needs the daemon on the tree — otherwise VOID BEFORE anything is built
if (HOST_ROLE === 'hostd') {
  if (HOST_CLIENT !== 'attached') voidExit('canary:pause', HOST_ROLE, HOST_CLIENT, 'the canary delivers its human prompts through a window (HOST_CLIENT=attached); the no-client run needs a window-less prompt channel (#458)');
  const hostdFile = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'), 'src', 'main', 'hostd.ts');
  if (args.some((a) => /memhog/.test(a))) voidExit('canary:pause', HOST_ROLE, HOST_CLIENT, 'the memhog exercises run their own runner (no host role): HOST_ROLE=hostd does not apply to them');
  if (!fs.existsSync(hostdFile) || !/hostdGate|runHostd/.test(fs.readFileSync(hostdFile, 'utf8'))) voidExit('canary:pause', HOST_ROLE, HOST_CLIENT, 'the tree has no daemon role (src/main/hostd.ts, #456)');
}
const PLAIN = opt('shape', 'fleet') === 'plain';   // #438: the SMALL run — ONE plain parent that owns its mission run + ONE child (douce / dure / reprise; `--members 1`, the contract shape is the three exercises × ≥ 3 cycles)
// #324: the MEMORY-HOG exercise (real keepers in real 256 MiB scopes + the H1 stand-in CLI: no packaged app, no sway) has its own runner — `canary:pause -- --exercise memhog[,chain]` hands over to it (it exits by itself)
if (/^(memhog|chain)(,(memhog|chain))*$/.test(opt('exercise', ''))) await import('./memhog-run.mjs');
const BASE = path.resolve(opt('base', path.join(REAL_HOME, '.cache', 'pause-canary')));
const OUT = path.resolve(opt('out', path.join(BASE, 'reports', new Date().toISOString().replace(/[:.]/g, '-'))));
// Q11 (ledger #329, D-Q11): a `memhog-app` run starts only with MemAvailable > 9 GB and adds no footprint on top (6 scopes of 1 GiB are the design); every other drill keeps the 6 GB bar + footprint
const MH_ON = args.some((a) => /memhog-app/.test(a));   // the `memhog-app` exercise or its proof arms, either switch (the cap-OFF control's hogs are unbounded: same 9 GB start)
const MH_CAP_ON = MH_ON && !flag('proof') && opt('memhog-switch', 'on') === 'on';   // the cap-ON packaged run (D-Q15: both heavy tokens, start ≥ 11 GB)
const REHEARSAL = flag('rehearsal');   // OPS 7313: a 1-member cap-ON PLUMBING try under ONE token, labelled DRY — never the Q11 run (which takes both tokens and 6 members)
const MH_FULL_RUN = MH_CAP_ON && !REHEARSAL;
const MIN_AVAIL_GB = Math.max(Number(opt('min-avail-gb', '6')), MH_FULL_RUN ? CAP_ON_START_GB : MH_ON ? 9 : 0);
initBase(BASE);   // the scratch guard also runs HERE: the runner creates dirs and rm -rf's apps/mut-* under --base before any drive starts
const HOST_NOTE = `bar ${MIN_AVAIL_GB} GB / load 20${process.env.PC_IGNORE_HOST === '1' ? ' — HOST GUARD IGNORED (PC_IGNORE_HOST=1)' : ''}${MIN_AVAIL_GB !== 6 ? ' — NON-DEFAULT --min-avail-gb' : ''}`;
const say = (s = '') => console.log(s);

// ── proof arms (G3 F2): each must-FAIL arm names the instrument it must turn RED; the clean controls run the SAME shape and must PASS ──
const PROOF_ARMS = [
  { name: 'control:clean-dure', exercise: 'dure', expect: 'PASS' },
  { name: 'control:clean-reprise', exercise: 'reprise', expect: 'PASS' },
  { name: 'control:clean-auto', exercise: 'auto', expect: 'PASS' },
  { name: 'control:clean-douce', exercise: 'douce', expect: 'PASS', slow: true },
  // skip-kill needs the `bg` member (4+ workers): a plain interrupt already aborts a FOREGROUND command, so only a background task proves the trap's kill (measured: with 3 workers the mutant ran `killed: []` and tools_dead stayed green)
  ...Object.entries(MUTANTS).map(([m, d]) => ({ name: `mutant:${m}`, mutant: m, exercise: d.exercise, redden: d.redden, slow: d.exercise === 'douce', ...(m === 'skip-kill' ? { members: 4 } : {}) })),
  // #438 — the PLAIN-PAIR drive (a plain parent + 1 child) goes red for the same product breaks: clean control + 4 build-level mutants (`--shape plain`; the douce one runs 2 cycles so the straggler cycle is met)
  { name: 'plain:control:clean-dure', exercise: 'dure', plain: true, expect: 'PASS' },
  ...['skip-snapshot', 'skip-kill', 'no-confirm-reprise', 'gate-ignores-pause', 'no-deadline-escalation'].map((m) => ({ name: `plain:mutant:${m}`, mutant: m, exercise: MUTANTS[m].exercise, redden: MUTANTS[m].redden, plain: true, slow: MUTANTS[m].exercise === 'douce', ...(MUTANTS[m].exercise === 'douce' ? { cycles: 2 } : {}) })),
  // harness-level instrument controls: the drive sabotages its own evidence after the pause — the lost-work instrument must read RED for a rewound branch and for a deleted pause ref, the session-identity instrument for a killed CLI
  { name: 'control:sabotage-branch', exercise: 'dure', sabotage: 'branch', redden: ['bar:lost_work_is_zero'] },
  { name: 'control:sabotage-ref', exercise: 'dure', sabotage: 'ref', redden: ['bar:lost_work_is_zero'] },
  { name: 'control:sabotage-session', exercise: 'dure', sabotage: 'session', redden: ['sessions_intact_through_the_cycle'], expectDetail: /replaced: w1/ },   // the session-identity instrument: a member's CLI is SIGTERMed after the pause
  // F3's instrument false positive (ledger #281 c/6001999281): the APP's own git in a member worktree is host work, a REAL command that came back is a restart
  { name: 'control:inject-orphan-tool', exercise: 'dure', inject: 'orphan-tool', redden: ['bar:no_self_restart'], expectDetail: /tool-procs-back=[1-9]/ },
  { name: 'control:inject-app-git', exercise: 'dure', inject: 'app-git', expect: 'PASS' },
  { name: 'unfixed:legacy-toolprocs-app-git', exercise: 'dure', inject: 'app-git', toolprocs: 'legacy', redden: ['bar:no_self_restart'], expectDetail: /tool-procs-back=[1-9]/ },
  // verifier n°2 H-1: a member's request between ITS completion and the run's trap stamp must be seen (6 workers: the trap runs members in waves, so the first wave finishes seconds before the stamp)
  { name: 'control:inject-late-request', exercise: 'dure', inject: 'late-request', members: 6, redden: ['bar:no_self_restart'], expectDetail: /@-\d/ },
  { name: 'control:inject-gap-request', exercise: 'dure', inject: 'gap-request', members: 6, redden: ['bar:no_self_restart'], expectDetail: /bilan-gap/ },   // verifier n°2 F1: a NEW turn between a member's Bilan and its confirmation MUST be seen
  { name: 'unfixed:window-from-confirm-gap-request', exercise: 'dure', inject: 'gap-request', window: 'confirm', members: 6, expect: 'PASS' },   // the previous design (window from the confirmation): blind to that request
  { name: 'unfixed:pre-282-bg-blip', exercise: 'dure', unfixed: '8b49b0a7', members: 6, cycles: 3, redden: ['bar:no_self_restart'] },   // OPS (ledger #281): the REAL #282 class on the pre-fix app (master before stop_task): the `bg` member's CLI-started turn after the trap MUST be flagged (blips are probabilistic per cycle: 3 cycles; the gap itself is proven deterministically by the inject-gap-request pair)
  { name: 'unfixed:legacy-window-late-request', exercise: 'dure', inject: 'late-request', window: 'legacy', members: 6, expect: 'PASS' },
  { name: 'control:pause-switch-off', exercise: 'dure', pause: 'off', redden: ['pause_accepted'], expectDetail: /'pause' switch is OFF/ },
  { name: 'unfixed:pre-wave-E-douce', exercise: 'douce', unfixed: true, redden: ['pause_accepted'], expectDetail: /only the HARD pause/ },
  { name: 'unfixed:pre-wave-E-reprise', exercise: 'dure', unfixed: true, redden: ['coordinators_woken', 'bar:every_member_reprise_accused'] },
  // #324 the memory-hog exercise on the PACKAGED app (real `claude`): the must-FAIL control runs without a waiver (no scope is created); the cap-ON arm needs the LEAD's waiver of D2 (`--waiver`, `--cap-gb` ≥ 0.6) and is NOT part of the default proof
  { name: 'control:memhog-app-cap-off', exercise: 'memhog-app', memhogSwitch: 'off', optIn: true, redden: ['bar:cap_scope_applied', 'bar:hog_killed', 'bar:member_told', 'bar:coordinator_told'] },
];
if (flag('list')) { for (const a of PROOF_ARMS) say(`${a.name.padEnd(36)} ${a.exercise}${a.redden ? ` → RED ${a.redden.join(' | ')}` : ' → PASS'}${a.mutant ? ` — ${MUTANTS[a.mutant].desc}` : ''}`); process.exit(0); }
// #324 review 2, finding 9: the packaged memory-hog path is a HEAVY rig (real claude × N, real kernel kills): it runs only under the heavy-rig token, like the stand-in path
const HEAVY = opt('heavy-token', process.env.MEMHOG_HEAVY_TOKEN ?? '');
if (MH_ON && !HEAVY) { say('PAUSE-CANARY: VOID — the packaged memhog-app run is a HEAVY rig: run it only under the heavy-rig token (ask the OPS), then pass --heavy-token <ref> (or MEMHOG_HEAVY_TOKEN). Nothing was run.'); process.exit(3); }
if (MH_ON) {
  const why = heavyTokensWhy({ heavy: HEAVY, capOn: MH_FULL_RUN });
  if (why && HEAVY) { say(`PAUSE-CANARY: VOID — ${why}. Nothing was run.`); process.exit(3); }
}
if (MH_ON && HEAVY.startsWith('--')) { say(`PAUSE-CANARY: usage — --heavy-token takes the token reference, got a flag (${HEAVY})`); process.exit(2); }
if (REHEARSAL && !(MH_CAP_ON && Number(opt('members', '6')) === 1)) { say('PAUSE-CANARY: usage — --rehearsal is the 1-member cap-ON plumbing try of `--exercise memhog-app` (--members 1, no --proof, no --memhog-switch off). Nothing was run.'); process.exit(2); }
const EX0 = String(opt('exercise', '')).split(',').filter(Boolean);
if (EX0.includes('memhog-app')) { say('PAUSE-CANARY: REFUSED — memhog-app needs the human\'s systemd user manager (real memory scopes); the contained rig now runs in a PRIVATE runtime dir with none (incident Q2, ledger #405), so the cap would silently not apply and every census would read 0 units. Nothing was run.'); process.exit(3); }   // fail loudly, never vacuously
if (EX0.includes('memhog-app') && EX0.length > 1) { say('usage: --exercise memhog-app runs ALONE (its own store settings, its own report shape)'); process.exit(2); }   // before ensureApp: a bad invocation must not cost a build
// the Q11 envelope, checked HERE too (the same pure check the drive applies): a bad invocation must not cost a PACKAGED-app build first
if (MH_ON) {
  const placement = ownPlacementWhy();
  if (placement) { say(`PAUSE-CANARY: VOID — ${placement}. Nothing was run.`); process.exit(3); }
}
if (MH_ON) {
  const capGb = Number(opt('cap-gb', '0.25'));
  const capOn = MH_CAP_ON;   // the proof's memhog-app arm is the cap-OFF control (its switch is the ARM's, not a flag): never the Q11 waiver path
  const why = memhogAppEnvelope({ members: Number(opt('members', flag('proof') ? '3' : '6')), capGb, softGb: Number(opt('soft-gb', String(Math.round(capGb * 0.75 * 100) / 100))), hogMb: Number(opt('hog-mb', String(Math.ceil(capGb * 1024) + 150))), capOn, waiver: opt('waiver', null) });
  if (why) { say(`PAUSE-CANARY: VOID — memhog-app runs only inside the LEAD's Q11 envelope (ledger #329 D-Q11, for #324 ONLY; either switch): ${why}. Nothing was run.`); process.exit(3); }
}

// ── host guards (the OPS bar) ──
function hostNow() {
  const mem = fs.readFileSync('/proc/meminfo', 'utf8');
  return { availGB: Number(/MemAvailable:\s+(\d+) kB/.exec(mem)[1]) / 1048576, load1: Number(fs.readFileSync('/proc/loadavg', 'utf8').split(' ')[0]) };
}
/** What a rig of `members` workers costs in MemAvailable (measured 2026-10-05: 3 workers Δ ≈ 0.7 GB, 10 workers Δ ≈ 3.0 GB incl. page cache + the app's helpers → ≈ 0.33 GB/worker: 6 → start ≥ 8.0 GB, 10 → ≥ 9.3 GB): a run must START with the bar PLUS this, or it dips under the bar at once. */
const rigFootprintGB = (members) => (MH_ON ? 0 : 0.33 * members);
/** Patience, not a lower bar: wait (up to --wait-host-min, default 20) until MemAvailable ≥ bar + the rig's footprint and load ≤ 20; the bar itself is never relaxed. */
/** Another agent's pause-canary rig on this host (a `drive.mjs` whose --base is not ours): two heavy rigs void each other on the 6 GB bar, so a run waits for the other to finish ("one heavy rig at a time"). */
function foreignRigs() {
  const out = [];
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const argv = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0');
      if (argv.some((a) => /pause-canary\/memhog\.mjs$/.test(a))) { out.push(Number(d)); continue; }   // the stand-in memory-hog drill (memhog-run.mjs) is never ours: the « one heavy rig at a time » rule goes both ways (review 2, finding 11)
      if (!argv.some((a) => /pause-canary\/drive\.mjs$/.test(a))) continue;
      const base = argv[argv.indexOf('--base') + 1];
      if (base && path.resolve(base) !== BASE) out.push(Number(d));
    } catch { /* gone */ }
  }
  return out;
}
async function waitForHost(members = 0) {
  const maxMs = Number(opt('wait-host-min', '20')) * 60000;
  const need = MIN_AVAIL_GB + rigFootprintGB(members);
  const t0 = Date.now();
  for (;;) {
    const h = hostNow();
    const others = foreignRigs();
    const ok = process.env.PC_IGNORE_HOST === '1' || (h.availGB >= need && h.load1 <= 20 && others.length === 0);
    if (ok || Date.now() - t0 >= maxMs) return { ...h, need, ok, waitedS: Math.round((Date.now() - t0) / 1000), foreign: others.length };
    await new Promise((r) => setTimeout(r, 15000));
  }
}
const h0 = hostNow();
if (process.env.PC_IGNORE_HOST !== '1' && (h0.availGB < MIN_AVAIL_GB || h0.load1 > 20) && !(await waitForHost(Number(opt('members', flag('proof') ? '3' : MH_ON ? '6' : '10')))).ok) {
  say(`PAUSE-CANARY: VOID — host below the bar (MemAvailable ${h0.availGB.toFixed(2)} GB < ${MIN_AVAIL_GB}, or load ${h0.load1.toFixed(1)} > 20); nothing was measured (ask the OPS rather than lowering the bar)`);
  process.exit(3);
}
for (const t of ['sway', 'grim', 'python3', 'swaymsg']) if (spawnSync('which', [t], { encoding: 'utf8' }).status !== 0) { say(`PAUSE-CANARY: VOID — \`${t}\` not on PATH (the headless-sway rig needs it)`); process.exit(3); }
const claudeBin = (() => { for (const c of [path.join(REAL_HOME, '.local/bin/claude'), ...String(process.env.PATH ?? '').split(':').map((d) => path.join(d, 'claude'))]) if (fs.existsSync(c)) return c; return null; })();
if (!claudeBin) { say('PAUSE-CANARY: VOID — no `claude` CLI found'); process.exit(3); }

const sh = (cmd, a, o = {}) => spawnSync(cmd, a, { cwd: REPO, encoding: 'utf8', maxBuffer: 64 << 20, ...o });
const git = (...a) => sh('git', a).stdout.trim();

// ── the packaged app under test: build it from THIS tree unless one is given (rebuild what you exec — a stale bundle reproduces perfectly) ──
function srcStamp() {
  const paths = ['src', ':(exclude)src/**/*.test.ts', 'package.json', 'pnpm-lock.yaml', 'vite.config.ts', 'vite.cli.config.ts', 'vite.keeper.config.ts', 'scripts/after-pack-check.cjs'];   // test files are not in the bundle
  const dirty = sh('git', ['status', '--porcelain', '-uall', '--', ...paths]).stdout.trim();
  const tree = sh('git', ['ls-files', '-s', '--', ...paths]).stdout;
  // uncommitted/untracked app source: the bytes are not in the stamp, so such a tree is NEVER reused (a stale bundle reproduces perfectly)
  return createHash('sha256').update('recipe3' + tree + (dirty ? `dirty-${Date.now()}-${dirty}` : '')).digest('hex').slice(0, 12);
}
/** `pnpm run test` flips node_modules' better-sqlite3 to the node ABI; the packaged app needs the Electron one (afterPack fails otherwise): rebuild both when node_modules does not hold the Electron binding. */
function ensureElectronAbi() {
  const live = path.join(REPO, 'node_modules/.pnpm/better-sqlite3@11.10.0/node_modules/better-sqlite3/build/Release/better_sqlite3.node');
  const el = fs.readdirSync(path.join(REPO, 'build', 'bus-abi')).find((f) => /abi130\.node$/.test(f));
  if (el && fs.existsSync(live) && sh('cmp', ['-s', live, path.join(REPO, 'build', 'bus-abi', el)]).status === 0) return;
  say('app: node_modules does not hold the Electron-ABI better-sqlite3 — running build:bus-abi …');
  const r = sh('pnpm', ['run', 'build:bus-abi']);
  if (r.status !== 0) { say(`PAUSE-CANARY: VOID — build:bus-abi failed: ${(r.stdout + r.stderr).slice(-300)}`); process.exit(3); }
}
function ensureApp() {
  if (opt('app', null)) return path.resolve(opt('app'));
  const dir = path.join(BASE, 'apps', `src-${srcStamp()}`);
  if (fs.existsSync(path.join(dir, 'orchestra'))) { say(`app: reusing ${dir} (source stamp unchanged)`); return path.join(dir, 'orchestra'); }
  say(`app: building the PACKAGED app from ${REPO} (HEAD ${git('rev-parse', '--short', 'HEAD')}) …`);
  if (!fs.existsSync(path.join(REPO, 'build', 'bus-abi'))) { const r = sh('pnpm', ['run', 'build:bus-abi']); if (r.status !== 0) { say(`PAUSE-CANARY: VOID — build:bus-abi failed: ${(r.stdout + r.stderr).slice(-300)}`); process.exit(3); } }
  ensureElectronAbi();
  for (const d of ['dist', 'dist-electron', 'release']) fs.rmSync(path.join(REPO, d), { recursive: true, force: true });   // a stale chunk left by an earlier build would ship in app.asar as dead code
  for (const [c, a] of [['pnpm', ['run', 'build:bundles']], ['npx', ['electron-builder', '--dir']]]) { const r = sh(c, a); if (r.status !== 0) { say(`PAUSE-CANARY: VOID — ${c} ${a.join(' ')} failed: ${(r.stdout + r.stderr).slice(-400)}`); process.exit(3); } }
  const unpacked = fs.readdirSync(path.join(REPO, 'release')).find((d) => /-unpacked$/.test(d));
  if (!unpacked) { say('PAUSE-CANARY: VOID — electron-builder produced no *-unpacked dir'); process.exit(3); }
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  sh('cp', ['-a', '--reflink=auto', path.join(REPO, 'release', unpacked), dir]);
  return path.join(dir, 'orchestra');
}

// ── one drive inside the contained rig ──
async function drive({ appBin, appTree, exercise, cycles, members, label, pause, dwell, extra = [] }) {
  fs.mkdirSync(OUT, { recursive: true });
  const outJson = path.join(OUT, `${label}.json`);
  const logFile = path.join(OUT, `${label}.log`);
  const driveArgs = ['--no-warnings', '--experimental-strip-types', path.join(HERE, 'drive.mjs'), '--base', BASE, '--repo', REPO, '--app', appBin, '--claude', claudeBin, '--exercise', exercise, '--cycles', String(cycles), '--members', String(members), '--label', label, '--out', outJson, '--min-avail-gb', String(MIN_AVAIL_GB), '--host-role', HOST_ROLE, '--host-client', HOST_CLIENT, ...(opt('inject', null) === 'daemon-stop' ? ['--inject', 'daemon-stop'] : []), ...(appTree ? ['--app-tree', appTree] : []), ...(pause ? ['--pause', pause] : []), ...(dwell ? ['--dwell-s', String(dwell)] : []), ...extra];
  fs.mkdirSync(path.join(BASE, 'rigs'), { recursive: true });
  fs.mkdirSync(path.join(BASE, 'pin-cfg'), { recursive: true });
  const env = { PATH: process.env.PATH, HOME: REAL_HOME, E2E_RIG_BASE: path.join(BASE, 'rigs'), CLAUDE_CONFIG_DIR_PIN: path.join(BASE, 'pin-cfg') };
  const log = fs.createWriteStream(logFile);
  const child = spawn('bash', [path.join(REPO, 'scripts', 'e2e-contained-rig.sh'), process.execPath, ...driveArgs], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = [];
  let buf = '';
  child.stdout.on('data', (d) => { log.write(d); buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); lines.push(l); if (!flag('quiet') && /^(ok |RED |── |PAUSE-CANARY|\|)|\bVOID\b|DRIVE-ERROR/.test(l)) say(l); } });
  child.stderr.on('data', (d) => log.write(d));
  const rc = await new Promise((r) => child.on('close', (c, s) => r(c ?? s)));
  log.end();
  const pc = (tag) => lines.filter((l) => l.startsWith(`${tag} `)).map((l) => { try { return JSON.parse(l.slice(tag.length + 1)); } catch { return null; } }).filter(Boolean);
  const verdictLine = lines.reverse().find((l) => l.startsWith('PAUSE-CANARY-DRIVE '));
  lines.reverse();
  return { rc, label, logFile, outJson, exercises: pc('PC-EXERCISE'), cycles: pc('PC-CYCLE'), checks: pc('PC-CHECK'), host: pc('PC-HOST')[0] ?? null, attachVoid: lines.some((l) => l.includes('VOID-HOSTD-ATTACH')), verdict: verdictLine ? verdictLine.split(' ')[1] : 'NO-RESULT' };
}

const gitInfo = () => ({ head: git('rev-parse', 'HEAD'), branch: git('rev-parse', '--abbrev-ref', 'HEAD'), originMaster: sh('git', ['ls-remote', 'origin', 'refs/heads/master']).stdout.slice(0, 40) });

/** the `memhog-app` options handed to the drive (the waiver and the cap travel with the exercise) */
const memhogExtra = (arm = {}) => [...(REHEARSAL ? ['--rehearsal'] : []), '--memhog-switch', arm.memhogSwitch ?? opt('memhog-switch', 'on'), ...['cap-gb', 'soft-gb', 'hog-mb', 'waiver', ...(REHEARSAL ? ['floor-gb'] : [])].flatMap((k) => (opt(k, null) !== null ? [`--${k}`, opt(k)] : []))];
function writeReport(kind, body) { fs.mkdirSync(OUT, { recursive: true }); fs.writeFileSync(path.join(OUT, `${kind}.md`), body); say(`\nreport: ${path.join(OUT, `${kind}.md`)}`); }

const claudeVersion = sh(claudeBin, ['--version']).stdout.trim();

if (!flag('proof')) {
  // ── the canary itself ──
  const appBin = ensureApp();
  const exercise = opt('exercise', PLAIN ? 'douce,dure,reprise' : 'douce,dure,reprise,auto');
  const cycles = Number(opt('cycles', '3')), members = Number(opt('members', PLAIN ? '1' : MH_ON ? '6' : '10'));
  const KNOWN = PLAIN ? ['douce', 'dure', 'reprise'] : ['douce', 'dure', 'reprise', 'auto'];
  const OPTIONAL = ['memhog-app'];   // #324: only on request (it needs a waiver with the cap ON), never part of the 4-exercise contract shape
  const wantedEx = exercise.split(',').filter(Boolean);
  if (wantedEx.length === 0 || wantedEx.some((e) => !KNOWN.includes(e) && !OPTIONAL.includes(e)) || !Number.isInteger(cycles) || cycles < 1 || !Number.isInteger(members) || members < 1 || members > 10) { say(`usage: --exercise ⊂ ${[...KNOWN, ...OPTIONAL]} (got ${JSON.stringify(exercise)}), --cycles ≥ 1, --members 1..10`); process.exit(2); }
  say(`pause canary: claude ${claudeVersion} · app ${appBin} · exercises ${exercise} × ${cycles} cycles · ${members} workers + OPS + LEAD · MemAvailable ${h0.availGB.toFixed(2)} GB load ${h0.load1.toFixed(1)}`);
  // one drive per exercise: a VOID exercise (the host dipped below the bar mid-run) is no verdict — wait for the host and run THAT exercise again (the bar is never relaxed)
  const label0 = opt('label', `canary-${Date.now().toString(36).slice(-4)}`);
  const parts = [], voidLogs = [];
  for (const ex of exercise.split(',').filter(Boolean)) {
    const w0 = await waitForHost(members);
    if (!w0.ok) { parts.push({ rc: 3, label: label0, logFile: '', exercises: [{ exercise: ex, result: 'VOID', cycles: 0, wanted: cycles, reason: 'host below the bar' }], cycles: [], checks: [], host: null, verdict: 'VOID' }); continue; }
    let p = await drive({ appBin, exercise: ex, cycles, members, label: `${label0}-${ex}`, pause: opt('pause', null), dwell: opt('dwell-s', null), extra: ex === 'memhog-app' ? memhogExtra() : PLAIN ? ['--shape', 'plain'] : [] });
    for (let n = 1; p.verdict === 'VOID' && n <= (ex === 'memhog-app' ? 0 : Number(opt('void-retries', '2'))); n++) {   // Q11: the memhog-app run is ONE run — a host-VOID is reported, never re-driven
      voidLogs.push(p.logFile);
      const w = await waitForHost(members);
      say(`   ${ex}: VOID (host guard) — retry ${n} after waiting ${w.waitedS} s (MemAvailable ${w.availGB.toFixed(2)} GB)`);
      if (!w.ok) break;
      p = await drive({ appBin, exercise: ex, cycles, members, label: `${label0}-${ex}-r${n}`, pause: opt('pause', null), dwell: opt('dwell-s', null), extra: ex === 'memhog-app' ? memhogExtra() : PLAIN ? ['--shape', 'plain'] : [] });
    }
    parts.push(p);
  }
  if (HOST_ROLE === 'hostd' && parts.some((x) => x.attachVoid)) voidExit('canary:pause', HOST_ROLE, HOST_CLIENT, 'the window exited while the daemon held the host lock: the app has no client attach yet (#457) — nothing was driven');
  const r = { rc: parts.every((x) => x.rc === 0) ? 0 : 1, label: label0, logFile: parts.map((x) => x.logFile).filter(Boolean).join(' + '), exercises: parts.flatMap((x) => x.exercises), cycles: parts.flatMap((x) => x.cycles), checks: parts.flatMap((x) => x.checks), host: parts.map((x) => x.host).filter(Boolean).reduce((a, h) => (a ? { minAvailGB: Math.min(a.minAvailGB, h.minAvailGB), maxLoad: Math.max(a.maxLoad, h.maxLoad), samples: a.samples + h.samples } : h), null), verdict: parts.every((x) => x.verdict === 'PASS') ? 'PASS' : parts.some((x) => x.verdict === 'FAIL' || x.verdict === 'NO-RESULT') ? 'FAIL' : 'VOID' };
  const MH_REPORT = wantedEx.length === 1 && wantedEx[0] === 'memhog-app';   // its own report shape: the memory-hog table, the memory-hog bars
  const table = MH_REPORT ? renderMemhogTable(r.cycles) : renderTable(r.cycles);
  const full = MH_REPORT ? cycles >= 3 && r.exercises.filter((e) => e.result === 'PASS' && e.cycles >= cycles).length === 1 : KNOWN.every((e) => wantedEx.includes(e)) && cycles >= 3 && r.exercises.filter((e) => e.result === 'PASS' && e.cycles >= cycles).length === wantedEx.length;   // memhog-app is its own shape: ≥ 3 cycles, PASS
  const gi = gitInfo();
  const reds = r.checks.filter((c) => !c.ok);
  const md = [`# ${MH_REPORT ? `Pause canary 1b — memory-hog on the PACKAGED app${REHEARSAL ? ' — DRY REHEARSAL (1 member, plumbing; NOT the Q11 run)' : ''}` : PLAIN ? 'Pause canary 1 — PLAIN PAIR (#438)' : 'Pause canary 1 — dummy fleet'} (${PLAIN ? 'a plain parent + 1 child' : `${members} workers + OPS + LEAD`}, ${cycles} cycles/exercise)`, '', `tree ${gi.head.slice(0, 8)} (${gi.branch}) · origin/master ${gi.originMaster.slice(0, 8)} · claude ${claudeVersion} · app ${appBin}`, `host: ${HOST_NOTE} · min MemAvailable ${r.host?.minAvailGB?.toFixed(2) ?? 'n/a'} GB · max load ${r.host?.maxLoad?.toFixed(1) ?? 'n/a'} · ${r.host?.samples ?? 0} samples`, `run: ${PLAIN ? `a plain parent + ${members} child` : `${members} workers + OPS + LEAD`} · ${cycles} cycles · dwell ${opt('dwell-s', '40')} s · exercises ${exercise}${voidLogs.length ? ` · ${voidLogs.length} VOID attempt(s) re-run (logs: ${voidLogs.join(', ')})` : ''}`, MH_REPORT ? '`bars (never lowered): the overflowing process killed · keeper + CLI survive · the member AND only its coordinator told (#322, read by its own relève) · cap scope applied and still active · memory guard NEUTRALISED (Admission OFF, levels 0.6 / 0.5 GB) so only the cap is under test`' : `bars (never lowered): dure all-paused < ${BARS.hardAllPausedS} s · douce escalation ≤ ${BARS.softDeadlineS}+${BARS.softEscalationSlackS} s then trap < ${BARS.softTrapAfterEscalationS} s · lost work ${BARS.lostWork} · self-restarts ${BARS.selfRestarts} · every member reprise-accused`, '', table, '', `verdict: **${r.verdict}**${r.verdict === 'PASS' && !full ? (MH_REPORT ? ' (PARTIAL: fewer than 3 cycles)' : ' (PARTIAL: not 4 exercises × ≥ 3 cycles)') : ''} (${r.exercises.map((e) => `${e.exercise}:${e.result}`).join(' ')})`, `raw evidence: drive log ${r.logFile} · rig dirs (api-requests.json, app.log, bus.sqlite, repo/) ${BASE}/h-${r.label}-*/`, '', reds.length ? `RED checks (raw evidence in ${r.logFile}):\n${reds.map((c) => `- ${c.exercise} c${c.cycle} \`${c.id}\` — ${c.detail}`).join('\n')}` : 'no RED check.', ''].join('\n');
  writeReport('report', md);
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ git: gi, claude: claudeVersion, app: appBin, drive: r }, null, 1));
  say(`\n${table}\n`);
  // the contract shape is 4 exercises × ≥ 3 cycles: a green run of less is PARTIAL, never PASS (`--exercise dures` / `--cycles 0` can no longer print a PASS over an empty table)
  const word = r.verdict === 'PASS' && !full ? 'PARTIAL' : r.verdict;
  say(`PAUSE-CANARY${REHEARSAL ? ' DRY-REHEARSAL (plumbing, not the Q11 run)' : ''}: ${word}${PLAIN ? ' (PLAIN PAIR: one plain parent that owns its mission run + 1 child — the small run of #438, not the 10-worker contract)' : members < (MH_REPORT ? 6 : 10) ? ` (${members} workers — labelled, not the ${MH_REPORT ? 6 : 10} of the ticket)` : ''}`);
  emitRoleLine({ rig: 'canary:pause', role: HOST_ROLE, client: HOST_CLIENT, verdict: word === 'PASS' ? 'PASS' : r.verdict === 'VOID' ? 'VOID' : 'FAIL', why: `${word}, ${r.cycles.length} cycles, ${r.checks.filter((c) => !c.ok).length} red checks` });
  process.exit(word === 'PASS' ? 0 : word === 'PARTIAL' ? 4 : r.verdict === 'VOID' ? 3 : 1);   // 4 = green but not the contract shape (4 exercises × ≥ 3 cycles): never an exit-0 PASS
}

// ── the HARNESS proof (G3 F2) ──
const baseApp = ensureApp();
const baseDir = path.dirname(baseApp);
const only = new Set((opt('only', '') || '').split(',').filter(Boolean));
const sel = PROOF_ARMS.filter((a) => (only.size === 0 ? !a.optIn : only.has(a.name) || only.has(a.name.replace(/^(mutant|control|unfixed):/, ''))));   // `optIn` arms (the memhog-app cap-OFF control: a real `claude` + an UNBOUNDED 400 MB hog per worker) run only when named
const members = Number(opt('members', '3'));
// the PRE-wave-E master (b34c8b58: hard Pause only — no Pause douce, no structured Reprise) as a packaged app + its source tree (the seed needs the matching schema); pinned, built once
function ensureUnfixed(pinned = null) {
  const given = pinned ? null : opt('unfixed-app', process.env.PC_UNFIXED_APP ?? null);   // an arm pinned to its own commit (`unfixed: '<sha>'`) never takes the global override
  if (given) return { app: path.resolve(given), tree: path.resolve(opt('unfixed-tree', process.env.PC_UNFIXED_TREE ?? '')) };
  const want = pinned ?? process.env.PC_UNFIXED_SHA ?? 'b34c8b58';
  const sha = sh('git', ['rev-parse', `${want}^{commit}`]).stdout.trim();
  if (!sha) { say(`PAUSE-CANARY: VOID — the unfixed commit ${want} is not in this repo (set PC_UNFIXED_SHA)`); process.exit(3); }
  const tree = path.join(BASE, 'wt', `unfixed-${sha.slice(0, 8)}`);
  const app = path.join(BASE, 'apps', `unfixed-${sha.slice(0, 8)}`, 'orchestra');
  if (fs.existsSync(app)) return { app, tree };
  say(`unfixed: building ${sha.slice(0, 8)} as a PACKAGED app …`);
  ensureElectronAbi();   // a `pnpm run test` leaves node_modules at the node ABI; the packaged app needs the Electron one
  if (!fs.existsSync(tree)) {
    const w = sh('git', ['worktree', 'add', '--detach', tree, sha]);
    if (w.status !== 0) { say(`PAUSE-CANARY: VOID — cannot create the unfixed worktree: ${w.stderr.slice(-200)}`); process.exit(3); }
    fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(tree, 'node_modules'));
    fs.mkdirSync(path.join(tree, 'build'), { recursive: true });
    fs.symlinkSync(path.join(REPO, 'build', 'bus-abi'), path.join(tree, 'build', 'bus-abi'));   // the seed runs under system node (ABI 127): bus-binding finds <tree>/build/bus-abi
  }
  for (const [c, a] of [['pnpm', ['run', 'build:bundles']], ['npx', ['electron-builder', '--dir']]]) { const r = sh(c, a, { cwd: tree }); if (r.status !== 0) { say(`PAUSE-CANARY: VOID — unfixed ${c} ${a.join(' ')} failed: ${(r.stdout + r.stderr).slice(-400)}`); process.exit(3); } }
  const unpacked = fs.readdirSync(path.join(tree, 'release')).find((d) => /-unpacked$/.test(d));
  fs.mkdirSync(path.dirname(app), { recursive: true });
  sh('cp', ['-a', '--reflink=auto', path.join(tree, 'release', unpacked), path.dirname(app)]);   // copies INTO apps/unfixed-<sha>/<unpacked dir>; flatten below
  const inner = path.join(path.dirname(app), unpacked);
  for (const f of fs.readdirSync(inner)) fs.renameSync(path.join(inner, f), path.join(path.dirname(app), f));
  fs.rmdirSync(inner);
  return { app, tree };
}
if (sel.length === 0) { say(`PAUSE-CANARY PROOF: no arm matches --only ${JSON.stringify([...only])} (have: ${PROOF_ARMS.map((a) => a.name).join(', ')})`); process.exit(2); }
say(`harness proof: ${sel.length} arm(s) at ${members} workers × ${opt('cycles', '1')} cycle(s) · base app ${baseApp}`);
const rows = [];
for (const arm of sel) {
  const hw = await waitForHost(arm.members ?? members);
  if (!hw.ok) { rows.push({ arm: arm.name, verdict: 'VOID', why: `host below the bar+rig (${hw.need.toFixed(1)} GB) for ${hw.waitedS} s (MemAvailable ${hw.availGB.toFixed(2)} GB, load ${hw.load1.toFixed(1)})` }); continue; }
  let appBin = baseApp, appTree = null, mutInfo = null;
  try {
    if (arm.mutant) { mutInfo = makeMutantApp(baseDir, arm.mutant, path.join(BASE, 'apps', `mut-${arm.mutant}`)); appBin = mutInfo.bin; say(`   mutant ${arm.mutant}: ${mutInfo.edits.map((e) => `${e.hits}×`).join(' ')} edit(s), copy ${mutInfo.copySha} vs base ${mutInfo.baseSha}`); }
    if (arm.unfixed) { const u = ensureUnfixed(typeof arm.unfixed === 'string' ? arm.unfixed : null); appBin = u.app; appTree = u.tree; }
  } catch (e) { rows.push({ arm: arm.name, verdict: 'VOID', why: String(e.message).slice(0, 200) }); continue; }
  say(`\n=== ${arm.name} (${arm.redden ? `must-FAIL: ${arm.redden.join(' | ')} RED` : 'must-PASS'}) ===`);
  const runArm = () => drive({ appBin, appTree, exercise: arm.exercise, cycles: arm.cycles ?? Number(opt('cycles', '1')), members: arm.plain ? 1 : arm.members ?? members, label: `proof-${arm.name.replace(/[^a-z0-9]+/gi, '_')}`, pause: arm.pause ?? null, dwell: opt('dwell-s', null), extra: [...(arm.plain ? ['--shape', 'plain'] : []), ...(arm.sabotage ? ['--sabotage', arm.sabotage] : []), ...(arm.inject ? ['--inject', arm.inject] : []), ...(arm.toolprocs ? ['--toolprocs', arm.toolprocs] : []), ...(arm.window ? ['--window', arm.window] : []), ...(arm.exercise === 'memhog-app' ? memhogExtra(arm) : [])] });
  const hitsOf = (rr) => (arm.redden ?? []).filter((id) => rr.checks.some((c) => !c.ok && c.id === id && !/NOT MEASURED/.test(c.detail) && (!arm.expectDetail || arm.expectDetail.test(c.detail))));
  // a cycle CUT SHORT by the host guard before the named check could be evaluated proves nothing either way: it is a VOID, re-run it (a RED already measured by the named check is kept)
  const cutShortWithoutEvidence = (rr) => !!arm.redden && rr.checks.some((c) => c.id === 'cycle_incomplete' && /cut short by a VOID/.test(c.detail)) && hitsOf(rr).length === 0;
  let r = await runArm();
  for (let n = 1; (r.verdict === 'VOID' || cutShortWithoutEvidence(r)) && n <= Number(opt('void-retries', '2')); n++) {   // a VOID drive (host dipped below the bar mid-run) is no verdict: wait for the host, run it again — the bar is never relaxed
    const w = await waitForHost(arm.members ?? members);
    say(`   ${arm.name}: VOID (host guard) — retry ${n} after waiting ${w.waitedS} s (MemAvailable ${w.availGB.toFixed(2)} GB)`);
    if (!w.ok) break;
    r = await runArm();
  }
  const red = r.checks.filter((c) => !c.ok);
  const reached = r.checks.some((c) => c.id === 'workers_mid_work' && c.ok);   // the rig itself must have worked: a drive that never got the fleet to mid-work proves nothing (no exemption for any arm)
  let verdict, why;
  if (r.verdict === 'VOID' || cutShortWithoutEvidence(r)) { verdict = 'VOID'; why = 'host guard (the drive was cut short before the named check could be evaluated)'; }
  else if (arm.redden) {
    // the named instrument must be RED with a MEASURED reason: a check that is red only because its metric is absent ("NOT MEASURED": an aborted cycle, a refused pause) proves nothing about the instrument
    const hit = arm.redden.filter((id) => red.some((c) => c.id === id && !/NOT MEASURED/.test(c.detail) && (!arm.expectDetail || arm.expectDetail.test(c.detail))));   // + the specific reason where one is known (a refusal text, the killed member)
    const unmeasured = arm.redden.filter((id) => red.some((c) => c.id === id && /NOT MEASURED/.test(c.detail)));
    const premiseRed = red.filter((c) => /^inject_/.test(c.id));   // an injection arm's own PREMISE check (the injected thing was observable / landed) RED = the arm proves nothing, even when the named instrument is RED too
    verdict = mustFailVerdict({ reached, premiseRed, hit });
    why = `${premiseRed.length ? `PREMISE RED (${premiseRed.map((c) => c.id).join(', ')}); ` : ''}${hit.length ? `RED with a measured reason: ${hit.join(', ')}` : `named check(s) ${arm.redden.join(', ')} stayed green${unmeasured.length ? ` or red only as NOT MEASURED (${unmeasured.join(', ')})` : '/absent'}`}; all RED: ${red.map((c) => `c${c.cycle} ${c.id}`).slice(0, 8).join(' · ') || 'none'}`;
  } else { verdict = r.verdict === 'PASS' ? 'AS-EXPECTED (PASS)' : 'UNEXPECTED-RED'; why = r.verdict === 'PASS' ? `${r.checks.length} checks green` : `RED: ${red.map((c) => `c${c.cycle} ${c.id} (${c.detail.slice(0, 100)})`).slice(0, 6).join(' · ')}`; }
  rows.push({ arm: arm.name, verdict, why, log: r.logFile });
  say(`=== ${arm.name}: ${verdict} — ${why}`);
}
const bad = rows.filter((r) => !/^AS-EXPECTED/.test(r.verdict));
const md = [`# Pause canary — harness proof (G3 F2)`, '', `tree ${gitInfo().head.slice(0, 8)} · claude ${claudeVersion} · ${members} workers × ${opt('cycles', '1')} cycle · host MemAvailable at start ${h0.availGB.toFixed(2)} GB · ${HOST_NOTE}`, '', '| arm | verdict | evidence |', '|---|---|---|', ...rows.map((r) => `| ${r.arm} | ${r.verdict} | ${r.why.replace(/\|/g, '/')} |`), '', `PROOF: ${bad.length === 0 ? (only.size === 0 ? 'PASS' : `PARTIAL (${rows.length}/${PROOF_ARMS.length} arms)`) : 'NOT PROVEN'}`, ''].join('\n');
writeReport('proof', md);
say(`\nPAUSE-CANARY PROOF: ${bad.length === 0 ? (only.size === 0 ? 'PASS' : `PARTIAL (${rows.length}/${PROOF_ARMS.length} arms)`) : `FAIL (${bad.map((r) => `${r.arm}:${r.verdict}`).join(', ')})`}`);
process.exit(bad.length === 0 ? (only.size === 0 ? 0 : 4) : bad.some((r) => r.verdict === 'VOID') && bad.every((r) => r.verdict === 'VOID') ? 3 : 1);
